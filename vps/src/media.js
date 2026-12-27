const { createHash, randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const sharp = require("sharp");

const CHUNK_BYTES = 512 * 1024;
const MAX_CACHE_BYTES = 12 * 1024 * 1024;
const CACHE_MS = 5 * 60 * 1000;
const MAX_THUMBNAILS = 256;
const MAX_JOBS = 2;
const MAX_PENDING = 48;

// 支持单段、开放末端和后缀范围。多段请求一律返回 416，不把错误区间扩大成完整视频。
function byteRange(value, size) {
  if (value == null) return { start: 0, end: size - 1, length: size, status: 200 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(value).trim());
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const [first, last] = [match[1], match[2]].map(s => s ? Number(s) : null);
  if ([first, last].some(n => n !== null && !Number.isSafeInteger(n))) return null;
  const start = first === null ? Math.max(0, size - last) : first;
  const end = first !== null && last !== null ? Math.min(last, size - 1) : size - 1;
  return start > end ? null : { start, end, length: end - start + 1, status: 206 };
}

function notModified(header, etag) {
  return typeof header === "string" && header.split(",").some(item => {
    const tag = item.trim();
    return tag === "*" || tag.replace(/^W\//, "") === etag;
  });
}

function createThumbnails() {
  const cache = new Map(), pending = new Map(), waiting = [];
  let bytes = 0, running = 0;
  function remove(key) {
    const hit = cache.get(key);
    if (hit) bytes -= hit.value.length;
    cache.delete(key);
  }
  function remember(key, value) {
    if (!value || value.length > MAX_CACHE_BYTES) return;
    for (const [id, item] of cache) if (item.until <= Date.now()) remove(id);
    while (cache.size >= MAX_THUMBNAILS || bytes + value.length > MAX_CACHE_BYTES)
      remove(cache.keys().next().value);
    bytes += value.length;
    cache.set(key, { until: Date.now() + CACHE_MS, value });
  }
  async function generate(key, load) {
    if (running >= MAX_JOBS) await new Promise(resolve => waiting.push(resolve));
    else running++;
    try {
      // 原图只在取得并发名额后取回，不让等待生成缩略图的请求持有图片或数据库连接。
      const original = await load();
      let value;
      try {
        value = await sharp(original, { limitInputPixels: 24_000_000, failOn: "error" })
          .rotate().resize(360, 360, { fit: "inside", withoutEnlargement: true }).webp({ quality: 60 }).toBuffer();
      } catch {
        // 无法缩放时沿用原件，仍由普通下载路径核对版本和范围。
        return null;
      }
      remember(key, value);
      return value;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  }
  return (key, load) => {
    const cached = cache.get(key);
    if (cached && cached.until > Date.now()) {
      cache.delete(key);
      cache.set(key, cached);
      return cached.value;
    }
    if (cached) remove(key);
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= MAX_PENDING)
      throw Object.assign(new Error("缩略图服务繁忙"), { statusCode: 503, code: "THUMBNAIL_BUSY" });
    const job = generate(key, load).finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  };
}

function createMedia(pool) {
  const thumbnail = createThumbnails();
  const session = randomUUID();
  const pendingSlices = new Map();

  async function info(bucket, key) {
    const { rows } = await pool.query(
      "SELECT byte_size, content_type, xmin::text AS revision, ctid::text AS location FROM storage.objects WHERE bucket_id=$1 AND name=$2",
      [bucket, key]
    );
    return rows[0];
  }

  async function slice(bucket, key, meta, start, length) {
    const { rows } = await pool.query(
      `SELECT substr(content,$3,$4) AS part FROM storage.objects
        WHERE bucket_id=$1 AND name=$2 AND xmin=$5::xid AND ctid=$6::tid`,
      [bucket, key, start + 1, length, meta.revision, meta.location]
    );
    if (!rows[0] || rows[0].part.length !== length)
      throw Object.assign(new Error("文件已更新，请重新获取"), { statusCode: 409, code: "MEDIA_CHANGED" });
    return rows[0].part;
  }

  // 只合并仍在查询的同一版本、同一起点、同一长度的视频分块。每个请求已经单独验签并查询元数据。
  // 一旦读完（或失败）就移除，不让慢客户端占用数据库连接，也不在请求间缓存原件。
  function readChunk(bucket, key, meta, version, start, length) {
    if (meta.content_type !== "video/mp4") return slice(bucket, key, meta, start, length);
    const id = version + ":" + start + ":" + length;
    const active = pendingSlices.get(id);
    if (active) return active;
    if (pendingSlices.size >= MAX_PENDING) return slice(bucket, key, meta, start, length);
    const task = slice(bucket, key, meta, start, length).finally(() => pendingSlices.delete(id));
    pendingSlices.set(id, task);
    return task;
  }

  function pieces(bucket, key, meta, version, range, cancelled) {
    // 逐块查询，等待慢客户端时不占用 PG 连接。写入、删除、表重排都不能拼接出混合版本。
    async function* parts() {
      for (let at = range.start; at <= range.end; at += CHUNK_BYTES) {
        if (cancelled?.()) return;
        const bytes = await readChunk(bucket, key, meta, version, at, Math.min(CHUNK_BYTES, range.end - at + 1));
        if (cancelled?.()) return;
        yield bytes;
      }
    }
    return Readable.from(parts(), { objectMode: false, highWaterMark: 64 * 1024 });
  }

  async function download({ bucket, key }, options = {}) {
    const meta = await info(bucket, key);
    if (!meta) return { status: 404, headers: {}, body: { code: "not_found" } };
    // 此标识只用于本服务实例中的同一对象版本。每次先查库，绝不凭 ETag、路径或缓存授权。
    const version = createHash("sha256").update(JSON.stringify([session, bucket, key, meta])).digest("base64url");
    const preview = options.thumbnail && meta.content_type.startsWith("image/")
      ? await thumbnail(version, () => slice(bucket, key, meta, 0, meta.byte_size)) : null;
    const size = preview ? preview.length : meta.byte_size;
    const etag = '"' + version + (preview ? "-webp" : "") + '"';
    const common = { "Accept-Ranges": "bytes", ETag: etag };
    if (notModified(options.ifNoneMatch, etag)) return { status: 304, headers: common };
    const requested = options.ifRange == null || options.ifRange === etag ? options.range : null;
    const range = byteRange(requested, size);
    if (!range) return { status: 416, headers: { ...common, "Content-Range": "bytes */" + size, "Content-Length": "0" } };
    const headers = {
      ...common,
      "Content-Length": String(range.length),
      "Content-Type": preview ? "image/webp" : meta.content_type,
      ...(range.status === 206 ? { "Content-Range": `bytes ${range.start}-${range.end}/${size}` } : {})
    };
    if (options.head) return { status: range.status, headers };
    const body = preview ? preview.subarray(range.start, range.end + 1)
      : pieces(bucket, key, meta, version, range, options.cancelled);
    return { status: range.status, headers, body };
  }

  // 共享文件校验与备份模块延用 Fetch Response 接口，不将内部存储路径交给 HTTP 客户端。
  async function read(bucket, key, range) {
    const result = await download({ bucket, key }, { range });
    const opts = { status: result.status, headers: result.headers };
    if (result.status === 404) return Response.json(result.body, opts);
    return new Response(result.body ? Readable.toWeb(result.body) : null, opts);
  }
  return { info, read, download };
}

module.exports = { byteRange, notModified, createMedia, CHUNK_BYTES };
