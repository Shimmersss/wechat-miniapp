/** 分享价与普通商城的收藏、比较严格分开。作用域由当前会话与分享头决定。 */
const { rpc, fail } = require("./shared/gateway");
const { currentUser, requireUser } = require("./shared/identity");
const { resolveThumbnails } = require("./shared/stock-files");
const { publicView, mediaKind } = require("./shared/public-unit");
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
  const result = await rpc("api_shop_selection", { p_action: action, p_user: user, p_data: data });
  const channel = user?.role === "peer" ? "peer" : "customer";
  await resolveThumbnails(result.rows.filter(r => !r.unavailable), user);
  const saved = new Set(result.favoriteIds || []);
  const list = result.rows.map(row => {
    if (row.unavailable) return action === "favorites"
      ? { id: row.id, name: row.name, savedAt: row.savedAt, unavailable: true, favorite: true }
      : { id: row.id, unavailable: true };
    const unit = publicView(row, channel);
    if (action === "favorites") return { ...unit, favorite: true, savedAt: row.savedAt, priceDelta: Number(row.priceDelta) };
    return { ...unit, favorite: saved.has(row.id) };
  });
  return { list, total: Number(result.total), page, pageSize, stamp: result.stamp, favoriteCount: result.favoriteCount || 0 };
}

async function favorites(ctx) {
  normalStore(ctx, ["page", "pageSize"]);
  const user = await requireUser(ctx);
  const page = integer(ctx.data.page ?? 1, "页码", 1, 1000000);
  const limit = integer(ctx.data.pageSize ?? 20, "每页数量", 1, 100);
  return read("favorites", user, { offset: (page - 1) * limit, limit }, page, limit);
}

async function compare(ctx) {
  normalStore(ctx, ["ids"]);
  const raw = ctx.data.ids;
  if (typeof raw !== "string" || !raw.length || raw.length > 110) fail(400, "请选择 1 至 3 台设备");
  const ids = raw.split(",").map(unitId);
  if (ids.length > 3 || new Set(ids).size !== ids.length) fail(400, "请选择 1 至 3 台不同的设备");
  return read("compare", await currentUser(ctx), { ids }, 1, ids.length);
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
