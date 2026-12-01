/** 服务端品牌文字：取环境变量 BRAND_NAME，未配置时不带品牌。品牌不写进版本库。 */
function brandName() {
  const name = String(process.env.BRAND_NAME || "").trim();
  return name.length <= 20 ? name : "";
}

/** 有品牌时为「品牌 · 文字」，否则只返回文字。 */
function withBrand(text) {
  const name = brandName();
  return name ? name + " · " + text : text;
}

module.exports = { brandName, withBrand };
