/** 分享价与普通商城的收藏、比较严格分开。作用域由当前会话与分享头决定。 */
const { rpc, fail, text } = require("./shared/gateway");
const { currentUser, requireUser } = require("./shared/identity");
const { resolveThumbnails } = require("./shared/stock-files");
const { publicView, mediaKind, shopCard } = require("./shared/public-unit");
const { sid, covers: sharedCovers } = require("./shared/shop-channel");
const { integer } = require("./shared/stock-input");

function normalStore(ctx, allowed) {
  if (sid(ctx)) fail(403, "请先返回普通商城");
  if (Object.keys(ctx.data).some(key => !allowed.includes(key))) fail(400, "参数无效");
}

function unitId(id) {
  if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))
    fail(400, "设备编号格式无效");
  return id.toLowerCase();
}

async function save(ctx) {
  normalStore(ctx, ["active"]);
  const user = await requireUser(ctx);
  const { active } = ctx.data;
  if (typeof active !== "boolean") fail(400, "请选择收藏或取消收藏");
  return rpc("api_shop_save_unit", { p_id: unitId(ctx.params.id), p_user: user, p_active: active });
}

async function read(action, user, data, page, pageSize) {
  const params = { p_user: user, p_data: data };
  const result = action === "saved" ? await rpc("api_shop_saved_list", params)
    : action === "board" ? await rpc("api_shop_comparison", params)
    : await rpc("api_shop_selection", { ...params, p_action: action });
  const channel = user?.role === "peer" ? "peer" : "customer";
  await resolveThumbnails(result.rows.filter(r => !r.unavailable), user);
  const saved = new Set(result.favoriteIds || []);
  const list = result.rows.map(row => {
    if (row.unavailable) return action === "favorites" || action === "saved"
      ? { id: row.id, name: row.name, savedAt: row.savedAt, unavailable: true, favorite: true }
      : { id: row.id, unavailable: true };
    const unit = publicView(row, channel);
    if (action === "saved") return { ...shopCard(unit), favorite: true, savedAt: row.savedAt,
      savedPrice: Number(row.savedPrice), priceDelta: Number(row.priceDelta) };
    if (action === "board") return { ...unit, priceDifference: Number(row.priceDifference), favorite: saved.has(row.id) };
    if (action === "favorites") return { ...unit, favorite: true, savedAt: row.savedAt, priceDelta: Number(row.priceDelta) };
    return { ...unit, favorite: saved.has(row.id) };
  });
  return { list, total: Number(result.total), page, pageSize, stamp: result.stamp, favoriteCount: result.favoriteCount || 0,
    ...(action === "saved" ? { counts: result.counts } : {}),
    ...(action === "board" ? { referenceId: result.referenceId } : {}) };
}

async function favorites(ctx) {
  const scoped = ctx.data.view === "saved";
  normalStore(ctx, scoped ? ["page", "pageSize", "view", "mode", "sort", "keyword"] : ["page", "pageSize"]);
  const user = await requireUser(ctx);
  const page = integer(ctx.data.page ?? 1, "页码", 1, 1000000);
  const limit = integer(ctx.data.pageSize ?? 20, "每页数量", 1, 100);
  const data = { offset: (page - 1) * limit, limit };
  if (scoped) {
    const { mode = "all", sort = "saved", keyword } = ctx.data;
    if (!["all","available","reduced","unavailable"].includes(mode) || !["saved","price_asc","price_desc","drop"].includes(sort))
      fail(400, "收藏条件无效");
    return read("saved", user, { ...data, mode, sort, keyword: keyword ? text(keyword, "搜索", 100) : undefined }, page, limit);
  }
  return read("favorites", user, data, page, limit);
}

async function compare(ctx) {
  const board = ctx.data.view === "board";
  normalStore(ctx, board ? ["ids", "view", "referenceId"] : ["ids"]);
  const raw = ctx.data.ids;
  if (typeof raw !== "string" || !raw.length || raw.length > 110) fail(400, "请选择 1 至 3 台设备");
  const ids = raw.split(",").map(unitId);
  if (ids.length > 3 || new Set(ids).size !== ids.length) fail(400, "请选择 1 至 3 台不同的设备");
  const referenceId = ctx.data.referenceId ? unitId(ctx.data.referenceId) : undefined;
  if (referenceId && !ids.includes(referenceId)) fail(400, "参照设备不在对比中");
  return read(board ? "board" : "compare", await currentUser(ctx), { ids, referenceId }, 1, ids.length);
}

async function covers(ctx) {
  const raw = ctx.data.ids;
  if (Object.keys(ctx.data).some(k => k !== "ids") || typeof raw !== "string" || !raw || raw.length > 887)
    fail(400, "请选择 1 至 24 台设备");
  const ids = raw.split(",").map(unitId);
  if (ids.length > 24 || new Set(ids).size !== ids.length) fail(400, "请选择 1 至 24 台不同的设备");
  const user = await currentUser(ctx);
  const result = sid(ctx)
    ? await sharedCovers(ctx, user, ids)
    : await rpc("api_shop_covers", { p_user: user, p_ids: ids });
  await resolveThumbnails(result.rows.filter(row => !row.unavailable), user, { fresh: true });
  const list = result.rows.map(row => row.unavailable ? { id: row.id, unavailable: true }
    : { id: row.id, cover: row.thumb_url || row.poster_url || "", mediaKind: mediaKind(row) });
  return { list, total: list.length, page: 1, pageSize: list.length, stamp: result.stamp };
}

module.exports = { save, favorites, compare, covers };
