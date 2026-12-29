const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const { randomBytes, randomUUID, createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const sharp = require("sharp");
const { createStorage } = require("../src/storage");
const { CHUNK_BYTES } = require("../src/media");
const { createApp } = require("../src/app");

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function verifyMedia(t, pool) {
  // 使用真实 TCP 套接字和 PG。只记录分块读取的长度，不记录签名、文件名或内容。
  const slices = [];
  const measured = {
    query(sql, args) {
      if (sql.includes("substr(content,")) slices.push(args[3]);
      return pool.query(sql, args);
    }
  };
  const storage = createStorage(measured, "https://store.example", randomBytes(32));
  const app = await createApp({ pool, storage });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = app.server.address().port;
  t.after(() => app.close());

  function get(path, headers = {}, method = "GET") {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, response => {
        const chunks = [];
        response.on("data", buf => chunks.push(buf));
        response.once("error", reject);
        response.once("end", () => resolve({
          status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)
        }));
      });
      req.once("error", reject);
      req.end();
    });
  }

  async function put(bytes, mime) {
    const bucket = "xiamu-staging";
    const key = randomUUID();
    const replace = async (data) => assert.ok((await storage.put(bucket, key, data, mime, true)).ok);
    await replace(bytes);
    const signed = await storage.request("object/sign/" + bucket + "/" + key, {
      method: "POST", body: JSON.stringify({ expiresIn: 120 })
    });
    const path = new URL((await signed.json()).fullSignedURL).pathname;
    const remove = () => storage.request("object/" + bucket + "/" + key, { method: "DELETE" });
    t.after(remove);
    return { path, replace, remove, claim: storage.authorize(path.split("/").at(-1), "GET") };
  }

  const bytes = process.env.TEST_MP4 ? await fs.readFile(process.env.TEST_MP4) : randomBytes(6 * CHUNK_BYTES + 31);
  const media = await put(bytes, process.env.TEST_MP4 ? "video/mp4" : "application/octet-stream");
  const { path } = media;
  const info = await get(path, {}, "HEAD");
  assert.equal(info.status, 200);
  assert.equal(+info.headers["content-length"], bytes.length);
  assert.equal(info.body.length, 0);
  const etag = info.headers.etag;
  assert.match(etag, /^"[A-Za-z0-9_-]+"$/);
  assert.equal((await get(path, { "If-None-Match": '"other", W/' + etag })).status, 304);
  assert.equal((await get(path, { "If-None-Match": "*" })).status, 304);
  const shortHead = await get(path, { Range: "bytes=99-201" }, "HEAD");
  assert.equal(shortHead.status, 206);
  assert.equal(+shortHead.headers["content-length"], 103);
  for (const range of ["bytes=7-2", "bytes=-0", "bytes=-", "bytes=1-3,5-9", "bytes=" + bytes.length + "-"]) {
    const res = await get(path, { Range: range });
    assert.equal(res.status, 416);
    assert.equal(res.headers["content-range"], "bytes */" + bytes.length);
    assert.equal(res.body.length, 0);
  }
  assert.deepEqual(slices, [], "原件 HEAD、304 和 416 不应读取文件内容");
  const piece = await get(path, { Range: "bytes=9-11", "If-Range": etag });
  assert.equal(piece.status, 206);
  assert.equal(piece.headers["content-range"], "bytes 9-11/" + bytes.length);
  assert.deepEqual(piece.body, bytes.subarray(9, 12));
  assert.deepEqual(slices, [3]);
  assert.deepEqual((await get(path, { Range: "bytes=-125" })).body, bytes.subarray(-125));
  assert.deepEqual((await get(path, { Range: "bytes=" + (bytes.length - 20) + "-" })).body, bytes.subarray(-20));
  slices.length = 0;
  const full = await get(path, { Range: "bytes=1-7", "If-Range": '"obsolete"' });
  assert.equal(full.status, 200);
  assert.equal(sha(full.body), sha(bytes));
  assert.ok(Math.max(...slices) <= CHUNK_BYTES);
  assert.equal(slices.length, Math.ceil(bytes.length / CHUNK_BYTES));
  assert.equal(full.headers["cache-control"], "private, no-store");

  slices.length = 0;
  await new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path }, res => {
      res.once("data", () => { res.destroy(); resolve(); });
      res.once("error", reject);
    });
    req.once("error", reject);
  });
  await delay(110);
  assert.ok(slices.length < Math.ceil(bytes.length / CHUNK_BYTES), "断开后不应继续读完整件");
  // 每条流先查元数据。并发读同一段只需一个在途查询，结束后再读必须查库。
  const video = process.env.TEST_MP4 ? media : await put(bytes.subarray(0, CHUNK_BYTES), "video/mp4");
  const { buffer } = require("node:stream/consumers");
  const readRange = (range, cancelled) => storage.download(video.claim, { range, cancelled });
  const window = "bytes=1-65536";
  const overlapping = await Promise.all([
    readRange(window), readRange(window), readRange(window), readRange("bytes=2-65537"),
    readRange("bytes=1-65535"), readRange(window, () => true)
  ]);
  slices.length = 0;
  const parts = await Promise.all(overlapping.map(result => buffer(result.body)));
  for (const part of parts.slice(0, 3)) assert.deepEqual(part, bytes.subarray(1, 65537));
  assert.deepEqual(parts[3], bytes.subarray(2, 65538));
  assert.deepEqual(parts[4], bytes.subarray(1, 65536));
  assert.equal(parts[5].length, 0);
  assert.deepEqual(slices.sort(), [65535, 65536, 65536]);
  assert.deepEqual(await buffer((await readRange(window)).body), parts[0]);
  assert.equal(slices.length, 4, "已完成的原件读取不留缓存");

  // 两条已获取旧元数据的流与新版本并发，失败不能传给新版本，残余块也不能跨版本复用。
  const old = await Promise.all([readRange(window), readRange(window)]);
  const replacement = randomBytes(65537);
  await video.replace(replacement);
  const newRange = await readRange(window);
  slices.length = 0;
  const results = await Promise.allSettled([...old, newRange].map(result => buffer(result.body)));
  for (const item of results.slice(0, 2)) {
    assert.equal(item.status, "rejected");
    assert.equal(item.reason.code, "MEDIA_CHANGED");
  }
  assert.equal(results[2].status, "fulfilled");
  assert.deepEqual(results[2].value, replacement.subarray(1));
  assert.equal(slices.length, 2);

  const changed = await storage.download(media.claim);
  await media.replace(Buffer.from("updated"));
  await assert.rejects(async () => {
    for await (const _ of changed.body) assert.fail("不得返回新版本的内容");
  }, { code: "MEDIA_CHANGED" });
  const next = await get(path, { "If-None-Match": etag });
  assert.equal(next.status, 200);
  assert.notEqual(next.headers.etag, etag);
  assert.equal(next.body.toString(), "updated");

  const image = color => sharp({ create: { width: 780, height: 540, channels: 3, background: color } }).png().toBuffer();
  const item = await put(await image("#006C60"), "image/png");
  const preview = item.path + "?thumb=1";
  slices.length = 0;
  const copies = await Promise.all(Array.from({ length: 12 }, () => get(preview)));
  assert.equal(slices.length, 1, "并发缩略图只取回一次原图");
  const pic = copies[0];
  assert.equal(pic.headers["content-type"], "image/webp");
  assert.equal((await sharp(pic.body).metadata()).width, 360);
  for (const copy of copies) assert.deepEqual(copy.body, pic.body);
  const original = await get(item.path, {}, "HEAD");
  assert.notEqual(original.headers.etag, pic.headers.etag);
  assert.equal((await get(preview, { "If-None-Match": pic.headers.etag })).status, 304);
  assert.deepEqual((await get(preview, { Range: "bytes=2-15" })).body, pic.body.subarray(2, 16));
  assert.equal(slices.length, 1);
  await item.replace(await image("#CC4422"));
  const newImage = await get(preview, { "If-None-Match": pic.headers.etag });
  assert.equal(newImage.status, 200);
  assert.notDeepEqual(newImage.body, pic.body);
  assert.equal(slices.length, 2);
  await item.remove();
  assert.equal((await get(preview, { "If-None-Match": "*" })).status, 404);
}

module.exports = { verifyMedia };
