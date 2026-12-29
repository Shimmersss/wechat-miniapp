const { SENSITIVE_FIELDS } = require("./roles");
// 列表、详情、分享、收藏与对比共用同一份公开字段裁剪。
const FORBIDDEN = new Set([
  ...Object.keys(SENSITIVE_FIELDS),
  "imei1",
  "imei2",
  "serialNo",
  "noSerialReason",
  "receipt",
  "supplier",
  "internalNote",
  "cost",
  "retail",
  "wholesale",
  "agentBase",
]);

/** 公开视图：只按模板对该渠道公开且非内部的字段取值。图片在PG侧按scope/模板可见范围筛选，并由服务端签名 */
function publicView(u, channel) {
  const audience = channel === "peer" ? "peer" : "customer";
  const a = u.attributes || {},
    fields = u.template_snapshot?.fields || [];
  const open = (f) =>
    Array.isArray(f.visibility) && f.visibility.includes(audience) && !f.visibility.includes("internal");
  const value = (key) =>
    fields.some((f) => f.key === key && open(f)) ? a[key] : undefined;
  const warranty = value("shopWarranty");
  return {
    id: u.id,
    modelId: u.model_id,
    name: u.name,
    brand: u.brand,
    category: u.category_id,
    condition: u.condition_type,
    storage: value("storage") || "",
    ram: value("ram"),
    color: value("color") || "",
    grade: value("grade") || "",
    battery: value("battery"),
    version: value("version"),
    images: (u.attached || [])
      .filter(
        (f) => f.field_key === "publicImages" && f.mime.startsWith("image/"),
      )
      .map((f) => f.resolved_url).filter(Boolean),
    videos: (u.attached || [])
      .filter(
        (f) => f.field_key === "publicImages" && f.mime.startsWith("video/"),
      )
      .map((f) => f.resolved_url).filter(Boolean),
    mediaKind: mediaKind(u),
    thumbUrl: u.thumb_url,
    posterUrl: u.poster_url || (u.attached || []).find(f => f.field_key === "publicImages" && f.poster_url)?.poster_url,
    cover:
      u.thumb_url || u.poster_url ||
      (u.attached || []).find(
        (f) => f.field_key === "publicImages" && f.mime.startsWith("image/"),
      )?.resolved_url || "",
    desc: u.desc,
    price: Number(u.price),
    priceType:
      channel === "agent"
        ? "agent"
        : audience === "peer"
          ? "wholesale"
          : "retail",
    imeiMasked: u.imei_masked,
    serialMasked: u.serial_masked || null,
    lotCount: u.lot_count ? Number(u.lot_count) : null,
    // 未填写时属性可能是 null，不能转成 0 天
    warrantyDays:
      warranty === undefined || warranty === null || String(warranty).trim() === "" ||
      !Number.isFinite(Number(warranty))
        ? null
        : Number(warranty),
    publicFields: fields
      .filter((f) => !FORBIDDEN.has(f.key) && open(f))
      .map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        value:
          f.type === "image"
            ? (u.attached || [])
                .filter((file) => file.field_key === f.key && file.resolved_url)
                .map((file) => ({ fileId: file.id, url: file.resolved_url }))
            : a[f.key],
      }))
      .filter((f) => f.value !== undefined && f.value !== ""),
  };
}

function mediaKind(row) {
  const files = (row.attached || []).filter(f => f.field_key === "publicImages" && f.scope === "public");
  if (files.some(f => f.mime.startsWith("image/"))) return "photo";
  if (files.some(f => f.mime.startsWith("video/"))) return "video";
  return "";
}

// 列表只需一个缩略图地址。公开详情的检测资料、描述和串码留到点开单机时再取。
function shopCard(unit) {
  const { id, name, condition, color, grade, storage, ram, battery, price, priceType, lotCount, cover, mediaKind } = unit;
  return { id, name, condition, color, grade, storage, ram, battery, price, priceType, lotCount, cover, mediaKind };
}

// 只在单机详情附带缩略图，列表、分享封面和海报不会预签整册图片。
function album(unit) {
  const { thumbnailUrl } = require("./pg-storage");
  const fields = unit.publicFields.map(field => {
    if (field.type !== "image" || field.key === "publicImages" || !Array.isArray(field.value)) return field;
    return { ...field, value: field.value.map(file => file.url ? { ...file, preview: thumbnailUrl(file.url) } : file) };
  });
  return { ...unit, publicFields: fields,
    ...(unit.images.length > 1 ? { imagePreviews: unit.images.map(thumbnailUrl) } : {}) };
}

module.exports = { publicView, shopCard, mediaKind, album };
