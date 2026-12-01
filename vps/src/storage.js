const { createHmac, timingSafeEqual } = require("node:crypto");
const sharp = require("sharp");

const MAX_BYTES = 32 * 1024 * 1024;
const uploadBucket = "xiamu-staging";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const validBucket = /^[a-z0-9_-]{1,80}$/;
const validKey = /^[a-z0-9_-][a-z0-9_./-]{0,399}$/i;
const json = (data, status = 200) => Response.json(data, { status });

function createStorage(pool, origin, secret) {
  function sign(method, bucket, key, expires) {
    const payload = Buffer.from(JSON.stringify({ method, bucket, key, exp: Date.now() + expires * 1000 })).toString("base64url");
    return `${origin}/media/${payload}.${mac(payload)}`;
  }

  function mac(payload) {
    return createHmac("sha256", secret).update(payload).digest("base64url");
  }

  function validObject(bucket, key) {
    return typeof bucket === "string" && validBucket.test(bucket) &&
      typeof key === "string" && validKey.test(key) &&
      key.split("/").every((part) => part && part !== "." && part !== "..");
  }

  function authorize(token, method) {
    if (typeof token !== "string" || !/^[a-z0-9_-]{1,900}\.[a-z0-9_-]{43}$/i.test(token)) return null;
    const [payload, signature] = token.split(".");
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(mac(payload)))) return null;
    const claim = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (claim.exp <= Date.now() || claim.method !== method || !validObject(claim.bucket, claim.key)) return null;
    if (method === "PUT" && (claim.bucket !== uploadBucket || !uuid.test(claim.key))) return null;
    return claim;
  }

  async function info(bucket, key) {
    const { rows } = await pool.query(
      "SELECT byte_size, content_type FROM storage.objects WHERE bucket_id = $1 AND name = $2",
      [bucket, key],
    );
    return rows[0];
  }

  async function read(bucket, key, range) {
    const meta = await info(bucket, key);
    if (!meta) return json({ code: "not_found" }, 404);
    const size = meta.byte_size;
    let start = 0, end = size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2]))
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
      if (!Number.isSafeInteger(start) || start >= size || end < start)
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    const { rows } = await pool.query(
      "SELECT substr(content, $3, $4) AS content FROM storage.objects WHERE bucket_id = $1 AND name = $2",
      [bucket, key, start + 1, end - start + 1],
    );
    if (!rows[0]) return json({ code: "not_found" }, 404);
    return new Response(rows[0].content, {
      status: range ? 206 : 200,
      headers: {
        "Content-Type": meta.content_type,
        "Content-Length": String(rows[0].content.length),
        "Accept-Ranges": "bytes",
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
      },
    });
  }

  async function put(bucket, key, bytes, mime, upsert = false) {
    if (!validObject(bucket, key) || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES)
      return json({ code: "invalid_object" }, 400);
    const { rowCount } = await pool.query(`
      INSERT INTO storage.objects(bucket_id, name, content_type, content) VALUES ($1, $2, $3, $4)
      ON CONFLICT(bucket_id, name) ${upsert ? "DO UPDATE SET content_type = excluded.content_type, content = excluded.content" : "DO NOTHING"}
    `, [bucket, key, mime, bytes]);
    return json({}, rowCount ? 201 : 409);
  }

  async function putStaged(key, bytes) {
    if (!Buffer.isBuffer(bytes) || !bytes.length) return json({ code: "invalid_object" }, 400);
    const { rowCount } = await pool.query(`
      WITH pending AS (
        SELECT id FROM file_uploads
        WHERE id = $1 AND status = 'pending' AND expires_at > now()
          AND expected_size = octet_length($2::bytea)
        FOR UPDATE
      )
      INSERT INTO storage.objects(bucket_id, name, content_type, content)
      SELECT 'xiamu-staging', id::text, 'application/octet-stream', $2 FROM pending
      ON CONFLICT(bucket_id, name) DO NOTHING
    `, [key, bytes]);
    return json({}, rowCount ? 201 : 409);
  }

  async function copy(body) {
    const { bucketId, sourceKey, destinationBucket, destinationKey, metadata } = JSON.parse(body);
    if (!validObject(bucketId, sourceKey) || !validObject(destinationBucket, destinationKey))
      return json({ code: "invalid_object" }, 400);
    const { rowCount } = await pool.query(`
      INSERT INTO storage.objects(bucket_id, name, content_type, content)
      SELECT $3, $4, coalesce($5, content_type), content FROM storage.objects
      WHERE bucket_id = $1 AND name = $2
      ON CONFLICT(bucket_id, name) DO NOTHING
    `, [bucketId, sourceKey, destinationBucket, destinationKey, metadata?.contentType]);
    if (rowCount) return json({}, 201);
    if (await info(destinationBucket, destinationKey)) return json({ code: "already exists" }, 409);
    return json({ code: "not_found" }, 404);
  }

  async function request(path, { method, body, headers }) {
    if (method === "POST" && path === "object/copy") return copy(body);
    const batch = /^object\/sign\/([^/]+)$/.exec(path);
    if (method === "POST" && batch) {
      const bucket = decodeURIComponent(batch[1]);
      const { expiresIn, paths } = JSON.parse(body);
      if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 300 ||
        !Array.isArray(paths) || paths.length > 500 || !paths.every((key) => validObject(bucket, key)))
        return json({ code: "invalid_batch" }, 400);
      const result = await pool.query(
        "SELECT name FROM storage.objects WHERE bucket_id = $1 AND name = ANY($2::text[])",
        [bucket, paths],
      );
      const existing = new Set(result.rows.map(({ name }) => name));
      return json(paths.map((key) => existing.has(key) ?
        { path: key, fullSignedURL: sign("GET", bucket, key, expiresIn) } :
        { path: key, error: "not_found" }));
    }
    const match = /^object\/(?:(info|sign|upload\/sign)\/)?([^/]+)\/(.+)$/.exec(path);
    if (!match) return json({ code: "not_found" }, 404);
    const [, action] = match;
    const bucket = decodeURIComponent(match[2]);
    const key = match[3].split("/").map(decodeURIComponent).join("/");
    if (!validObject(bucket, key)) return json({ code: "invalid_object" }, 400);

    if (method === "POST" && action === "sign") {
      const { expiresIn } = JSON.parse(body);
      if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 300)
        return json({ code: "invalid_expiry" }, 400);
      return json({ fullSignedURL: sign("GET", bucket, key, expiresIn) });
    }
    if (method === "POST" && action === "upload/sign" && bucket === uploadBucket && uuid.test(key))
      return json({ fullURL: sign("PUT", bucket, key, 600) });
    if (method === "GET" && action === "info") {
      const meta = await info(bucket, key);
      return meta ? json({ size: meta.byte_size, contentType: meta.content_type }) : json({ code: "not_found" }, 404);
    }
    if (method === "GET" && !action) return read(bucket, key, headers.Range);
    if (method === "DELETE" && !action) {
      const result = await pool.query("DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2", [bucket, key]);
      return json({}, result.rowCount ? 200 : 404);
    }
    return json({ code: "not_found" }, 404);
  }

  async function download(claim, { range, thumbnail }) {
    const response = await read(claim.bucket, claim.key, thumbnail ? undefined : range);
    if (!thumbnail || !response.ok || !response.headers.get("Content-Type")?.startsWith("image/")) return response;
    const input = Buffer.from(await response.arrayBuffer());
    try {
      const resized = await sharp(input, { limitInputPixels: 24_000_000, failOn: "error" })
        .rotate().resize(360, 360, { fit: "inside", withoutEnlargement: true }).webp({ quality: 60 }).toBuffer();
      return new Response(resized, {
        headers: { "Content-Type": "image/webp", "Content-Length": String(resized.length) },
      });
    } catch {
      return new Response(input, { headers: response.headers });
    }
  }

  return {
    origin, request, put, putStaged, authorize, download,
    thumbnailUrl: (url) => url + "?thumb=1",
  };
}

module.exports = { MAX_BYTES, createStorage };
