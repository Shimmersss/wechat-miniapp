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
const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const fixturePhone = "19900001234";

function testUrl(name) {
  const value = process.env[name];
  if (!value || !/^\/[a-z0-9_]+_test$/.test(new URL(value).pathname))
    throw new Error(`${name} 必须指向单独的 _test 数据库`);
  return value;
}

test("VPS 网关与 PostgreSQL 集成", async (t) => {
  // 测试进程不继承正式微信、代理和 TLS 配置，所有网络只在隔离库和回环地址上验证。
  for (const name of ["WX_APP_ID", "WX_APP_SECRET", "WX_CODE_CHECK_PATH", "WX_CODE_ENV_VERSION", "TLS_CERT_FILE",
    "TLS_KEY_FILE", "HOST", "PORT", "TRUST_LOOPBACK_PROXY", "SESSION_HOURS", "AGENT_LOCK_MINUTES", "SHARE_HOURS"])
    delete process.env[name];
  process.env.NODE_ENV = "test";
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

  await require("./readiness")(t, { owner, pool, app, storage });

  const headers = (token) => token ? { Authorization: "Bearer " + token } : {};
  // 页面控制器的客户、门店员工等会话在同一秒内执行。每个登录会话固定对应一个测试客户端。
  const clients = new Map();
  function testClient(token) {
    if (!clients.has(token)) clients.set(token, "127.2." + Math.floor(clients.size/250) + "." + (1+clients.size%250));
    return clients.get(token);
  }
  async function call(method, path, data = {}, token, expected = 200, extraHeaders = {}) {
    const url = "/api/v1" + path;
    const requestData = method === "GET" ? { query: new URLSearchParams(data).toString() } : { payload: data };
    const response = await app.inject({ method, url, remoteAddress: testClient(token), headers: { ...headers(token), ...extraHeaders }, ...requestData });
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

  await t.test("同一登录客户端连续读取身份达到上限时明确提示稍后再试，保留重试等待时间", async () => {
    const request = { method:"GET", url:"/api/v1/auth/me", remoteAddress:"127.3.0.1", headers:headers(boss.token) };
    for (let i = 0; i < 60; i++) assert.equal((await app.inject(request)).statusCode, 200);
    const limited = await app.inject(request);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().code, 429);
    assert.match(limited.json().message,/稍后/);
    assert.ok(Number(limited.headers["retry-after"]) > 0);
  });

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

  await t.test("员工变更在原会话立即生效，注销不影响同微信的独立顾客会话", async () => {
    const staff = await session({ role: "sales" });
    const current = () => call("GET", "/auth/me", {}, staff.token);
    const before = await current();
    assert.ok(before.permissions.includes("sales:create"));
    await owner.query("UPDATE staff SET role_key='warehouse' WHERE user_id=$1", [staff.user.id]);
    const after = await current();
    assert.equal(after.role, "warehouse");
    assert.ok(!after.permissions.includes("sales:create"));
    assert.equal(after.id, before.id);
    await call("POST", "/auth/logout", {}, staff.token);
    await call("GET", "/auth/me", {}, staff.token, 401);
    assert.equal((await call("GET", "/auth/me", {}, staff.customerToken)).role, "customer");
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

  let publicImage, internalImage, publicVideo, videoPoster;
  await t.test("签名上传、图片直核、缩略图与内部凭证判权", async () => {
    const image = await sharp({ create: { width: 600, height: 500, channels: 3, background: "#8aa3bf" } }).png().toBuffer();
    publicImage = await upload(image, "public", { mediaType: "image", bizType: "unit" });
    internalImage = await upload(image, "internal", { mediaType: "image", bizType: "inboundReceipt" });
    if (process.env.TEST_MP4) {
      const video = await fs.readFile(process.env.TEST_MP4);
      assert.ok(video.length > 5 * 1024 * 1024 && video.length < 25 * 1024 * 1024);
      videoPoster = await upload(image, "public", { mediaType: "image", bizType: "unit_poster" });
      publicVideo = await upload(video, "public", { mediaType: "video", bizType: "unit", posterId: videoPoster.fileId });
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

  await t.test("实际 HTTP 下载、字节范围、断开、文件替换和并发缩略图", async media => {
    await require("./media-http").verifyMedia(media, pool);
  });

  await t.test("标签自定义布局与顾客端首页自定义内容", async (testContext) => {
    const { layoutLabel } = require("../../miniprogram/packages/staff/inventory/label-pdf");
    const { mergeLabelTemplate } = require("../../miniprogram/packages/staff/inventory/label-template-config");
    const printedText = [];
    const canvas = {
      measureText: (value) => ({ width: value.length * 12 }),
      fillRect() {},
      fillText: (value) => printedText.push(value),
    };
    const print = (values, config) => {
      printedText.length = 0;
      layoutLabel(canvas, { name: "标签样机", retail: 1000, ...values }, config, "测试店");
      return [...printedText];
    };
    const legacy = mergeLabelTemplate({ showBarcode: false, price: "retail" });
    assert.ok(print({ warrantyUntil: "2090-12-31", shopWarranty: 30 }, legacy).includes("官保:2090-12-31"));
    const expired = print({ warrantyUntil: "2000-01-01", shopWarranty: 30 }, legacy);
    assert.ok(expired.includes("店保:30天"));
    assert.ok(!expired.some(value => value.includes("官保")));
    const explicit = structuredClone(legacy);
    explicit.rows[0].cells[1].fields = ["officialWarranty", "shopWarranty"];
    explicit.prefixes.officialWarranty = "官方";
    assert.ok(print({ warrantyUntil: "2090-12-31", shopWarranty: 30 }, explicit).includes("官方:2090-12-31  店保:30天"));

    const remaining = structuredClone(legacy);
    remaining.rows[0].cells[1].fields = ["officialWarrantyDays"];
    const fixedClock = testContext.mock.method(Date, "now", () => Date.UTC(2026, 11, 9, 16));
    try {
      assert.ok(print({ warrantyUntil: "2026-12-10" }, remaining).includes("官保:0天"));
      assert.ok(print({ warrantyUntil: "2026-12-12" }, remaining).includes("官保:2天"));
      for (const warrantyUntil of [undefined, "2026-12-09", "2027-02-30"]) {
        assert.ok(!print({ warrantyUntil, shopWarranty: 30 }, remaining).some(value => value.includes("官保")));
      }
    } finally {
      fixedClock.mock.restore();
    }

    const template = await call("GET", "/label-template", {}, boss.token);
    const layout = {
      layout: 2, paper: "60x40", fontSize: "standard",
      prefixes: { battery: "电池", warranty: "店保", wholesale: "批发价", retail: "零售价", system: "" },
      rows: [
        { type: "text", cells: [
          { align: "right", size: "s", fields: ["text", "officialWarrantyDays"], text: " 柜台A " },
          { align: "left", size: "l", fields: ["model", "capacity"], text: "" },
        ] },
        { type: "divider" },
        { type: "barcode", showText: true },
        { type: "text", cells: [{ align: "center", size: "xl", fields: ["retail"], text: "忽略" }] },
      ],
    };
    const saved = await call("PUT", "/label-template", { config: layout, version: template.version }, boss.token);
    assert.equal(saved.config.rows[0].cells[0].text, "柜台A");
    assert.ok(saved.config.rows[0].cells[0].fields.includes("officialWarrantyDays"));
    assert.equal(saved.config.prefixes.officialWarranty, "官保");
    assert.equal(saved.config.rows[3].cells[0].text, "");
    assert.equal((await call("GET", "/label-template", { layout: 2 }, boss.token)).version, saved.version);
    const legacyConfig = {
      paper: "60x40", price: "retail", fontSize: "standard", priceLabel: "零售价", systemLabel: "版本",
      customText: "", showBrand: false, showModel: true, showWarranty: true, showCapacity: true,
      showColor: true, showBattery: true, showGrade: false, showDivider: true, showBarcode: true,
      showCodeText: true, showVersion: true, showSystem: true,
    };
    const legacySaved = await call("PUT", "/label-template", { config: legacyConfig, version: saved.version }, boss.token);
    assert.deepEqual((await call("GET", "/label-template", {}, boss.token)).config, legacyConfig);
    const layoutRead = await call("GET", "/label-template", { layout: 2 }, boss.token);
    assert.deepEqual(layoutRead.config, saved.config);
    assert.equal(layoutRead.version, legacySaved.version);
    await call("PUT", "/label-template", { config: layout, version: saved.version }, sales.token, 403);
    await call("PUT", "/label-template", { config: layout, version: template.version }, boss.token, 409);
    await call("PUT", "/label-template", { config: { showBrand: true }, version: saved.version }, boss.token, 400);
    const sameAlign = structuredClone(layout);
    sameAlign.rows[0].cells[1].align = "right";
    await call("PUT", "/label-template", { config: sameAlign, version: saved.version }, boss.token, 400);
    const twoBarcodes = { ...layout, rows: [...layout.rows, { type: "barcode", showText: false }] };
    await call("PUT", "/label-template", { config: twoBarcodes, version: saved.version }, boss.token, 400);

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
    const initialFeed = await call("GET", "/shop/units", { includeHome: true });
    assert.deepEqual(initialFeed.blocks, []);
    const home = await call("PUT", "/shop-home", { config: { blocks }, version: empty.version }, boss.token);
    const changedFeed = await call("GET", "/shop/units", { includeHome: true });
    assert.notEqual(changedFeed.stamp, initialFeed.stamp);
    assert.deepEqual(changedFeed.blocks.map(b => b.id), ["txt1abc", "img1abc"]);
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

  await t.test("采购作废、库存成本编辑、借还作废、收银退款与导出", async (business) => {
    const stock = (method, path, data, token = boss.token, expected) =>
      call(method, path, data, token, expected);
    const supplier = await stock("POST", "/suppliers", { name: "VPS 测试供应商 " + randomUUID() });
    const modelId = "iphone-air";
    const form = await stock("GET", `/models/${modelId}/form`, {});
    const attributes = {
      version: "国行", networkLock: "无锁", storage: "256G", color: "黑色", grade: "99新",
      activation: "已激活", idLock: "已退出（无锁）", repairStatus: "无拆修", battery: 95,
      warrantyUntil: "2090-12-31", shopWarranty: 30,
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
    await business.test("实拍按顺序维护，防止越权引用、混入内证和过期版本覆盖，商城与缩略图即时更新", async mediaTest => {
      const path = `/units/${id}/public-media`, reason = "确认更新公开实拍";
      const read = (token = boss.token, code) => stock("GET", path, {}, token, code);
      const write = (version, fileIds, code, token = boss.token) =>
        stock("PUT", path, { version, fileIds, reason }, token, code);
      const ids = current => current.files.map(f => f.fileId);
      const first = await read();
      assert.deepEqual(ids(first), [publicImage.fileId]);
      await read(sales.token, 403);
      await read(customer.token, 403);
      const fresh = await sharp({ create: { width: 720, height: 720, channels: 3, background: "#16828c" } }).png().toBuffer();
      const next = await upload(fresh, "public", { mediaType: "image", bizType: "unit" });
      await write(first.version, [internalImage.fileId], 403);
      await write(first.version, [next.fileId], 403, warehouse.token);
      await write(first.version, [next.fileId], 403, sales.token);
      if (videoPoster) await write(first.version, [videoPoster.fileId], 403);
      await write(first.version, [next.fileId, next.fileId.toUpperCase()], 400);
      await write(first.version, Array.from({ length: 10 }, () => randomUUID()), 400);
      await write(first.version, ["../../invalid"], 400);
      assert.deepEqual(ids(await read()), ids(first));
      assert.equal((await write(first.version, ids(first))).updated, false);
      const added = [next.fileId, publicImage.fileId];
      if (publicVideo) added.push(publicVideo.fileId);
      const before = await call("GET", "/shop/units/" + id);
      assert.equal((await write(first.version, added)).updated, true);
      await write(first.version, [], 409);
      const second = await read();
      assert.deepEqual(ids(second), added);
      assert.ok(second.files.every(f => f.scope === "public" && f.url));
      const after = await call("GET", "/shop/units/" + id);
      assert.notEqual(before.stamp, after.stamp);
      assert.equal(after.images.length, 2);
      await mediaTest.test("单机相册、视频恢复与预约快照只取已授权资料", async sub => {
        await require("./product-gallery")(sub, {app, call, customer, id, publicVideo});
      });
      if (publicVideo) {
        assert.equal(after.videos.length, 1);
        assert.ok(second.files[2].posterUrl);
      }
      const cover = new URL(after.images[0]);
      assert.deepEqual((await app.inject(cover.pathname + cover.search)).rawPayload, fresh);
      const thumb = (await stock("GET", "/units", { view: "cards" })).list.find(x => x.id === id).thumbUrl;
      assert.ok(thumb && thumb !== after.images[0]);
      const sorted = added.slice().reverse();
      await write(second.version, sorted, 200, warehouse.token);
      assert.deepEqual(ids(await read()), sorted);
      await write((await read()).version, []);
      assert.deepEqual((await call("GET", "/shop/units/" + id)).images, []);
      await write((await read()).version, ids(first));
      assert.notEqual((await read()).version, first.version);
      await write(first.version, [], 409);
      const detail = await stock("GET", "/units/" + id, {});
      assert.deepEqual(detail.receiptImages.map(x => x.fileId), [internalImage.fileId]);
      assert.deepEqual(detail.publicImages.map(x => x.fileId), ids(first));
      const records = await pool.query("SELECT * FROM audit_logs WHERE object_id=$1 AND action='更新设备实拍'", [id]);
      assert.equal(records.rowCount, 4);
      assert.doesNotMatch(JSON.stringify(records.rows), new RegExp(next.fileId + "|" + internalImage.fileId + "|https?://"));
    });
    await require("./shop-covers")(business,{app, call, customer, id, modelId, internalImage});
    await business.test("分享页使用相同的组合关键词、入口、目录与详情版本，撤销后停止显示", async () => {
      const link = await stock("POST", "/share/links", { unitIds: [id], channel: "customer" });
      const header = { "X-Channel": link.shareId };
      const query = (key, input = {}, status = 200) =>
        call("GET", "/shop/" + key, input, undefined, status, header);
      const detail = await query("shares/" + link.shareId);
      const cards = await query("units", { keyword: "iphone   256G", brandKey: "apple" });
      assert.deepEqual(cards.list.map(r => r.id), [id]);
      assert.ok(detail.stamp);
      assert.equal(cards.stamp, detail.stamp);
      assert.equal((await query("categories", { withStamp: true })).stamp, detail.stamp);
      assert.equal((await query("availability")).stamp, detail.stamp);
      const signed = await query("covers", { ids:id });
      assert.equal(signed.stamp, detail.stamp);
      assert.ok(signed.list[0].cover);
      await query("covers", { ids:id + "," + randomUUID() }, 404);
      const thin = await query("units", { view:"cards" });
      assert.equal(thin.list[0].favorite, undefined);
      assert.equal(thin.list[0].publicFields, undefined);
      assert.equal(thin.list[0].price, cards.list[0].price);
      const item = await query("units/" + id);
      assert.equal(item.stamp, detail.stamp);
      const summary = await query("units/" + id, { view: "contact" });
      assert.equal(summary.contactVersion, item.contactVersion);
      assert.equal(summary.images, undefined);
      assert.equal(summary.price, item.price);
      assert.equal((await query("units", { brandKey: "other-phone" })).total, 0);
      assert.equal((await query("units", { brandKey: "tablet" })).total, 0);
      assert.equal((await query("units", { keyword: "iphone 512G" })).total, 0);
      const count = await query("units", { countOnly: true });
      assert.equal(count.total, 1);
      assert.deepEqual(count.list, []);
      await query("units", { brandKey: "invalid" }, 400);
      assert.ok(!JSON.stringify(detail).includes(imei));
      await stock("PATCH", "/share/links/" + link.shareId + "/revoke", { reason: "结束本次分享" });
      await query("availability", {}, 404);
      await query("covers", { ids:id }, 404);
    });
    const label = await stock("GET", `/units/${id}/label`, {});
    assert.equal(label.unitId, id);
    assert.equal(label.warrantyUntil, "2090-12-31");
    assert.equal(label.shopWarranty, 30);
    assert.equal(label.activation, "已激活");
    const exportLabels = (unitIds, token = boss.token, expected = 200, reason = "导出设备标签") =>
      stock("POST", "/units/labels/export", { unitIds, reason }, token, expected);
    await exportLabels([id], sales.token, 403);
    await exportLabels([id], customer.token, 403);
    await exportLabels([id], boss.token, 400, "");
    await exportLabels([id, id.toUpperCase()], boss.token, 400);
    await exportLabels([id, "00000000-0000-0000-0000-000000000000"], boss.token, 404);
    assert.deepEqual((await exportLabels([id])).labels, [label]);
    const exportTrail = await pool.query("SELECT * FROM audit_logs WHERE action='导出设备标签' AND object_id=$1", [id]);
    assert.equal(exportTrail.rowCount, 1);
    assert.doesNotMatch(JSON.stringify(exportTrail.rows), new RegExp(imei));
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
    const cards = (token, view = "cards", status = 200) =>
      stock("GET", "/units", { view, page: 1, pageSize: 20 }, token, status);
    const fullList = await stock("GET", "/units", { page: 1, pageSize: 20 });
    for (const token of [boss.token, sales.token]) {
      const data = await cards(token);
      const card = data.list.find(item => item.id === id);
      assert.ok(card.imeiMasked.includes("*"));
      assert.doesNotMatch(JSON.stringify(card), new RegExp(imei));
      for (const key of ["imei1", "imei2", "serialNo", "supplier", "parameters", "agentBase", "receiptImages", "internalNote", "publicImages"])
        assert.equal(Object.hasOwn(card, key), false, key);
      assert.equal(card.cost, token === boss.token ? 730 : undefined);
      assert.equal(typeof data.summary.costTotal, token === boss.token ? "number" : "undefined");
      assert.deepEqual(data.counts, fullList.counts);
      assert.equal(data.total, fullList.total);
      assert.ok(JSON.stringify(data).length < JSON.stringify(fullList).length);
    }
    await cards(customer.token, "cards", 403);
    await cards(boss.token, "other", 400);
    const blockContent = ({ blocks }) => blocks.map(({ imageUrl, ...block }) =>
      ({ ...block, signed: Boolean(imageUrl) }));
    assert.deepEqual(blockContent(await call("GET", "/shop/home", { blocksOnly: true })),
      blockContent(await call("GET", "/shop/home")));
    const feed = () => call("GET", "/shop/units", { page: 1, pageSize: 20, includeHome: true });
    const firstPage = await feed();
    const query = { audience: "customer", flag: "showInShop", limit: 20, offset: 0 };
    const readFeed = p_known => rpc("api_shop_feed", { p: query, p_known, p_home: false });
    const initial = await readFeed(null);
    const compact = await readFeed(initial.tag);
    assert.equal(compact.rows, undefined);
    assert.deepEqual(Object.keys(compact.live[0]).sort(), ["id", "lot_count", "price"]);
    const stamp = async () => (await call("GET", "/shop/availability")).stamp;
    assert.match(firstPage.stamp, /^[a-f0-9]{64}$/);
    assert.equal(await stamp(), firstPage.stamp);
    assert.equal((await call("GET", `/shop/units/${id}`)).stamp, firstPage.stamp);
    const card = async () => (await feed()).list.find(row => row.id === id);
    assert.deepEqual(blockContent(firstPage), blockContent(await call("GET", "/shop/home")));
    assert.deepEqual(await card(), firstPage.list.find(row => row.id === id));
    assert.equal((await card()).price, 1000);
    assert.equal((await card()).cost, undefined);
    assert.ok(!JSON.stringify(firstPage).includes(imei));
    await business.test("渠道分类按实际可售范围聚合，综合查找支持品牌和公开配置的组合", async () => {
      const categoryIds = result => result.categories.flatMap(c => c.brands.flatMap(b =>
        b.series.flatMap(s => s.models.map(m => m.id))));
      const catalog = await call("GET", "/shop/categories", { withStamp: true });
      assert.equal(catalog.stamp, await stamp());
      assert.ok(categoryIds(catalog).includes(modelId));
      assert.deepEqual(await call("GET", "/shop/categories"), catalog.categories);
      const combo = await call("GET", "/shop/units", { keyword: "苹果  256G" });
      assert.ok(combo.list.some(u => u.id === id));
      assert.equal((await call("GET", "/shop/units", { keyword: "%__%" })).total, 0);
      assert.equal((await call("GET", "/shop/units", { keyword: imei })).total, 0);
      const peerStamp = () => rpc("api_shop_stamp", { p_peer: true });
      const peerBefore = await peerStamp();
      const initialStamp = await stamp();
      await owner.query("UPDATE units SET cost=cost+1 WHERE id=$1", [id]);
      await owner.query("UPDATE units SET cost=cost-1 WHERE id=$1", [id]);
      assert.equal(await stamp(), initialStamp);
      assert.equal(await peerStamp(), peerBefore);
      await owner.query("UPDATE units SET share_flags=share_flags||'{\"showInShop\":false}' WHERE id=$1", [id]);
      assert.equal(await peerStamp(), peerBefore);
      assert.notEqual(await stamp(), initialStamp);
      assert.ok(!categoryIds(await call("GET", "/shop/categories", { withStamp: true })).includes(modelId));
      const peerCatalog = await rpc("api_shop_visible_catalog", { p_user: { role: "peer" }, p_ids: null });
      assert.ok(peerCatalog.models.some(m => m.id === modelId && m.total === 1));
      assert.deepEqual((await rpc("api_shop_visible_catalog", { p_user: null, p_ids: [] })).models, []);
      await owner.query("UPDATE units SET share_flags=share_flags||'{\"showInShop\":true}' WHERE id=$1", [id]);
      const updated = await stamp();
      await owner.query("UPDATE units SET attributes=attributes||'{\"battery\":92}' WHERE id=$1", [id]);
      assert.notEqual(await stamp(), updated);
      assert.equal((await card()).battery, 92);
      await owner.query("UPDATE units SET attributes=attributes||'{\"battery\":93}' WHERE id=$1", [id]);
      assert.equal((await card()).battery, 93);
    });
    await business.test("并发库存事务反序提交各自可见，未提交与回滚均不改变公开版本", async () => {
      const first = await pool.connect(), second = await pool.connect();
      const before = await stamp();
      try {
        for (const client of [first, second]) {
          await client.query("BEGIN");
          await client.query("SET LOCAL lock_timeout='2s'");
          await client.query("SELECT shop_touch(false)");
        }
        assert.equal(await stamp(), before);
        await second.query("COMMIT");
        const secondVisible = await stamp();
        assert.notEqual(secondVisible, before);
        await first.query("COMMIT");
        const bothVisible = await stamp();
        assert.notEqual(bothVisible, secondVisible);
        await first.query("BEGIN");
        await first.query("SELECT shop_touch(false)");
        await first.query("ROLLBACK");
        assert.equal(await stamp(), bothVisible);
        await second.query("SELECT shop_touch(false)");
        assert.equal((await pool.query("SELECT count(*) FROM shop_revisions WHERE NOT peer")).rows[0].count, "1");
      } finally {
        for (const client of [first, second]) {
          await client.query("ROLLBACK");
          client.release();
        }
      }
    });
    const favoriteUrl = `/shop/favorites/${id}`;
    const saveFavorite = (active, token = customer.token, status) => call("PUT", favoriteUrl, { active }, token, status);
    const favorites = (token = customer.token) => call("GET", "/shop/favorites", {}, token);
    const compare = (ids, token, status) => call("GET", "/shop/compare", { ids: ids.join(",") }, token, status);
    const other = await session();
    const missing = randomUUID();
    await business.test("收藏隔离账号与渠道，命中商品缓存也不泄漏，游客可按顺序对比", async () => {
      await call("GET", "/shop/favorites", {}, undefined, 401);
      await call("PUT", favoriteUrl, { active: true }, undefined, 401);
      await call("PUT", favoriteUrl, { active: true, price: 1 }, customer.token, 400);
      await call("GET", "/shop/favorites", { userId: customer.user.id }, other.token, 400);
      await call("GET", "/shop/favorites", { page: -1 }, customer.token, 400);
      await call("GET", "/shop/compare", { ids: id, audience: "peer" }, customer.token, 400);
      const scoped = { "X-Channel": "abcdefgh12345678" };
      await call("GET", "/shop/favorites", {}, customer.token, 403, scoped);
      await call("PUT", favoriteUrl, { active: true }, customer.token, 403, scoped);
      await call("GET", "/shop/compare", { ids: id }, customer.token, 403, scoped);
      for (const invalid of [[], [id, id], [id, id.toUpperCase()], [id, missing, randomUUID(), randomUUID()], ["bad"]])
        await compare(invalid, undefined, 400);
      const pair = await compare([missing, id]);
      assert.deepEqual(pair.list[0], { id: missing, unavailable: true });
      assert.equal(pair.list[1].id, id);
      assert.equal(pair.list[1].price, 1000);
      assert.doesNotMatch(JSON.stringify(pair), new RegExp(imei));
      const saves = await Promise.all([saveFavorite(true), saveFavorite(true)]);
      assert.ok(saves.every(r => r.active === true && r.favoriteCount === 1));
      assert.equal((await favorites(other.token)).total, 0);
      const mine = await favorites();
      assert.equal(mine.list[0].priceDelta, 0);
      assert.equal(mine.list[0].favorite, true);
      assert.equal(mine.list[0].priceType, "retail");
      assert.equal(mine.stamp, (await call("GET", "/shop/availability", {}, customer.token)).stamp);
      assert.notEqual(mine.stamp, firstPage.stamp);
      for (const token of [customer.token, other.token, undefined, customer.token]) {
        const page = await call("GET", "/shop/units", { page: 1, pageSize: 20 }, token);
        const detail = await call("GET", `/shop/units/${id}`, {}, token);
        assert.equal(page.stamp, detail.stamp);
        for (const item of [page.list.find(u => u.id === id), detail, (await compare([id], token)).list[0]]) {
          assert.equal(item.favorite, token === customer.token);
          for (const key of ["imei1", "serialNo", "cost", "wholesale", "saved_price", "supplier", "internalNote", "template_snapshot"])
            assert.equal(Object.hasOwn(item, key), false);
        }
      }
      await owner.query("UPDATE users SET role='peer' WHERE id=$1", [other.user.id]);
      await saveFavorite(true, other.token);
      assert.equal((await favorites(other.token)).list[0].price, 900);
      assert.equal((await compare([id], other.token)).list[0].priceType, "wholesale");
      await owner.query("UPDATE users SET role='customer' WHERE id=$1", [other.user.id]);
      assert.equal((await favorites(other.token)).total, 0);
      assert.equal((await compare([id], other.token)).list[0].favorite, false);
      assert.equal((await compare([id], other.token)).list[0].price, 1000);
    });
    // 先命中同一页的静态缓存，再从员工端改价，过时版本必须冲突。
    const reprice = (retail, priceVersion, expected) => stock("PATCH", `/units/${id}/price`,
      { retail, priceVersion, reason: "验证公开在售价格" }, boss.token, expected);
    const raised = await reprice(1088, unit.priceVersion);
    await reprice(998, unit.priceVersion, 409);
    assert.notEqual(await stamp(), firstPage.stamp);
    assert.equal((await card()).price, 1088);
    await saveFavorite(true);
    assert.equal((await favorites()).list[0].priceDelta, 88);
    assert.equal((await compare([id], customer.token)).list[0].price, 1088);
    const candidates = (unitIds, token = sales.token, expected) =>
      call("POST", "/sales/candidates", { unitIds }, token, expected);
    const picked = await candidates([id, randomUUID()]);
    assert.equal(picked.total, 1);
    assert.equal(picked.list[0].retail, 1088);
    assert.equal(picked.list[0].wholesale, 900);
    assert.equal(picked.list[0].cost, undefined);
    assert.ok(picked.list[0].imeiMasked && !JSON.stringify(picked).includes(imei));
    await candidates([id], warehouse.token, 403);
    await candidates([id, id], boss.token, 400);
    await candidates([], boss.token, 400);
    const loanCandidates = (unitIds, token = warehouse.token, expected) =>
      call("POST", "/loans/candidates", { unitIds }, token, expected);
    const lending = await loanCandidates([randomUUID(), id]);
    assert.deepEqual(lending.list.map(u => u.id), [id]);
    for (const field of ["cost", "retail", "wholesale", "imei1", "serialNo", "internalNote", "supplier"])
      assert.equal(Object.hasOwn(lending.list[0], field), false);
    assert.equal(lending.list[0].imeiMasked, picked.list[0].imeiMasked);
    await loanCandidates([id, id], warehouse.token, 400);
    await loanCandidates([id], sales.token, 403);
    await loanCandidates(Array.from({ length: 51 }, () => randomUUID()), warehouse.token, 400);
    const { maskSerial } = require("../.runtime/shared/stock-view");
    for (const [serial, masked] of [[null,null],["XYZ","****"],["XY12","****12"],["XX123","****23"],["ABC123","AB****123"]]) {
      assert.equal(maskSerial(serial), masked);
      assert.equal((await pool.query("SELECT stock_mask_serial($1) AS m", [serial])).rows[0].m, masked);
    }
    assert.equal(Number((await readFeed(initial.tag)).live.find(row => row.id === id).price), 1088);
    const repriced = await reprice(1000, raised.priceVersion);
    assert.equal((await card()).price, 1000);
    const previewCount = await call("GET", "/shop/units", { countOnly: true });
    assert.deepEqual(previewCount.list, []);
    assert.equal(previewCount.total, (await call("GET", "/shop/units")).total);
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
    await stock("GET", `/units/${id}/public-media`, {}, boss.token, 409);
    const timeline = (token = boss.token, query = {}) =>
      stock("GET", `/units/${id}/ledger`, { view: "timeline", pageSize: 100, ...query }, token);
    const loanEntry = async token => (await timeline(token)).list.find(row => row.docType === "loan_out");
    assert.equal((await loanEntry(warehouse.token)).document.id, loan.id);
    assert.equal((await loanEntry(sales.token)).document, undefined);
    assert.equal((await loanEntry(sales.token)).doc, undefined);
    assert.deepEqual((await candidates([id])).list, []);
    assert.deepEqual((await loanCandidates([id])).list, []);
    await business.test("设备离开在库状态后收藏只留旧名称，可移除，不能新增或对比旧价", async () => {
      const inactive = (await favorites()).list[0];
      assert.deepEqual(Object.keys(inactive).sort(), ["favorite", "id", "name", "savedAt", "unavailable"]);
      assert.equal(inactive.unavailable, true);
      assert.deepEqual((await compare([id])).list, [{ id, unavailable: true }]);
      await saveFavorite(true, customer.token, 404);
      assert.equal((await saveFavorite(false)).favoriteCount, 0);
      assert.equal((await saveFavorite(false)).favoriteCount, 0);
      assert.equal((await favorites()).total, 0);
    });
    assert.equal(await card(), undefined);
    await call("DELETE", `/loans/${loan.id}`, { reason: "借还作废验证" }, warehouse.token, 403);
    assert.equal((await call("DELETE", `/loans/${loan.id}`, { reason: "借还作废验证" }, boss.token)).deleted, true);
    assert.equal((await stock("GET", `/units/${id}`, {})).status, "in_stock");

    assert.equal((await loanEntry(boss.token)).document, undefined);
    const saleBody = (priceVersion) => ({
      requestKey: randomUUID(), items: [{ unitId: id, channel: "retail", priceVersion }],
      payMethod: "现金", paymentConfirmed: true,
    });
    const sell = (priceVersion) => call("POST", "/sales-orders", saleBody(priceVersion), sales.token);
    const refundItem = (sale, expected) => call("POST", `/sales-orders/${sale.id}/refund`, {
      requestKey: randomUUID(), reason: "销售退款验证", items: [{ itemId: sale.items[0].id }],
    }, boss.token, expected);
    const reconcile = (kind, requestKey, token, orderId, expected) =>
      call("POST", "/sales/reconcile", { kind, requestKey, orderId, reason: "核对结果" }, token, expected);
    const cancelled = saleBody(repriced.priceVersion);
    await reconcile("sale", cancelled.requestKey, warehouse.token, undefined, 403);
    assert.deepEqual(await reconcile("sale", cancelled.requestKey, sales.token), { state: "closed" });
    assert.deepEqual(await reconcile("sale", cancelled.requestKey, sales.token), { state: "closed" });
    await call("POST", "/sales-orders", cancelled, sales.token, 409);
    const create = { ...saleBody(repriced.priceVersion), customer: "核对顾客", phone: fixturePhone, remark: "仅内部可见" };
    // 先持有同一把事务锁，让两个提交及一次核对真正排进等待队列，排除顺序执行造成的假通过。
    const gate = await owner.connect();
    const jobs = [];
    try {
      await gate.query("BEGIN");
      const lock = await gate.query("SELECT pg_backend_pid() pid, pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["sales-submission:sale:" + create.requestKey]);
      for (let i = 1; i <= 3; i++) {
        const result = i === 3 ? reconcile("sale", create.requestKey, sales.token) :
          call("POST", "/sales-orders", create, sales.token);
        jobs.push(result);
        result.catch(() => {}); // 下面统一断言所有任务，即便有请求提前失败也先释放数据库锁。
        const deadline = Date.now() + 3000;
        for (;;) {
          const { rows } = await gate.query(`
            SELECT count(*)::integer AS n FROM pg_locks waiting JOIN pg_locks holding
              USING (locktype, database, classid, objid, objsubid)
            WHERE holding.pid=$1 AND holding.locktype='advisory' AND holding.granted AND NOT waiting.granted
          `, [lock.rows[0].pid]);
          if (rows[0].n >= i) break;
          assert.ok(Date.now() < deadline, "销售与核对未进入同一个事务等待队列");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
    }
    const [sale, replay, concurrent] = await Promise.all(jobs);
    assert.equal(replay.id, sale.id);
    assert.equal(concurrent.orderId, sale.id);
    await call("POST", "/sales-orders", create, boss.token, 409);
    await call("POST", "/sales-orders", { ...create, payMethod: "微信" }, sales.token, 409);
    const settled = await reconcile("sale", create.requestKey, sales.token);
    assert.equal(settled.state, "committed");
    assert.equal(settled.orderId, sale.id);
    assert.equal(settled.quantity, 1);
    await reconcile("sale", create.requestKey, boss.token, undefined, 409);
    const ticket = (order, token, refundCount, expected, extra) => call("POST", "/sales-orders/" + order.id + "/ticket",
      { width: 58, reason: "导出销售小票", refundCount, ...extra }, token, expected);
    await ticket(sale, customer.token, 0, 403);
    await ticket(sale, warehouse.token, 0, 403);
    await ticket(sale, sales.token, 0, 400, { amount: 1 });
    await ticket(sale, sales.token, 0, 400, { reason: "" });
    await ticket(sale, sales.token, 0, 400, { width: 55 });
    const slip = await ticket(sale, sales.token, 0);
    assert.deepEqual(await call("GET", "/sales-orders/" + sale.id + "/ticket", {}, boss.token), { ...slip, refundCount: 0 });
    await call("GET", "/sales-orders/" + sale.id + "/ticket", {}, customer.token, 403);
    assert.equal(slip.no, sale.no);
    assert.equal(slip.netAmount, 1000);
    assert.equal(slip.items[0].price, 1000);
    for (const sensitive of [imei, fixturePhone, "核对顾客", "仅内部可见", "unitId", "cost", "profit", "seller", "agent", "channel", "phone"])
      assert.ok(!JSON.stringify(slip).includes(sensitive));
    assert.equal(sale.amount, 1000);
    assert.notEqual(await stamp(), firstPage.stamp);
    assert.equal(await card(), undefined);
    assert.ok(!(await readFeed(initial.tag)).rows.some(row => row.id === id));
    assert.equal(sale.items[0].cost, undefined);
    const sold = await stock("GET", `/units/${id}`, {});
    assert.equal(sold.status, "sold");
    const todayList = () => stock("GET", "/units", { status: "today_sold", keyword: imei });
    const soldToday = await todayList();
    assert.equal(soldToday.list[0].id, id);
    assert.equal(soldToday.counts.today_sold, 1);
    const bundle = await stock("GET", "/stats/bundle", { dimension: "model" });
    for (const part of ["overview", "visits", "trend", "visit-trend", "breakdown"])
      assert.deepEqual(bundle[part], await stock("GET", "/stats/" + part, {}));
    await call("GET", "/stats/bundle", { dimension: "invalid" }, boss.token, 400);
    const ledger = (mode, token = boss.token, day = today) => call("GET", "/sales/units",
      mode === "day" ? { mode, day } : { mode }, token);
    const archive = (archived, token = boss.token, expected, cycle = sold.soldArchiveToken) => stock("PATCH", `/units/${id}/sold-archive`,
      { archived, cycle, reason: "已售归档验证" }, token, expected);
    await call("GET", "/sales/units", { mode: "day", day: "2026-02-30" }, boss.token, 400);
    await call("GET", "/sales/units", { mode: "sold" }, warehouse.token, 403);
    await call("GET", "/sales/units", { mode: "day", day: today }, customer.token, 403);
    const daily = (await ledger("day", sales.token)).list.find(row => row.unitId === id);
    assert.equal(daily.orderId, sale.id);
    assert.equal(daily.price, 1000);
    assert.equal(daily.imei1, undefined);
    assert.equal(daily.cost, undefined);
    assert.ok(daily.imeiMasked);
    assert.equal((await ledger("sold")).list.find(row => row.unitId === id).imei1, imei);

    const editSold = await stock("GET", `/units/${id}/edit-form`, {});
    assert.equal(editSold.cost, undefined);
    await stock("GET", `/units/${id}/edit-form`, {}, warehouse.token, 403);
    await stock("PATCH", `/units/${id}/details`, { editVersion: editSold.editVersion, reason: "已售编辑验证", cost: 0 }, boss.token, 403);
    await stock("PATCH", `/units/${id}/details`, { editVersion: editSold.editVersion, reason: "已售编辑验证", attributes: { battery: 92 } });
    assert.equal((await stock("GET", `/units/${id}`, {})).battery, 92);
    assert.equal((await call("GET", `/sales-orders/${sale.id}`, {}, boss.token)).items[0].price, 1000);
    await archive(true, sales.token, 403);
    assert.equal((await archive(true)).archived, true);
    await archive(true);
    assert.equal((await todayList()).counts.today_sold, 0);
    assert.equal((await ledger("sold")).list.some(row => row.unitId === id), false);
    assert.equal((await ledger("archived")).list.find(row => row.unitId === id).orderId, sale.id);
    assert.equal((await ledger("day")).list.find(row => row.unitId === id).archived, true);
    assert.equal((await stock("GET", "/units", { status: "sold", keyword: imei })).total, 0);
    assert.equal((await archive(false)).archived, false);
    assert.equal((await stock("GET", "/units", { status: "sold", keyword: imei })).total, 1);
    assert.equal((await archive(true)).archived, true);

    // 16:00 UTC is the next calendar day in China.
    await owner.query("UPDATE sales_orders SET created_at = '2026-02-01 16:00:00+00' WHERE id = $1", [sale.id]);
    assert.equal((await ledger("day", boss.token, "2026-02-01")).total, 0);
    const midnightSale = (await ledger("day", boss.token, "2026-02-02")).list[0];
    assert.equal(midnightSale.orderId, sale.id);
    assert.equal(midnightSale.soldAt, "2026-02-02 00:00");
    await archive(false);
    assert.equal((await todayList()).total, 0);
    assert.equal((await stock("GET", "/units", { status: "sold", keyword: imei })).total, 1);
    async function withReceipt(method, suffix, operation, data, unitId = id) {
      const body = { ...data, view: "work", requestKey: randomUUID() };
      const attempt = () => stock(method, "/units/" + unitId + suffix, body);
      const record = await attempt();
      assert.deepEqual(record, { operation, id: unitId, state: "committed" });
      assert.deepEqual(await attempt(), record);
      assert.deepEqual(await stock("POST", "/units/reconcile", { operation, requestKey: body.requestKey }), record);
    }
    await withReceipt("PATCH", "/sold-archive", "soldArchive", {
      archived: true, cycle: sold.soldArchiveToken, reason: "确认已售归档"
    });
    const archivedUnit = await stock("GET", `/units/${id}`, {});
    await withReceipt("POST", "/restock", "restock", { restockToken: archivedUnit.restockToken, reason: "库存回库验证" });
    const restocked = await stock("GET", `/units/${id}`, {});
    assert.equal(restocked.status, "in_stock");
    assert.equal(await card(), undefined); // 回库不等于重新上架
    assert.equal(restocked.soldArchived, undefined);
    const originalRecord = () => call('GET', '/sales-orders/'+sale.id+'/record', {}, boss.token);
    const duringReturn = await originalRecord();
    assert.equal(duringReturn.items[0].blocked, 'restocked');
    assert.equal(duringReturn.remaining, 0);
    assert.equal(duringReturn.eligible, 0);
    const secondSale = await sell(restocked.priceVersion);
    assert.equal((await originalRecord()).items[0].blocked, 'resold');
    assert.equal((await call('GET','/sales-orders/'+secondSale.id+'/record',{},boss.token)).eligible,1);
    await call('POST','/sales-orders/'+sale.id+'/refund/preview',
      {kind:'return',items:[{itemId:sale.items[0].id}]},boss.token,409);
    assert.equal((await todayList()).total, 1);
    const byDate = { mode: "sold", from: today, to: today, keyword: "AIR 256 黑色" };
    const filtered = await stock("GET", "/sales/units", byDate);
    assert.equal(filtered.total, 1);
    assert.deepEqual(filtered.summary, { gross: 1000, refund: 0, net: 1000 });
    assert.equal((await stock("GET", "/sales/units", { ...byDate, from: "2026-02-02", to: "2026-02-02" })).total, 0);
    await stock("GET", "/sales/units", { ...byDate, to: "2025-01-01" }, boss.token, 400);
    const tail = imei.slice(-4);
    assert.equal((await stock("GET", "/units", { status: "sold", keyword: tail }, sales.token)).list[0].id, id);
    assert.equal((await stock("GET", "/units", { status: "in_stock", keyword: tail })).total, 0);
    assert.equal((await stock("GET", "/units", { keyword: "iPhoneAir 黑色 256" })).list[0].id, id);
    const orders = await stock("GET", "/sales-orders", { keyword: tail, pageSize: 1 });
    assert.equal(orders.list.length, 1);
    assert.deepEqual(orders.summary, { qty: 2, gross: 2000, refund: 0, net: 2000 });
    const currentSold = (await ledger("sold")).list.filter(row => row.unitId === id);
    assert.equal(currentSold.length, 1);
    assert.equal(currentSold[0].orderId, secondSale.id);
    await archive(true, boss.token, 409);
    const currentCycle = (await stock("GET", `/units/${id}`, {})).soldArchiveToken;
    await archive(true, boss.token, 200, currentCycle);
    await refundItem(sale, 409);
    const refundBody = { requestKey: randomUUID(), reason: "确认已办理退货退款", items: [{ itemId: secondSale.items[0].id }] };
    const sendRefund = (body, expected) => call("POST", "/sales-orders/" + secondSale.id + "/refund", body, boss.token, expected);
    await reconcile("refund", refundBody.requestKey, sales.token, secondSale.id, 403);
    const newKey = randomUUID();
    assert.equal((await reconcile("refund", newKey, boss.token, secondSale.id)).state, "closed");
    await sendRefund({ ...refundBody, requestKey: newKey }, 409);
    assert.equal((await sendRefund(refundBody)).status, "refunded");
    assert.equal((await sendRefund(refundBody)).refunds.length, 1);
    assert.equal((await reconcile("refund", refundBody.requestKey, boss.token, secondSale.id)).orderId, secondSale.id);
    await reconcile("refund", refundBody.requestKey, boss.token, sale.id, 409);
    await ticket(secondSale, boss.token, 0, 409);
    const refundedSlip = await ticket(secondSale, boss.token, 1, 200, { width: 80 });
    assert.equal(refundedSlip.items[0].returned, true);
    assert.equal(refundedSlip.refundAmount, 1000);
    assert.equal(refundedSlip.netAmount, 0);
    assert.equal((await pool.query("SELECT count(*)::int n FROM audit_logs WHERE action='导出销售小票' AND object_id = $1", [secondSale.id])).rows[0].n, 1);
    const recheck = await stock("GET", `/units/${id}`, {});
    assert.equal(recheck.status, "recheck");
    assert.equal(recheck.soldArchived, undefined);
    assert.equal((await todayList()).total, 0);
    const refundedRow = (await ledger("day")).list.find(row => row.orderId === secondSale.id);
    assert.equal(refundedRow.returned, true);
    assert.equal(refundedRow.net, 0);
    assert.deepEqual((await ledger("day")).summary, { gross: 1000, refund: 1000, net: 0 });
    assert.equal((await ledger("archived")).list.some(row => row.unitId === id), false);
    const archiveLogs = await pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE object_id = $1 AND action IN ('归档已售设备','恢复已售设备')", [id]);
    assert.equal(archiveLogs.rows[0].n, 6);

    await business.test("退货后仓管复检未通过，页面保留待检、写入结论且不展示销售单", async test => {
      const { openPage, tap } = require("./page-driver");
      const stale = await openPage(test, { app, call, token: warehouse.token,
        route: "packages/staff/inventory/detail", query: { id } });
      await stale.page.openEditor("recheck");
      stale.page.onResult(tap({ value:"pass" }));
      const { page, confirm } = await openPage(test, { app, call, token: warehouse.token,
        route: "packages/staff/inventory/detail", query: { id } });
      assert.equal(page.data.actions.primary.key, "recheck");
      assert.equal(page.data.actions.link, null);
      await page.onAction(tap({ key: "recheck" }));
      assert.equal(page.data.editor.kind, "recheck");
      page.onSave();
      assert.match(page.data.editor.error, /请选择复检结论/);
      page.onResult(tap({ value: "fail" }));
      const saving = page.onSave();
      confirm();
      await saving;
      assert.equal(page.data.tab, "history");
      assert.equal(page.data.detail.status, "recheck");
      assert.equal(page.data.actions.primary.key, "recheck");
      assert.equal(page.data.ledger[0].title, "复检未通过");
      assert.equal(page.data.ledger[0].reason, "登记复检未通过");
      const submit = stale.page.onSave();
      stale.confirm();
      await submit;
      assert.ok(stale.page.data.editor.conflict);
      await stale.page.onCompareEdits();
      stale.page.onApplyVersions();
      assert.equal(stale.page.data.editor.result, "");
      await stale.page.onSave();
      assert.match(stale.page.data.editor.error, /请选择复检结论/);
      assert.equal(stale.modals.length, 0);
    });
    const recheckForm = await stock("GET", `/units/${id}/recheck-form`, {});
    await stock("POST", `/units/${id}/recheck`, {
      result: "pass", inspectionVersion: recheckForm.inspectionVersion, reason: "退款后复检验证",
    });
    await stock("PATCH", `/units/${id}/share-flags`, { showInShop: true, sharePeer: true, shareAgent: true });
    assert.equal((await call("GET", `/shop/units/${id}`)).price, 1000);
    assert.equal((await card()).price, 1000);
    const available = await stock("GET", `/units/${id}`, {});
    const pristinePrefix = "99100000" + String(randomInt(1_000_000)).padStart(6, "0");
    const pristineImei = Array.from({ length: 10 }, (_, i) => pristinePrefix + i).find(isImei);
    const pristineInput = {
      modelId, supplierId: supplier.id, templateVersion: form.version, imei1: pristineImei, attributes,
      cost: 700, retail: 1000, wholesale: 900, agentBase: 950, inspectionConfirmed: true,
    };
    const pristine = await stock("POST", "/inbound/units", pristineInput);
    const count = await stock("POST", "/stocktake-sessions", {
      requestKey: randomUUID(), modelId, statuses: ["in_stock"], note: "进行中盘点内移出与删除验证",
    });
    const pending = () => stock("GET", `/stocktake-sessions/${count.id}/units`, { state: "pending", pageSize: 100 });
    assert.ok((await pending()).list.some(row => row.id === id && row.status === "in_stock"));
    assert.ok((await pending()).list.some(row => row.id === pristine.id));
    const changeAvailability = (withdrawn, cycle, token = boss.token, expected) =>
      stock("PATCH", `/units/${id}/withdrawal`, { withdrawn, cycle, reason: "可售库存调整验证" }, token, expected);
    assert.equal((await stock("GET", `/units/${id}`, {}, sales.token)).withdrawalCycle, undefined);
    await changeAvailability(true, available.withdrawalCycle, sales.token, 403);
    await stock("DELETE", `/units/${id}`, { reason: "保留销售单" }, boss.token, 409);
    assert.equal((await changeAvailability(true, available.withdrawalCycle)).status, "withdrawn");
    await withReceipt("DELETE", "", "void", { reason: "删除盘点中误录设备" }, pristine.id);
    await stock("GET", `/units/${pristine.id}`, {}, boss.token, 404);
    const removed = await stock("GET", `/units/${id}`, {});
    assert.equal(removed.imei1, imei);
    assert.deepEqual(removed.flags, { showInShop: false, sharePeer: false, shareAgent: false });
    assert.equal((await stock("GET", "/units", { keyword: imei })).total, 0);
    const removedList = await stock("GET", "/units", { status: "withdrawn", keyword: imei });
    assert.equal(removedList.list[0].id, id);
    assert.ok(removedList.counts.withdrawn >= 1);
    await call("GET", `/shop/units/${id}`, {}, undefined, 404);
    assert.deepEqual((await call("GET", "/shop/covers", { ids:id })).list, [{ id, unavailable:true }]);
    assert.equal(await card(), undefined);
    await call("GET", "/sales/lookup", { code: imei }, sales.token, 409);
    await stock("PATCH", `/units/${id}/share-flags`, { showInShop: true }, boss.token, 409);
    assert.equal((await ledger("day")).list.find(row => row.orderId === secondSale.id).refunded, 1000);
    assert.ok((await pending()).list.some(row => row.id === id && row.status === "withdrawn"));
    const closed = await stock("POST", `/stocktake-sessions/${count.id}/close`, {});
    assert.equal(closed.expectedCount, count.expectedCount);
    assert.ok(closed.changed.some(row => row.id === id && row.from === "in_stock" && row.to === "withdrawn"));
    assert.ok(closed.changed.some(row => row.id === pristine.id && row.to === "voided"));
    assert.ok(!closed.missingIds.includes(id) && !closed.missingIds.includes(pristine.id));
    const replacement = await stock("POST", "/inbound/units", pristineInput);
    assert.notEqual(replacement.id, pristine.id);
    for (const desired of [[replacement.id, id], [id, replacement.id]]) {
      assert.deepEqual((await exportLabels(desired)).labels.map(x => x.unitId), desired);
    }
    await changeAvailability(false, available.withdrawalCycle, boss.token, 409);
    await withReceipt("PATCH", "/withdrawal", "withdrawal", {
      withdrawn: false, cycle: removed.withdrawalCycle, reason: "确认恢复可售库存"
    });
    assert.equal((await stock("GET", `/units/${id}`, {})).status, "in_stock");
    const restored = await stock("GET", "/sales/lookup", { code: imei });
    assert.equal(restored.id, id);
    assert.deepEqual(restored.flags, removed.flags);
    assert.ok(restored.priceVersion > available.priceVersion);
    assert.equal((await stock("GET", `/units/${id}/ledger`, {})).list
      .filter(row => row.docType === "inventory_withdrawal").length, 2);

    await business.test("流水按岗位连回有效原单，退款穿透到销售单，档案审计只返回获准的变化", async () => {
      const all = await timeline();
      assert.equal(all.includesAudit, true);
      assert.equal(all.list.length, all.total);
      assert.equal(new Set(all.list.map(row => row.key)).size, all.total);
      assert.ok(all.list.some(row => row.changes?.some(change => change.key === "cost" && change.after === 730)));
      assert.ok(all.list.some(row => row.action === "归档已售设备"));
      const paged = await timeline(boss.token, { page: 2, pageSize: 3 });
      assert.deepEqual(paged.list, all.list.slice(3, 6));
      const self = await timeline(sales.token);
      assert.equal(self.includesAudit, false);
      assert.ok(!self.list.some(row => row.docType === "audit"));
      const returned = self.list.find(row => row.docType === "refund");
      assert.equal(returned.document.id, secondSale.id);
      assert.equal(returned.document.type, "sale");
      assert.equal(returned.document.no, secondSale.no);
      assert.notEqual(returned.doc, secondSale.id);
      assert.equal(returned.reason, null);
      const noSale = await timeline(warehouse.token);
      assert.ok(!noSale.list.some(row => row.document?.type === "sale" || row.docType === "audit"));
      assert.doesNotMatch(JSON.stringify(self), new RegExp(imei + "|" + fixturePhone + "|" + loan.id));
      const old = await stock("GET", `/units/${id}/ledger`, { pageSize: 100 });
      assert.equal(old.includesAudit, false);
      assert.equal(old.total, self.total);
      await stock("GET", `/units/${id}/ledger`, { view: "raw" }, boss.token, 400);
      await stock("GET", `/units/${id}/ledger`, { view: "timeline" }, customer.token, 403);
    });
    await require("./record-flow")(business, { app, call, boss, sales, warehouse, id });
    await require("./unit-actions")(business, { app, call, owner, boss, sales, warehouse, customer, id, upload });
    const refundedOrders = await stock("GET", "/sales-orders", {
      status: "refunded", keyword: "air 256", from: today, to: today, sellerId: sales.user.id,
    });
    assert.deepEqual(refundedOrders.summary, { qty: 1, gross: 1000, refund: 1000, net: 0 });
    const removeSupplier = (token, expected) => stock("DELETE", `/suppliers/${supplier.id}`, { reason: "删除验证" }, token, expected);
    await removeSupplier(warehouse.token, 403);
    assert.equal((await removeSupplier(boss.token)).deleted, true);
    await removeSupplier(boss.token);
    assert.equal((await stock("GET", "/suppliers", { keyword: supplier.name })).total, 0);
    assert.equal((await stock("GET", `/units/${id}`, {})).supplier, supplier.name);
    await stock("PUT", `/suppliers/${supplier.id}`, { name: supplier.name }, boss.token, 404);
    await stock("POST", "/purchase-orders", {
      supplierId: supplier.id, expectedAt: today, lines: [{ modelId, quantity: 1, unitCost: 650, attributes }],
    }, boss.token, 400);
    assert.notEqual((await stock("POST", "/suppliers", { name: supplier.name })).id, supplier.id);

    const report = await call("POST", "/stats/export", { reason: "导出验证", requestKey: randomUUID() }, boss.token);
    const csv = await call("GET", `/stats/exports/${report.id}`, {}, boss.token);
    assert.equal(new URL(csv.url).origin, origin);
    const file = await app.inject(new URL(csv.url).pathname);
    assert.equal(file.statusCode, 200);
    assert.match(file.headers["content-type"], /text\/csv/);
    const logs = await call("GET", "/audit-logs", {}, boss.token);
    assert.ok(logs.total > 0);
  });

  await t.test("访客批量写入、重复投递与无效记录裁剪", async () => {
    const visitorId = randomUUID();
    const item = () => ({ type: "pv", eventId: randomUUID(), route: "pages/shop/index" });
    const a = item();
    const events = [a, a, { ...item(), unitId: "invalid" }, { ...item(), route: "packages/staff/inventory/list" }, item()];
    const send = () => call("POST", "/visits/batch", { visitorId, events });
    assert.deepEqual(await send(), { accepted: 2, ignored: 3 });
    assert.deepEqual(await send(), { accepted: 0, ignored: 5 });
    assert.deepEqual(await call("POST", "/visits/batch", { visitorId, events: Array.from({ length: 100 }, item) }),
      { accepted: 100, ignored: 0 });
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
    const completeKey = `daily/${result.data.day}/complete.json`;
    await maintenance.put(completeKey, marker);
    await assert.rejects(maintenance.put(completeKey, Buffer.from("{}")), /拒绝覆盖/);
    assert.deepEqual(await maintenance.bytesFrom("xiamu-backups", completeKey), marker);
    const { manifestKey, manifestSha } = JSON.parse(marker);
    assert.equal(sha(await maintenance.bytesFrom("xiamu-backups", manifestKey)), manifestSha);
  });

  await t.test("代理库翻到第六页，按编号及公开属性定位；确认报价防止覆盖，降上限后受控重发", async () => {
    const agent = customer.token;
    const read = (params = {}, code = 200) => call("GET", "/agent/units", params, agent, code);
    await call("GET", "/agent/units", {}, boss.token, 403);
    const { rows: [actor] } = await owner.query("SELECT inbound_operator_id FROM units LIMIT 1");
    await owner.query(`
      INSERT INTO units(model_id, status, condition_type, cost, retail, wholesale, agent_base, serial_no,
                        inbound_operator_id, template_snapshot, attributes, share_flags)
      SELECT 'iphone-air', 'in_stock', 'used', 600, 1000, 850, 950, 'STOCK-'||j, $1,
        '{"fields":[{"key":"color","visibility":["customer"]},{"key":"grade","visibility":["internal"]}]}',
        '{"color":"测试银灰","grade":"内部档案"}',
        jsonb_build_object('shareAgent', j <= 111)
      FROM generate_series(1,112) j`, [actor.inbound_operator_id]);
    const last = await read({ page: 6, pageSize: 20, keyword: "苹果 测试银灰" });
    assert.equal(last.total, 111);
    assert.equal(last.list.length, 11);
    assert.equal((await read({ keyword: "内部档案" })).total, 0);
    assert.equal((await read({ keyword: "测试银灰%" })).total, 0);
    const { id } = last.list[10];
    const [target] = (await read({ unitId: id })).list;
    assert.equal(target.id, id);
    assert.equal(target.sharePrice, 950);
    assert.equal(target.grade, "");
    assert.equal(target.markup, 0);
    await read({ filter: "invalid" }, 400);
    await read({ unitId: "invalid" }, 400);
    const path = "/agent/units/" + id;
    const quote = (markup, expected = 200) => call("POST", path + "/quote", { markup }, agent, expected);
    const reason = "确认代理加价";
    const save = (q, markup, expected = 200, why = reason) => call("PUT", path + "/markup", { markup }, agent, expected, {
      "If-Match": '"' + q.revision + '"', "X-Action-Reason": encodeURIComponent(why)
    });
    await quote(100.01, 400);
    await quote(-1, 400);
    await call("POST", path + "/quote", { markup: 12, sharePrice: 88 }, agent, 400);
    await call("POST", path + "/quote", { markup: 12 }, warehouse.token, 403);
    const v1 = await quote("30.50");
    assert.equal(v1.sharePrice, 980.5);
    assert.equal(v1.aboveRetail, false);
    assert.equal((await read({ unitId: id })).list[0].markup, 0);
    await call("PUT", path + "/markup", { markup: 30.50 }, agent, 409);
    await save(v1, 30.50, 400, "");
    await save(v1, 31, 409);
    const first = await save(v1, 30.50);
    assert.equal(first.sharePrice, 980.5);
    for (const card of [target, v1, first]) {
      for (const k of ["agentBase", "agent_base", "imei1", "serialNo", "cost", "wholesale", "supplier", "internalNote"])
        assert.ok(!(k in card), k);
    }
    await save(v1, 30.50, 409);
    const concurrent = await quote(75);
    const confirm = () => app.inject({
      method: "PUT", url: "/api/v1" + path + "/markup", payload: { markup: 75 },
      headers: { ...headers(agent), "If-Match": '"' + concurrent.revision + '"', "X-Action-Reason": encodeURIComponent(reason) }
    });
    const saved = await Promise.all([confirm(), confirm()]);
    assert.deepEqual(saved.map(r => r.statusCode).sort(), [200, 409]);
    assert.equal((await read({ filter: "custom", unitId: id })).total, 1);
    assert.equal((await read({ filter: "above", unitId: id })).list[0].sharePrice, 1025);
    const audit = await pool.query("SELECT reason FROM audit_logs WHERE action='代理设置加价' AND object_id=$1", [id]);
    assert.deepEqual(audit.rows, [{ reason }, { reason }]);

    const share = (status = 200) => call("POST", "/share/links", { unitId: id, channel: "agent" }, agent, status);
    const link = await share();
    assert.equal(link.price, 1025);
    const waiting = await quote("20");
    const { list } = await call("GET", "/admin/agents", {}, boss.token);
    const current = list.find(a => a.id === customer.user.id);
    await call("PATCH", "/admin/agents/" + current.id, { version: current.version, markupMax: 40, reason: "调整上限" }, boss.token);
    await save(waiting, 20, 409);
    const unavailable = await read({ filter: "blocked" });
    assert.equal(unavailable.blocked, 1);
    assert.equal(unavailable.list[0].id, id);
    assert.equal(unavailable.list[0].sharePrice, null);
    await share(409);
    const updated = await save(await quote(20), 20);
    assert.equal(updated.sharePrice, 970);
    assert.equal((await share()).price, 970);
    assert.equal((await call("GET", "/shop/shares/" + link.shareId)).price, 1025);
    const shareHeaders = { "X-Channel": link.shareId };
    const snapshot = await call("GET", "/shop/facets", { priceMin: 1025 }, undefined, 200, shareHeaders);
    assert.deepEqual([snapshot.total, snapshot.minPrice, snapshot.maxPrice], [1, 1025, 1025]);
    const directory = await call("GET", "/shop/categories", {}, undefined, 200, shareHeaders);
    assert.equal(directory[0].brands[0].series[0].models[0].price, 1025);
    const oldQuote = await quote(10);
    await owner.query("UPDATE units SET price_version=price_version+1,agent_base=960 WHERE id=$1", [id]);
    await save(oldQuote, 10, 409);
    await owner.query("UPDATE units SET share_flags='{}' WHERE id=$1", [id]);
    assert.equal((await read({ unitId: id })).total, 0);
    await quote(10, 409);
  });
  await require("./agent-flow")(t, { call, app, owner, session, customer, sales, boss, fixturePhone });
  await require("./customer-contact")(t, { call, app, owner, session, customer, sales, boss, fixturePhone });
  await require("./share-flow")(t, { call, owner, session, fixturePhone });
  await require("./stock-cards")(t, { app, call, owner, session, boss });
  await require("./sales-register")(t, { app, call, owner, boss, sales, warehouse, customer, upload, fixturePhone });
  await require("./report-insights")(t, { app, call, owner, session, boss, sales, warehouse, customer, today });
  await require("./inbound-flow")(t, { app, call, owner, session, boss, sales, warehouse, customer });
  await require("./catalog-flow")(t, { app, call, owner, session, boss, warehouse, customer });
  await require("./purchase-flow")(t, { app, call, owner, session, boss, warehouse, sales, customer, upload, today, fixturePhone });
  await require("./receiving")(t, { app, call, owner, session, boss, warehouse, sales, customer, upload, today, fixturePhone });
  await require("./stocktake-flow")(t, { app, call, owner, session, boss, warehouse, sales, customer });
  await require("./loan-flow")(t, { app, call, owner, session, boss, warehouse, sales, customer, upload, today, fixturePhone });
  await require("./repair-flow")(t, { app, call, owner, session, boss, warehouse, sales, customer, upload, today, fixturePhone });
  await require("./staff-flow")(t, { app, call, owner, rpc, session, boss, warehouse, sales, customer, fixturePhone });
  await require("./audit-flow")(t, { app, call, owner, session, boss, warehouse, sales, customer, fixturePhone });
  await require("./storefront")(t,{app,call,owner,session,boss,sales,customer,upload,publicImage,internalImage});
  await require("./shop-discovery")(t,{app,call,owner,session,boss});
  await require("./label-flow")(t,{app,call,owner,session,boss,sales,customer,warehouse});
  await require("./sale-dossier")(t,{app,call,owner,session,boss,sales,customer,warehouse,upload,fixturePhone});
  await require("./workspace-flow")(t,{app,call,owner,session,boss,sales,warehouse,customer,today});
  await require("./staff-lookup")(t,{app,call,owner,session,boss,sales,warehouse,customer,today,fixturePhone});
});
