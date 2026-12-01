const { fail, hash } = require("./gateway");
const storage = require("./pg-storage");
const { render } = require("./report-csv");
const { brandName } = require("./brand");
const metadata = (r) => ({
  id: r.id,
  filename: [brandName(), "销售退款", r.id].filter(Boolean).join("_") + ".csv",
  expiresAt: r.expiresAt,
  rows: Number(r.rows),
});
async function content(r, u) {
  const csv = render(r.payload, u),
    key = "reports/" + r.id + "/" + hash(csv) + ".csv",
    bucket = "xiamu-reports";
  if (!(await storage.info(bucket, key))) {
    const sent = await storage.put(bucket, key, Buffer.from(csv, "utf8"), "text/csv;charset=utf-8", {
      upsert: true,
      timeout: Number(process.env.STORAGE_TIMEOUT_MS) || 12000,
    });
    if (!sent.ok) fail(503, "报表写入云存储失败，请重试");
  }
  const remaining = Math.floor((Date.parse(r.expiresAt) - Date.now()) / 1000);
  if (remaining <= 0) fail(410, "下载已过期，请重新导出");
  const signed = await storage.json(
      "object/sign/" + storage.objectPath(bucket, key),
      { body: { expiresIn: Math.min(300, remaining) } },
    ),
    url =
      signed.fullSignedURL ||
      (signed.signedURL
        ? new URL(signed.signedURL, storage.origin()).href
        : null);
  if (!url) fail(503, "报表下载链接获取失败");
  return { ...metadata(r), url };
}
module.exports = { metadata, content };
