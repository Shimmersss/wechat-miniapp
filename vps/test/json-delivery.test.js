const assert = require("node:assert/strict");
const { test } = require("node:test");
const { gunzipSync } = require("node:zlib");
const Fastify = require("fastify");
const sharp = require("sharp");
const { jsonDelivery, acceptsGzip } = require("../src/json-delivery");
const { brandAssets } = require("../src/brand-assets");
const { assetNames } = require("../src/release");

test("传输协商尊重禁用、大小写、质量与无压缩优先级", () => {
  for (const header of ["gzip", "br, GZIP, deflate", "zstd, gzip ; q=0.9", "gzip;q=1.000", "gzip;q=0.3,identity;q=0.1"])
    assert.equal(acceptsGzip(header), true, header);
  for (const header of [undefined, "", "*", "br", "gzip;q=0", "gzip;q=0.0, *", "gzip;q=.1", "gzip;q=2",
    "gzip;q=0, gzip", "gzip;q=0.5, identity", "gzip;stuff", "x-gzip", "gzip;q=-1", "gzip;q=0.0001"])
    assert.equal(acceptsGzip(header), false, header);
});

test("仅允许的 JSON 集合按需压缩，字节可还原，私有错误、渠道和写入保持原样", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const delivery = jsonDelivery();
  const sample = { code: 0, data: { list: Array.from({ length: 50 }, (_, i) => ({
    name: "测试设备", color: "蓝色", price: 6789 + i, favorite: i % 2 === 0
  })) }, message: "ok" };
  app.get("/units", delivery("GET", "/units"), (req, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Origin");
    if (req.query.error) reply.code(403);
    if (req.query.small) return reply.send({ code: 0, data: {} });
    if (req.query.large) return reply.send({ code: 0, data: "a".repeat(513 * 1024) });
    return reply.send(sample);
  });
  const collect = (suffix, extra = {}) => app.inject({ url: "/units?view=cards" + suffix, headers: { "accept-encoding": "gzip", ...extra } });
  const raw = await collect("", { "accept-encoding": "br, gzip;q=0" });
  assert.equal(raw.headers["content-encoding"], undefined);
  assert.deepEqual(raw.json(), sample);
  const zip = await collect("");
  assert.equal(zip.headers["content-encoding"], "gzip");
  assert.equal(zip.headers["cache-control"], "no-store");
  assert.equal(zip.headers.vary, "Origin, Accept-Encoding");
  assert.equal(+zip.headers["content-length"], zip.rawPayload.length);
  assert.ok(zip.rawPayload.length < raw.rawPayload.length);
  assert.deepEqual(gunzipSync(zip.rawPayload), raw.rawPayload);
  const reads = await Promise.all(Array.from({ length: 16 }, () => collect("")));
  for (const row of reads) assert.deepEqual(row.headers["content-encoding"] ? gunzipSync(row.rawPayload) : row.rawPayload, raw.rawPayload);
  for (const res of [await collect("&error=1"), await collect("&small=1"), await collect("&large=1"),
    await collect("", { "x-channel": "share" }), await app.inject({ url: "/units", headers: { "accept-encoding":"gzip" } })])
    assert.equal(res.headers["content-encoding"], undefined);
  for (const path of ["/auth/me", "/shop/requests", "/files/:id", "/shop/units/:id", "/staff", "/stats/exports"])
    assert.deepEqual(delivery("GET", path), {});
  assert.equal(typeof delivery("GET", "/shop/covers").onSend, "function");
  assert.deepEqual(delivery("POST", "/shop/covers"), {});
  assert.deepEqual(delivery("POST", "/units"), {});
});

test("批量选机和核价按需压缩，附带顾客资料的核价、开单和写入回执不参与", async t => {
  const delivery = jsonDelivery();
  const app = Fastify();
  t.after(() => app.close());
  const data = { code: 0, data: { items: Array.from({ length: 90 }, (_, id) => ({ id, price: 100 + id, channel: "retail" })) } };
  const paths = ["/sales/scan", "/sales/candidates", "/sales/checkout"];
  for (const url of paths) app.post(url, delivery("POST", url), (req, reply) => reply.send(data));
  const post = (url, payload = {}) => app.inject({ method: "POST", url, payload, headers: { "accept-encoding": "gzip" } });
  for (const url of paths) {
    const compressed = await post(url, { customer: "", phone: "", remark: "" });
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.deepEqual(JSON.parse(gunzipSync(compressed.rawPayload)), data);
    assert.deepEqual(delivery("GET",url), {});
  }
  for (const field of ["customer", "phone", "remark", "customerRequestId", "receipts"]) {
    const res = await post("/sales/checkout", { [field]: field === "receipts" ? [{}] : "有值" });
    assert.equal(res.headers["content-encoding"], undefined);
    assert.deepEqual(res.json(), data);
  }
  for (const path of ["/sales-orders", "/sales/reconcile", "/sales-orders/:id/refund", "/sales-orders/:id/contact", "/auth/staff-wechat-login"])
    assert.deepEqual(delivery("POST", path), {});
});

test("公开分类图支持 WebP 与 PNG，保持原尺寸和透明通道，版本正确返回 304", async t => {
  const app = Fastify();
  t.after(() => app.close());
  app.get("/brand-assets/v1/:file", brandAssets());
  let png = 0, webp = 0;
  for (const name of assetNames) {
    const base = "/brand-assets/v1/" + name, tile = base + "?format=webp";
    const [a,b,c] = await Promise.all([app.inject(base), app.inject(tile), app.inject(tile)]);
    assert.equal(a.headers["content-type"], "image/png");
    assert.equal(b.headers["content-type"], "image/webp");
    assert.equal(b.headers["cache-control"], "public, max-age=86400");
    assert.notEqual(a.headers.etag, b.headers.etag);
    assert.deepEqual(b.rawPayload, c.rawPayload);
    const decoded = res => sharp(res.rawPayload).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const [first, second] = await Promise.all([decoded(a), decoded(b)]);
    assert.equal(first.info.width, second.info.width);
    assert.equal(first.info.height, second.info.height);
    for (let i=3; i<first.data.length; i+=4) assert.equal(first.data[i],second.data[i]);
    const hit = await app.inject({ url: tile, headers: { "if-none-match": "W/" + b.headers.etag } });
    assert.equal(hit.statusCode, 304);
    assert.equal(hit.rawPayload.length, 0);
    assert.equal((await app.inject({ url: base, headers: { "if-none-match": b.headers.etag } })).statusCode, 200);
    png += a.rawPayload.length;
    webp += b.rawPayload.length;
  }
  assert.ok(webp < png);
  assert.equal((await app.inject("/brand-assets/v1/unknown.png?format=webp")).statusCode,404);
});
