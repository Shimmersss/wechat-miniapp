/** 最多50台分享设备已由PG整体验证快照/资格；只在这组公开结果内筛选和分页。 */
const { rpc, fail, hash } = require("./gateway");
const { resolveFiles, resolveThumbnails } = require("./stock-files");
const { shareStamp } = require("./share-stamp");
const { publicView, album, shopCard } = require("./public-unit");
const sid = (ctx) => ctx.headers["X-Channel"] || ctx.headers["x-channel"];
function verified(ctx, user) {
  return rpc("api_agents", {
    p_action: "share.get",
    p_id: sid(ctx),
    p_data: {},
    p_user: user,
    p_request_id: ctx.requestId,
    p_config: {},
  });
}

async function covers(ctx, user, ids) {
  const record = await verified(ctx, user);
  const byId = new Map(record.units.map(unit => [unit.id, unit]));
  if (!ids.every(id => byId.has(id))) fail(404, "商品不在本分享内");
  return { rows: ids.map(id => byId.get(id)), stamp: shareStamp(record) };
}

async function share(ctx, user, mode = "detail", target) {
  const r = await verified(ctx, user);
  const stamp = shareStamp(r);
  const rows = target ? r.units.filter(row => row.id === target) : r.units;
  if (mode === "list") await resolveThumbnails(rows, user);
  else if (mode === "detail") await resolveFiles(rows, user);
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

// 先缩小到本次搜索的型号和关键词，选项统计与正式列表都只能看到这些公开卡片。
function scope({ units, brands }, q) {
  const labels = new Map(brands.map(b => [b.value, b.label]));
  const terms = q.keyword?.toLowerCase().split(/\s+/);
  return units.filter(row => {
    if (q.brand && q.brand !== "all" && q.brand !== row.brand) return false;
    if (q.category && q.category !== row.category) return false;
    if (q.modelId && q.modelId !== row.modelId) return false;
    const names = [row.brand, labels.get(row.brand)].map(value => String(value || "").toLowerCase());
    if (q.brandNames && !names.some(name => q.brandNames.includes(name))) return false;
    if (q.excludeBrandNames && names.some(name => q.excludeBrandNames.includes(name))) return false;
    if (!terms) return true;
    const values = [row.name, ...names, row.storage, row.ram, row.color].filter(Boolean);
    return terms.every(term => values.some(value => String(value).toLowerCase().includes(term)));
  });
}

function facts(row) {
  const string = key => String(row[key] ?? "").trim() || null;
  const battery = string("battery") || "";
  return {
    condition_type: row.condition, price: row.price, storage: string("storage"),
    grade: string("grade"), color: string("color"),
    battery: /^\d{1,3}(\.\d+)?%?$/.test(battery) ? Number(battery.replace("%", "")) : null,
  };
}

async function facetCards(ctx, user, query) {
  return scope(await share(ctx, user, "home"), query).map(facts);
}

async function list(ctx, user, q, { page, pageSize }, countOnly) {
  const source = await share(ctx, user, countOnly ? "home" : "list");
  const rows = scope(source, q).filter(row => {
    const card = facts(row);
    return (!q.condition || row.condition === q.condition)
      && (!q.grade || card.grade === q.grade)
      && (!q.storage || card.storage === q.storage)
      && (!q.color || card.color === q.color)
      && (q.priceMin === undefined || row.price >= Number(q.priceMin))
      && (q.priceMax === undefined || row.price <= Number(q.priceMax))
      && (q.batteryMin === undefined || (card.battery !== null && card.battery >= Number(q.batteryMin)));
  });
  if (q.sort)
    rows.sort((a, b) => q.sort === "price_asc" ? a.price - b.price : b.price - a.price);
  return {
    stamp: source.stamp,
    list: countOnly ? [] : rows.slice((page - 1) * pageSize, page * pageSize),
    total: rows.length,
    page,
    pageSize,
  };
}

async function catalogScope(ctx, user) {
  if (!sid(ctx)) return null;
  const { units, stamp } = await share(ctx, user, "home");
  const cards = units.map(row => ({ model_id: row.modelId, condition_type: row.condition, price: row.price }));
  return { cards, stamp };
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
  const contact = ctx.data.view === "contact";
  if (sid(ctx)) {
    const { units, stamp } = await share(ctx, user, contact ? "list" : "detail", ctx.params.id),
      r = units.find((r) => r.id === ctx.params.id);
    if (!r) fail(404, "商品不在本分享内");
    return { ...(contact ? shopCard(r) : album(r)), stamp, contactVersion: contactVersion(r, sid(ctx)) };
  }
  const r = await rpc("api_shop_live_unit", { p_id: ctx.params.id, p_user: user });
  if (contact) await resolveThumbnails([r], user);
  else await resolveFiles(r, user);
  const unit = publicView(r, user?.role === "peer" ? "peer" : "customer");
  if (contact) return { ...shopCard(unit), stamp: r.stamp, contactVersion: contactVersion(unit) };
  return { ...album(unit), stamp: r.stamp, contactVersion: contactVersion(unit),
    favorite: !!r.favoriteIds?.includes(r.id), favoriteCount: r.favoriteCount || 0 };
}
module.exports = { sid, list, home, detail, availability, catalogScope, facetCards, covers };
