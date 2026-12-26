/** 最多50台分享设备已由PG整体验证快照/资格；只在这组公开结果内筛选和分页。 */
const { rpc, fail, hash } = require("./gateway");
const { resolveFiles, resolveThumbnails } = require("./stock-files");
const { shareStamp } = require("./share-stamp");
const { expandBrandKey } = require("./shop-brands");
const { publicView } = require("./public-unit");
const { integer, money, text } = require("./stock-input");
const sid = (ctx) => ctx.headers["X-Channel"] || ctx.headers["x-channel"];
async function share(ctx, user, mode = "detail") {
  const r = await rpc("api_agents", {
    p_action: "share.get",
    p_id: sid(ctx),
    p_data: {},
    p_user: user,
    p_request_id: ctx.requestId,
    p_config: {},
  });
  const stamp = shareStamp(r);
  if (mode === "list") await resolveThumbnails(r.units, user);
  else if (mode === "detail") await resolveFiles(r, user);
  return {
    stamp,
    channel: r.link.channel,
    brands: [
      ...new Map(
        r.units.map((u) => [
          u.brand,
          { value: u.brand, label: u.brand_label || u.brand },
        ]),
      ).values(),
    ],
    units: r.units.map((v) => publicView(v, r.link.channel)),
  };
}
async function list(ctx, user) {
  const { units, stamp, brands } = await share(ctx, user, "list"),
    q = ctx.data,
    page = integer(q.page || 1, "页码", 1, 1000000),
    pageSize = integer(q.pageSize || 20, "每页数量", 1, 100);
  let rows = units;
  const min =
      q.priceMin !== undefined && q.priceMin !== ""
        ? Number(money(q.priceMin))
        : null,
    max =
      q.priceMax !== undefined && q.priceMax !== ""
        ? Number(money(q.priceMax))
        : null;
  if (min !== null && max !== null && min > max)
    fail(400, "最低价不能高于最高价");
  if (q.sort && !["price_asc", "price_desc"].includes(q.sort))
    fail(400, "排序方式无效");
  if (q.condition && !["used", "new"].includes(q.condition))
    fail(400, "设备类型无效");
  const battery =
    q.batteryMin !== undefined && q.batteryMin !== ""
      ? integer(q.batteryMin, "电池健康", 0, 100)
      : null;
  for (const k of ["brand", "category", "modelId"])
    if (q[k] && q[k] !== "all") rows = rows.filter((r) => r[k] === q[k]);
  const labels = new Map(brands.map(b => [b.value, b.label]));
  if (q.brandKey) {
    const entry = expandBrandKey(text(q.brandKey, "品牌入口", 30));
    if (!entry) fail(400, "品牌入口不存在");
    rows = rows.filter(r => {
      if (r.category !== entry.category) return false;
      const names = [r.brand, labels.get(r.brand)].map(v => String(v || "").toLowerCase());
      return (!entry.brandNames || names.some(n => entry.brandNames.includes(n)))
        && !names.some(n => entry.excludeBrandNames?.includes(n));
    });
  }
  if (q.condition) rows = rows.filter((r) => r.condition === q.condition);
  if (q.grade) rows = rows.filter((r) => r.grade === q.grade);
  if (q.keyword) {
    const terms = text(q.keyword, "搜索", 100).toLowerCase().split(/\s+/);
    rows = rows.filter(r => {
      const values = [r.name, r.brand, labels.get(r.brand), r.storage, r.ram, r.color].filter(Boolean);
      return terms.every(term => values.some(value => String(value).toLowerCase().includes(term)));
    });
  }
  rows = rows.filter(
    (r) =>
      (min === null || r.price >= min) &&
      (max === null || r.price <= max) &&
      (battery === null ||
        (r.battery !== undefined && r.battery !== null && String(r.battery).trim() !== "" &&
          Number(String(r.battery).replace("%", "")) >= battery)),
  );
  if (q.sort)
    rows.sort((a, b) =>
      q.sort === "price_asc" ? a.price - b.price : b.price - a.price,
    );
  return {
    stamp,
    list: [true, "true"].includes(q.countOnly) ? [] : rows.slice((page - 1) * pageSize, page * pageSize),
    total: rows.length,
    page,
    pageSize,
  };
}
async function catalogScope(ctx, user) {
  if (!sid(ctx)) return null;
  const { units, stamp } = await share(ctx, user, "home");
  return { ids: units.map(unit => unit.id), stamp };
}
async function availability(ctx, user) {
  if (!sid(ctx)) return { stamp: user
    ? await rpc("api_shop_my_stamp", { p_user: user })
    : await rpc("api_shop_stamp", { p_peer: false }) };
  const { units, stamp } = await share(ctx, user, "home");
  return { stamp, items: units.map(({ id, price }) => ({ id, price })) };
}
async function home(ctx, user) {
  const { units, brands } = await share(ctx, user, "home");
  return {
    todayStock: units.length,
    brands: [{ value: "all", label: "全部" }, ...brands],
    banners: [],
  };
}
// 与 api_customer_submission 中的提交快照核对，不使用全店版本，避免其他设备改价打断填写。
function contactVersion(unit, shareId = "") {
  return hash(["request.v1", unit.id, unit.priceType, unit.price, shareId || ""].join("|"));
}
async function detail(ctx, user) {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      ctx.params.id,
    )
  )
    fail(400, "记录标识无效");
  if (sid(ctx)) {
    const { units, stamp } = await share(ctx, user),
      r = units.find((r) => r.id === ctx.params.id);
    if (!r) fail(404, "商品不在本分享内");
    return { ...r, stamp, contactVersion: contactVersion(r, sid(ctx)) };
  }
  const r = await rpc("api_shop_live_unit", { p_id: ctx.params.id, p_user: user });
  await resolveFiles(r, user);
  const unit = publicView(r, user?.role === "peer" ? "peer" : "customer");
  return { ...unit, stamp: r.stamp, contactVersion: contactVersion(unit),
    favorite: !!r.favoriteIds?.includes(r.id), favoriteCount: r.favoriteCount || 0 };
}
module.exports = { sid, list, home, detail, availability, catalogScope };
