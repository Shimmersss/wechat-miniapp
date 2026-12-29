const { hash } = require("./gateway");
const { publicView } = require("./public-unit");

// 详情、缩略图和轮询在签名前读取同一份公开内容。短期签名变化不应让用户正在看的图片跳回首张。
function shareStamp({ units, link }) {
  return hash(JSON.stringify(units.map(row => {
    const item = publicView(row, link.channel);
    const mediaKeys = new Set(["publicImages", ...item.publicFields.filter(f => f.type === "image").map(f => f.key)]);
    const files = (row.attached || []).filter(f => f.scope === "public" && mediaKeys.has(f.field_key));
    return [
      item.id, item.price, item.priceType, item.modelId, item.name, item.brand, row.brand_label, item.category,
      item.condition, item.grade, item.storage, item.ram, item.color, item.battery, item.desc,
      item.imeiMasked, item.serialMasked, item.publicFields.filter(f => f.type !== "image"),
      files.map(f => [f.field_key, f.id])
    ];
  })));
}

module.exports = { shareStamp };
