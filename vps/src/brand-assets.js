const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { createHash } = require("node:crypto");
const { assets, assetNames } = require("./release");
const { notModified } = require("./media");

// 仅处理发布清单中的公开插画，键空间最多为插画数的两倍。用户上传的照片不经过这里。
function brandAssets() {
  const files = new Map();
  function read(file, webp) {
    const key = webp ? file + ":webp" : file;
    if (files.has(key)) return files.get(key);
    const load = (async () => {
      const bytes = webp
        ? await sharp((await read(file, false)).bytes).webp({ quality: 94, smartSubsample: true, effort: 3 }).toBuffer()
        : await fs.readFile(path.join(assets, file));
      const etag = '"' + createHash("sha256").update(bytes).digest("base64url") + '"';
      return { bytes, etag, type: webp ? "image/webp" : "image/png" };
    })().catch(error => {
      files.delete(key);
      throw error;
    });
    files.set(key, load);
    return load;
  }
  return async function serve(request, reply) {
    const file = request.params.file;
    if (!assetNames.has(file)) return reply.code(404).send({ code: 404, data: null, message: "图片不存在" });
    const original = () => read(file, false);
    const image = request.query.format === "webp" ? await read(file, true).catch(original) : await original();
    reply.header("Cache-Control", "public, max-age=86400").header("ETag", image.etag);
    if (notModified(request.headers["if-none-match"], image.etag)) return reply.code(304).send();
    return reply.type(image.type).send(image.bytes);
  };
}

module.exports = { brandAssets };
