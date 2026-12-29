const crypto = require("node:crypto");
const { rpc, fail } = require("./shared/gateway");
const { share } = require("./shared/agent-view");
const { publicView, album } = require("./shared/public-unit");
const { shareStamp } = require("./shared/share-stamp");
const { withBrand } = require("./shared/brand");
const { resolveFiles, resolveThumbnails } = require("./shared/stock-files");
const poster = require("./poster-code");

function card(unit) {
  const { id, name, brand, condition, color, grade, storage, ram, battery, cover, mediaKind, price, priceType, imeiMasked, serialMasked, desc } = unit;
  return { id, name, brand, condition, color, grade, storage, ram, battery, cover, mediaKind, price, priceType, imeiMasked, serialMasked, desc };
}

function copywriting(value) {
  const single = value.units.length === 1;
  const channel = { agent: "分享价", peer: "同行价", customer: "零售价" }[value.channel];
  const devices = value.units.map((u, i) => {
    const specs = [u.name, u.ram && "运行内存 " + u.ram, u.storage, u.color, u.condition === "new" ? "全新" : u.grade]
      .filter(Boolean).join(" ");
    const desc = String(u.desc || "").trim();
    return [(single ? "" : (i + 1) + ". ") + specs, channel + " ¥" + u.price, desc].filter(Boolean).join("\n");
  });
  const hint = value.channel === "peer" ? "仅供授权同行查看，以打开小程序时为准" : "价格和在售状态以打开小程序时为准";
  return { shareId: value.shareId, text: devices.join("\n\n") + "\n\n" + withBrand(hint) };
}

async function handleShare(action, ctx, user, params, data) {
  const p_user = user || null;
  const p_request_id = ctx.requestId;
  if (action === "share.revoke") {
    return rpc("api_share_revoke", { p_user, p_id: params.id, p_reason: data.reason, p_request_id });
  }
  if (action === "share.links.list") {
    const result = await rpc("api_share_history", { p_user, p_query: data });
    return { ...result, page: data.page, pageSize: data.pageSize };
  }
  if (action === "share.candidates.list") {
    const { rows, total } = await rpc("api_share_candidates", { p_user, p_query: data });
    await resolveThumbnails(rows, user);
    return {
      list: rows.map(row => ({ ...card(publicView(row, data.channel)), priceVersion: row.version })),
      total, page: data.page, pageSize: data.pageSize,
    };
  }

  let record;
  if (action === "share.create") {
    const shareHours = Number(process.env.SHARE_HOURS || 72);
    if (!Number.isFinite(shareHours) || shareHours < 1 || shareHours > 720) fail(503, "分享有效期配置无效");
    record = await rpc("api_share_create", {
      p_user, p_data: data, p_request_id, p_config: { shareHours, shareId: crypto.randomBytes(12).toString("base64url") }
    });
  } else {
    record = await rpc("api_agents", { p_action: action, p_id: params.id, p_data: {}, p_user, p_request_id, p_config: {} });
  }
  if (action === "share.copy") return copywriting(share(record));

  const stamp = shareStamp(record);
  const cardsOnly = action === "share.create" || action === "share.get" && String(data.thumbnails) === "true";
  let focus;
  if (action === "share.get" && data.unitId) {
    focus = record.units.find(item => item.id === data.unitId);
    if (!focus) fail(404, "商品不在本分享内");
    await resolveFiles(focus, user);
    if (record.units[0] !== focus) await resolveThumbnails([record.units[0]], user);
  } else if (cardsOnly) await resolveThumbnails(record.units, user);
  else if (action === "share.poster") {
    // 合集只画前三台。避免把整组原图、视频和检测附件签名下发给海报页面。
    const covers = record.units.slice(0, 3);
    for (const unit of covers) {
      const files = unit.attached.filter(f => f.field_key === "publicImages" && f.scope === "public");
      unit.attached = [files.find(f => f.mime.startsWith("image/")) || files.find(f => f.mime === "video/mp4")].filter(Boolean);
    }
    await resolveFiles(covers, user);
  } else await resolveFiles(record, user);
  const owned = !!user && user.id === record.link.owner_id && !!user.staffNo === (record.link.owner_kind === "staff");
  const result = { ...share(record), stamp, owned, posterAvailable: poster.configured() };
  result.unitCount = record.units.length;
  if (focus) result.units = result.units.filter(item => item.id === focus.id);
  if (cardsOnly || action === "share.poster") result.units = result.units.map(card);
  else if (action === "share.get" && result.units.length === 1) result.units = result.units.map(album);
  if (action === "share.poster") {
    if (data.format === "photo") return { ...result, qrcode: null, qrcodeStatus: "omitted" };
    return poster.withCode(result, result.units.length === 1 ? "packages/shop/product/index" : "packages/shop/collection/index");
  }
  return result;
}
module.exports = { handleShare };
