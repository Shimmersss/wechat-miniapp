const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHash, randomBytes, randomInt, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const sharp = require("sharp");
const { discover } = require("../../scripts/audit-cloud-coverage");
const { isImei } = require("../../miniprogram/utils/validate");
const { createPool } = require("../src/db");
const { migrate } = require("../src/migrate");
const { bootstrap } = require("../src/bootstrap");
const { runtime } = require("../src/runtime");
const { createApp } = require("../src/app");

const sha = (value) => createHash("sha256").update(value).digest("hex");
const origin = "https://127.0.0.1:3443";
const today = new Date().toISOString().slice(0, 10);
const fixturePhone = "19900001234";

function testUrl(name) {
  const value = process.env[name];
  if (!value || !/^\/[a-z0-9_]+_test$/.test(new URL(value).pathname))
    throw new Error(`${name} 必须指向单独的 _test 数据库`);
  return value;
}

test("VPS 网关与 PostgreSQL 集成", async (t) => {
  process.env.DATABASE_URL = testUrl("TEST_DATABASE_URL");
  process.env.PUBLIC_ORIGIN = origin;
  process.env.MEDIA_SIGNING_KEY = sha(randomUUID());
  process.env.MAINTENANCE_KEY = sha(randomUUID());
  process.env.ANALYTICS_HASH_KEY = sha(randomUUID());
  const migrationUrl = testUrl("TEST_MIGRATION_DATABASE_URL");
  const migrationTarget = new URL(migrationUrl);
  const runtimeTarget = new URL(process.env.DATABASE_URL);
  assert.equal(migrationTarget.host + migrationTarget.pathname, runtimeTarget.host + runtimeTarget.pathname);
  const owner = createPool(migrationUrl);
  t.after(() => owner.end());
  await migrate(owner);
  await migrate(owner);
  const { pool, rpc, storage } = runtime();
  const app = await createApp({ pool, storage });
  t.after(async () => { await app.close(); await pool.end(); });
  const coverage = discover();
  const originalFetch = global.fetch;
  const outbound = [];
  global.fetch = async (destination) => {
    outbound.push(new URL(destination).hostname);
    throw new Error("业务回归已禁用外部请求");
  };
  t.after(() => {
    global.fetch = originalFetch;
    assert.deepEqual(outbound, [], "业务路径须由 VPS 独立处理");
  });

  const headers = (token) => token ? { Authorization: "Bearer " + token } : {};
  async function call(method, path, data = {}, token, expected = 200) {
    const url = "/api/v1" + path;
    const requestData = method === "GET" ? { query: new URLSearchParams(data).toString() } : { payload: data };
    const response = await app.inject({ method, url, headers: headers(token), ...requestData });
    assert.equal(response.statusCode, expected, `${method} ${path} ${response.body.slice(0, 240)}`);
    const env = response.json();
    assert.equal(env.code, expected === 200 ? 0 : expected);
    return env.data;
  }

  async function session({ role, openid = "test-" + randomUUID() } = {}) {
    const token = randomBytes(32).toString("base64url");
    const { user } = await rpc("api_wx_login", { p_openid: openid, p_token_hash: sha(token), p_hours: 1 });
    if (!role) return { token, user, openid };
    if (role === "boss") {
      const existing = await owner.query("SELECT id FROM staff WHERE user_id = $1 AND role_key='boss'", [user.id]);
      if (!existing.rowCount) await bootstrap(owner, user.id, "测试老板");
    } else {
      await owner.query("INSERT INTO staff (user_id, name, role_key) VALUES ($1, $2, $3)", [user.id, "测试员工", role]);
    }
    const staff = randomBytes(32).toString("base64url");
    const row = await rpc("api_staff_wechat_login", {
      p_openid: openid, p_token_hash: sha(staff), p_hours: 1, p_request_id: randomUUID(),
    });
    assert.equal(row.staff_role, role);
    return { token: staff, user, openid, customerToken: token };
  }

  const boss = await session({ role: "boss", openid: "vps-integration-boss" });
  const sales = await session({ role: "sales" });
  const warehouse = await session({ role: "warehouse" });
  const customer = await session();
  assert.equal((await call("GET", "/auth/me", {}, boss.customerToken)).role, "customer");
  assert.equal((await call("GET", "/auth/me", {}, boss.token)).role, "boss");

  await t.test("API 网关覆盖、匿名访问与身份裁剪", async () => {
    assert.equal(coverage.summary.missing, 0);
    assert.equal(coverage.summary.unknownPages, 0);
    for (const [index, route] of coverage.routes.entries()) {
      const response = await app.inject({
        method: route.method,
        url: "/api/v1" + route.path.replace(/:[^/]+/g, "00000000-0000-4000-8000-000000000000"),
        remoteAddress: "127.0.1." + (index + 1),
      });
      const body = response.json();
      assert.ok(response.statusCode < 500 || (route.fn === "auth" && response.statusCode === 503),
        JSON.stringify({ route, response: body }));
      assert.doesNotMatch(body.message, /^接口不存在：/);
    }
    await call("GET", "/units", {}, undefined, 401);
    await call("GET", "/units", {}, customer.token, 403);
    await call("GET", "/units", {}, boss.customerToken, 403);
    await call("GET", "/staff", {}, sales.token, 403);
    await call("GET", "/units", {}, "expired-session-abc-123456789", 401);
    const anonymous = await app.inject({
      method: "GET", url: "/api/v1/units",
      query: new URLSearchParams({ openid: boss.openid, role: "boss", authorization: headers(boss.token).Authorization }).toString(),
    });
    assert.equal((await app.inject("/api/v1/health")).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/xiamu-shop", payload: { path: "/shop/home", method: "GET" } })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/auth/sms-code", payload: {} })).statusCode, 404);
    assert.equal(anonymous.statusCode, 401);
    for (const name of ["apple.png", "other-device.png"]) {
      const image = await app.inject("/brand-assets/v1/" + name);
      assert.equal(image.headers["content-type"], "image/png");
    }
    const grants = await pool.query(`
      SELECT current_user AS role,
        has_table_privilege(current_user, 'public.audit_logs', 'DELETE') AS can_delete,
        has_table_privilege(current_user, 'vps_meta.schema_migrations', 'UPDATE') AS can_migrate
    `).catch((error) => {
      assert.equal(error.code, "42501"); // service_role cannot resolve objects in the migration schema
      return pool.query("SELECT current_user AS role, has_table_privilege(current_user, 'public.audit_logs', 'DELETE') AS can_delete");
    });
    assert.equal(grants.rows[0].role, "service_role");
    assert.equal(grants.rows[0].can_delete, false);
    assert.notEqual(grants.rows[0].can_migrate, true);
  });

  async function upload(bytes, scope, options = {}) {
    const intent = await call("POST", "/files/upload-intent", {
      size: bytes.length, scope, requestKey: randomUUID(), ...options,
    }, boss.token);
    const uploadUrl = new URL(intent.uploadUrl);
    assert.equal(uploadUrl.origin, origin);
    const destination = uploadUrl.pathname;
    const uploaded = await app.inject({
      method: "PUT", url: destination, headers: { "Content-Type": "application/octet-stream" }, payload: bytes,
    });
    assert.equal(uploaded.statusCode, 201, uploaded.body);
    const result = await call("POST", `/files/${intent.uploadId}/complete`, {}, boss.token);
    let file = result;
    let chunks = 0;
    while (file.processing && chunks < 10) {
      file = await call("POST", `/files/${intent.uploadId}/complete`, {}, boss.token);
      chunks += 1;
    }
    assert.equal(file.fileId, intent.uploadId);
    assert.equal(file.size, bytes.length);
    const info = await pool.query("SELECT sha256 FROM files WHERE id = $1", [file.fileId]);
    assert.equal(info.rows[0].sha256, sha(bytes));
    assert.equal((await app.inject({ method: "GET", url: destination })).statusCode, 403);
    assert.equal((await app.inject({ method: "PUT", url: destination, headers: { "Content-Type": "application/octet-stream" }, payload: bytes })).statusCode, 409);
    return { ...file, chunks };
  }

  let publicImage, internalImage;
  await t.test("签名上传、图片直核、缩略图与内部凭证判权", async () => {
    const image = await sharp({ create: { width: 600, height: 500, channels: 3, background: "#8aa3bf" } }).png().toBuffer();
    publicImage = await upload(image, "public", { mediaType: "image", bizType: "unit" });
    internalImage = await upload(image, "internal", { mediaType: "image", bizType: "inboundReceipt" });
    if (process.env.TEST_MP4) {
      const video = await fs.readFile(process.env.TEST_MP4);
      assert.ok(video.length > 5 * 1024 * 1024 && video.length < 25 * 1024 * 1024);
      const poster = await upload(image, "public", { mediaType: "image", bizType: "unit_poster" });
      const publicVideo = await upload(video, "public", { mediaType: "video", bizType: "unit", posterId: poster.fileId });
      assert.ok(publicVideo.chunks > 0 && publicVideo.posterUrl);
    }
    const view = await call("GET", "/files/" + internalImage.fileId, {}, boss.token);
    await call("GET", "/files/" + internalImage.fileId, {}, customer.token, 403);
    const url = new URL(view.url);
    assert.equal(url.origin, origin);
    const download = await app.inject(url.pathname);
    assert.deepEqual(download.rawPayload, image);
    const range = await app.inject({ url: url.pathname, headers: { Range: "bytes=7-25" } });
    assert.equal(range.statusCode, 206);
    assert.deepEqual(range.rawPayload, image.subarray(7, 26));
    const tampered = url.pathname.slice(0, -1) + (url.pathname.endsWith("a") ? "b" : "a");
    assert.equal((await app.inject(tampered)).statusCode, 403);
    const thumb = new URL(view.thumbUrl);
    const preview = await app.inject(thumb.pathname + thumb.search);
    assert.equal(preview.headers["content-type"], "image/webp");
    assert.equal((await sharp(preview.rawPayload).metadata()).width, 360);
  });

  await t.test("标签自定义布局与顾客端首页自定义内容", async () => {
    const template = await call("GET", "/label-template", {}, boss.token);
    const layout = {
      layout: 3, paper: "60x40",
      prefixes: { battery: "电池", warranty: "店保", wholesale: "批发价", retail: "零售价", system: "" },
      items: [
        { id: "a1", kind: "text", x: 40.004, y: 2, w: 17.5, size: 3, align: "right", bold: true, fields: ["text"], text: " 柜台A " },
        { id: "a2", kind: "text", x: 2.5, y: 2, w: 36, size: 4.1, align: "left", bold: true, fields: ["model", "capacity"], text: "" },
        { id: "a3", kind: "line", x: 2.5, y: 8, w: 55 },
        { id: "a4", kind: "barcode", y: 10, h: 9, showText: true },
        { id: "a5", kind: "text", x: 2.5, y: 30, w: 55, size: 5.4, align: "center", bold: false, fields: ["retail"], text: "忽略" },
      ],
    };
    const saved = await call("PUT", "/label-template", { config: layout, version: template.version }, boss.token);
    assert.equal(saved.config.items[0].text, "柜台A");
    assert.equal(saved.config.items[0].x, 40);
    assert.equal(saved.config.items[4].text, "");
    assert.equal((await call("GET", "/label-template", {}, boss.token)).version, saved.version);
    await call("PUT", "/label-template", { config: layout, version: saved.version }, sales.token, 403);
    await call("PUT", "/label-template", { config: layout, version: template.version }, boss.token, 409);
    await call("PUT", "/label-template", { config: { showBrand: true }, version: saved.version }, boss.token, 400);
    const outside = structuredClone(layout);
    outside.items[0].x = 45;
    await call("PUT", "/label-template", { config: outside, version: saved.version }, boss.token, 400);
    const tooLow = structuredClone(layout);
    tooLow.items[3].y = 30;
    await call("PUT", "/label-template", { config: tooLow, version: saved.version }, boss.token, 400);
    const twoBarcodes = { ...layout, items: [...layout.items, { id: "a6", kind: "barcode", y: 20, h: 5, showText: false }] };
    await call("PUT", "/label-template", { config: twoBarcodes, version: saved.version }, boss.token, 400);
    const duplicateId = { ...layout, items: [...layout.items, { ...layout.items[2] }] };
    await call("PUT", "/label-template", { config: duplicateId, version: saved.version }, boss.token, 400);

    const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: "#d9a441" } }).png().toBuffer();
    const banner = await upload(png, "public", { mediaType: "image", bizType: "shop_home" });
    await call("GET", "/shop-home", {}, sales.token, 403);
    const empty = await call("GET", "/shop-home", {}, boss.token);
    assert.deepEqual(empty.config.blocks, []);
    assert.deepEqual((await call("GET", "/shop/home")).blocks, []);
    const blocks = [
      { id: "txt1abc", type: "text", enabled: true, position: "top", title: " 营业时间 ", body: "每天 10:00–21:00\r\n\n\n\n欢迎到店验机", tone: "accent" },
      { id: "img1abc", type: "image", enabled: true, position: "middle", fileId: banner.fileId, caption: "门店" },
      { id: "off1abc", type: "text", enabled: false, position: "top", title: "", body: "暂不显示", tone: "plain" },
    ];
    const home = await call("PUT", "/shop-home", { config: { blocks }, version: empty.version }, boss.token);
    assert.equal(home.config.blocks[0].title, "营业时间");
    assert.equal(home.config.blocks[0].body, "每天 10:00–21:00\n\n欢迎到店验机");
    assert.equal(new URL(home.config.blocks[1].imageUrl).origin, origin);
    await call("PUT", "/shop-home", { config: { blocks }, version: empty.version }, boss.token, 409);
    await call("PUT", "/shop-home", { config: { blocks }, version: home.version }, sales.token, 403);
    const internalBlock = [{ ...blocks[1], fileId: internalImage.fileId }];
    await call("PUT", "/shop-home", { config: { blocks: internalBlock }, version: home.version }, boss.token, 400);
    const tooLong = [{ ...blocks[0], body: "字".repeat(301) }];
    await call("PUT", "/shop-home", { config: { blocks: tooLong }, version: home.version }, boss.token, 400);
    for (const token of [undefined, customer.token]) {
      const shop = await call("GET", "/shop/home", {}, token);
      assert.deepEqual(shop.blocks.map((block) => block.id), ["txt1abc", "img1abc"]);
      const image = new URL(shop.blocks[1].imageUrl);
      assert.deepEqual((await app.inject(image.pathname + image.search)).rawPayload, png);
    }
    const logs = await pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE object_id IN ('shop-home', 'label-template')");
    assert.ok(logs.rows[0].n >= 2);
  });

  await t.test("采购作废、库存成本编辑、借还作废、收银退款与导出", async () => {
    const stock = (method, path, data, token = boss.token, expected) =>
      call(method, path, data, token, expected);
    const supplier = await stock("POST", "/suppliers", { name: "VPS 测试供应商 " + randomUUID() });
    const modelId = "iphone-air";
    const form = await stock("GET", `/models/${modelId}/form`, {});
    const attributes = {
      version: "国行", networkLock: "无锁", storage: "256G", color: "黑色", grade: "99新",
      activation: "已激活", idLock: "已退出（无锁）", repairStatus: "无拆修", battery: 95,
    };
    const po = await stock("POST", "/purchase-orders", {
      supplierId: supplier.id, expectedAt: today, lines: [{ modelId, quantity: 1, unitCost: 650, attributes }],
    });
    await stock("DELETE", `/purchase-orders/${po.id}`, { reason: "采购作废验证" }, sales.token, 403);
    assert.equal((await stock("DELETE", `/purchase-orders/${po.id}`, { reason: "采购作废验证" })).deleted, true);
    await stock("GET", `/purchase-orders/${po.id}`, {}, boss.token, 404);

    const prefix = "99000000" + String(randomInt(1_000_000)).padStart(6, "0");
    const imei = Array.from({ length: 10 }, (_, i) => prefix + i).find(isImei);
    const { id } = await stock("POST", "/inbound/units", {
      modelId, supplierId: supplier.id, templateVersion: form.version,
      imei1: imei, attributes, cost: 700, retail: 1000, wholesale: 900, agentBase: 950,
      inspectionConfirmed: true, flags: { showInShop: true, shareAgent: true, sharePeer: true },
      publicImages: publicImage ? [{ fileId: publicImage.fileId }] : [],
      receiptImages: internalImage ? [{ fileId: internalImage.fileId }] : [],
    });
    const label = await stock("GET", `/units/${id}/label`, {});
    assert.equal(label.unitId, id);
    const edit = await stock("GET", `/units/${id}/edit-form`, {});
    const change = { editVersion: edit.editVersion, reason: "成本机况编辑验证", cost: 730, attributes: { battery: 93 } };
    await stock("PATCH", `/units/${id}/details`, change, sales.token, 403);
    await stock("PATCH", `/units/${id}/details`, change);
    await stock("PATCH", `/units/${id}/details`, change, boss.token, 409);
    const unit = await stock("GET", `/units/${id}`, {});
    assert.equal(unit.cost, 730);
    assert.equal(unit.battery, 93);
    const visible = await stock("GET", `/units/${id}`, {}, sales.token);
    assert.equal(visible.cost, undefined);
    assert.equal(visible.imei1, undefined);
    const publicView = await call("GET", `/shop/units/${id}`);
    assert.equal(publicView.price, 1000);
    assert.equal(publicView.cost, undefined);
    assert.equal(publicView.imei1, undefined);
    assert.ok(publicView.imeiMasked && !JSON.stringify(publicView).includes(imei));

    const loan = await call("POST", "/loans", {
      type: "loan_out", counterparty: "隔离验收", phone: fixturePhone, dueAt: "2090-12-31",
      reason: "库存出借验证", requestKey: randomUUID(), unitIds: [id],
    }, boss.token);
    assert.equal((await stock("GET", `/units/${id}`, {})).status, "loaned_out");
    await call("DELETE", `/loans/${loan.id}`, { reason: "借还作废验证" }, warehouse.token, 403);
    assert.equal((await call("DELETE", `/loans/${loan.id}`, { reason: "借还作废验证" }, boss.token)).deleted, true);
    assert.equal((await stock("GET", `/units/${id}`, {})).status, "in_stock");

    const sell = (priceVersion) => call("POST", "/sales-orders", {
      requestKey: randomUUID(), items: [{ unitId: id, channel: "retail", priceVersion }],
      payMethod: "现金", paymentConfirmed: true,
    }, sales.token);
    const refundItem = (sale, expected) => call("POST", `/sales-orders/${sale.id}/refund`, {
      requestKey: randomUUID(), reason: "销售退款验证", items: [{ itemId: sale.items[0].id }],
    }, boss.token, expected);
    const sale = await sell(unit.priceVersion);
    assert.equal(sale.amount, 1000);
    assert.equal(sale.items[0].cost, undefined);
    const sold = await stock("GET", `/units/${id}`, {});
    assert.equal(sold.status, "sold");
    await stock("POST", `/units/${id}/restock`, { restockToken: sold.restockToken, reason: "库存回库验证" });
    const restocked = await stock("GET", `/units/${id}`, {});
    assert.equal(restocked.status, "in_stock");
    const secondSale = await sell(restocked.priceVersion);
    await refundItem(sale, 409);
    assert.equal((await refundItem(secondSale)).status, "refunded");
    assert.equal((await stock("GET", `/units/${id}`, {})).status, "recheck");

    const report = await call("POST", "/stats/export", { reason: "导出验证", requestKey: randomUUID() }, boss.token);
    const csv = await call("GET", `/stats/exports/${report.id}`, {}, boss.token);
    assert.equal(new URL(csv.url).origin, origin);
    const file = await app.inject(new URL(csv.url).pathname);
    assert.equal(file.statusCode, 200);
    assert.match(file.headers["content-type"], /text\/csv/);
    const logs = await call("GET", "/audit-logs", {}, boss.token);
    assert.ok(logs.total > 0);
  });

  await t.test("代理申请、审核、维修与数据库备份", async () => {
    await call("POST", "/agent/applications", { name: "验证代理", phone: fixturePhone, region: "广东省", agreed: true }, customer.token);
    const { list } = await call("GET", "/admin/agent-applications", { status: "pending" }, boss.token);
    const application = list.find((entry) => entry.id === customer.user.id);
    assert.ok(application);
    await call("POST", `/admin/agent-applications/${application.id}/review`, {
      approve: true, remark: "代理审核验证", version: application.version, markupMax: 100,
    }, boss.token);
    assert.equal((await call("GET", "/auth/me", {}, customer.token)).role, "agent");
    const repair = await call("POST", "/repair-orders", {
      requestKey: randomUUID(), kind: "external", model: "测试手机", customer: "隔离验收",
      phone: fixturePhone, fault: "验证开单", identifier: "VPS-" + randomUUID(),
    }, boss.token);
    assert.equal(repair.status, "repairing");

    const maintenance = require("../.runtime/shared/maintenance-runtime");
    const result = await maintenance.run({
      Type: "Timer", TriggerName: maintenance.triggerName(), Time: new Date().toISOString(),
    }, {});
    assert.equal(result.data.backupComplete, true);
    assert.equal(result.data.gcComplete, true);
    const marker = await maintenance.bytesFrom("xiamu-backups", `daily/${result.data.day}/complete.json`);
    const { manifestKey, manifestSha } = JSON.parse(marker);
    assert.equal(sha(await maintenance.bytesFrom("xiamu-backups", manifestKey)), manifestSha);
  });
});
