/**
 * 顾客端（对应 server/src/shop-share.js）。覆盖首页、在售列表、详情及分类目录；咨询/预约按请求前缀交由 customer。
 */
const { createHandler, rpc, fail, text } = require("./shared/gateway");
const { resolveThumbnails } = require("./shared/stock-files");
const { currentUser } = require("./shared/identity");
const sharedChannel = require("./shared/shop-channel");
const { publicView, shopCard } = require("./shared/public-unit");
const selection = require("./selection");
const { expandBrandKey } = require("./shared/shop-brands");
const { PRICE_RANGES, BATTERY_OPTIONS } = require("./shared/shop-ranges");
const { signBlocks } = require("./shared/shop-home");

function page(q) {
  const p = Number(q.page || 1),
    size = Number(q.pageSize || 20);
  if (
    !Number.isInteger(p) ||
    p < 1 || p > 1000000 ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > 100
  )
    fail(400, "分页参数无效");
  return { page: p, pageSize: size, offset: (p - 1) * size };
}

// 仅保存已裁剪的零售资料。每次都从同一个数据库快照取在售范围、顺序、数量和价格。
const publicPages = new Map();
let bannerSnapshot;

async function banners(blocks) {
  const key = JSON.stringify(blocks);
  if (bannerSnapshot?.key === key && bannerSnapshot.until > Date.now())
    return bannerSnapshot.value;
  const value = await signBlocks(blocks);
  if (value.length === blocks.length)
    bannerSnapshot = { key, value, until: Date.now() + 120000 };
  return value;
}

async function catalog(ctx) {
  const user = await currentUser(ctx);
  const scope = await sharedChannel.catalogScope(ctx, user);
  const result = await rpc("api_shop_directory", { p_user: user, p_shared: scope?.cards || null });
  const categories = require("./shared/shop-catalog").categories(result).filter(c => c.total > 0);
  return ctx.data.withStamp === true || ctx.data.withStamp === "true"
    ? { categories, stamp: scope?.stamp || result.stamp } : categories;
}

// 公开请求只接受确定的筛选键，角色、分享范围和统计分段一律由服务端提供。
function filters(q, user) {
  const peer = user?.role === "peer";
  const amount = (v, label) => {
    if (v === undefined || v === "") return undefined;
    if (!["string", "number"].includes(typeof v) || !/^\d{1,9}(\.\d{1,2})?$/.test(String(v)))
      fail(400, label + "须为非负金额，最多两位小数");
    return String(v);
  };
  const priceMin = amount(q.priceMin, "最低价"),
    priceMax = amount(q.priceMax, "最高价");
  if (
    priceMin !== undefined &&
    priceMax !== undefined &&
    Number(priceMin) > Number(priceMax)
  )
    fail(400, "最低价不能高于最高价");
  let batteryMin;
  if (q.batteryMin !== undefined && q.batteryMin !== "") {
    if (!["string", "number"].includes(typeof q.batteryMin) || !/^\d{1,3}$/.test(String(q.batteryMin)) || Number(q.batteryMin) > 100)
      fail(400, "电池健康须为0～100的整数");
    batteryMin = String(q.batteryMin);
  }
  if (q.condition && !["used", "new"].includes(q.condition))
    fail(400, "设备类型无效");
  if (q.sort && !["price_asc", "price_desc"].includes(q.sort))
    fail(400, "排序方式无效");
  const opt = (v, label, max) => (v ? text(v, label, max) : undefined);
  // 首页入口只传 key，品牌别名由服务端展开，不接受客户端传品牌数组
  let entry = {};
  if (q.brandKey) {
    entry = expandBrandKey(text(q.brandKey, "品牌入口", 30));
    if (!entry) fail(400, "品牌入口无效");
  }
  return {
    flag: peer ? "sharePeer" : "showInShop",
    audience: peer ? "peer" : "customer",
    brand: opt(q.brand, "品牌", 50),
    category: entry.category || opt(q.category, "分类", 60),
    brandNames: entry.brandNames,
    excludeBrandNames: entry.excludeBrandNames,
    modelId: opt(q.modelId, "型号", 60),
    condition: q.condition || undefined,
    keyword: opt(q.keyword, "搜索", 100),
    priceMin,
    priceMax,
    grade: opt(q.grade, "成色", 40),
    color: opt(q.color, "颜色", 80),
    storage: opt(q.storage, "容量", 80),
    batteryMin,
    sort: q.sort || undefined,
  };
}

async function facets(ctx) {
  const user = await currentUser(ctx);
  const query = filters(ctx.data, user);
  const cards = sharedChannel.sid(ctx) ? await sharedChannel.facetCards(ctx, user, query) : null;
  return rpc("api_shop_facets", {
    p: {
      ...query,
      budgets: PRICE_RANGES.slice(1).map(({ min, max }, idx) => ({ idx, min: min || null, max: max || null })),
      batteryOptions: BATTERY_OPTIONS.slice(1).map(option => option.value)
    },
    p_shared: cards
  });
}

async function units(ctx) {
  const q = ctx.data, p = page(q), user = await currentUser(ctx);
  const peer = user?.role === "peer";
  const countOnly = q.countOnly === true || q.countOnly === "true";
  const query = { ...filters(q, user), limit: countOnly ? 0 : p.pageSize, offset: p.offset };
  const cards = q.view === "cards";
  if (sharedChannel.sid(ctx)) {
    const result = await sharedChannel.list(ctx, user, query, p, countOnly);
    if (cards) result.list = result.list.map(shopCard);
    return result;
  }
  if (countOnly) {
    const res = await rpc("api_shop_units", { p: query });
    return { list: [], total: Number(res.total), page: p.page, pageSize: p.pageSize };
  }
  const includeHome = q.includeHome === true || q.includeHome === "true";
  const key = JSON.stringify(query);
  const cacheable = !peer && (!user || user.role === "customer") && !query.keyword && p.pageSize <= 40;
  const entryBeforeRead = cacheable && publicPages.get(key);
  const cached = entryBeforeRead?.until > Date.now() ? entryBeforeRead : null;
  const params = { p: query, p_known: cached?.tag || null, p_home: includeHome };
  const res = user ? await rpc("api_shop_my_feed", { ...params, p_user: user }) : await rpc("api_shop_feed", params);
  let list;
  if (cached && res.live && res.tag === cached.tag) {
    list = res.live.map((row, i) => {
      const card = cached.cards[i];
      if (card?.id !== row.id) fail(503, "商品列表已变更，请刷新");
      return { ...card, price: Number(row.price), lotCount: row.lot_count ? Number(row.lot_count) : null };
    });
  } else {
    await resolveThumbnails(res.rows, user);
    list = res.rows.map((row) => publicView(row, peer ? "peer" : "customer"));
    // 视频封面有独立的授权记录，每次重新核对。签名失败不缓存空图。
    if (cacheable && res.tag && list.length && res.rows.every(row =>
      !(row.attached || []).some(f => f.mime === "video/mp4" ||
        (f.field_key === "publicImages" && f.mime.startsWith("image/") && !row.thumb_url)))) {
      const cards = list.map(({ price, lotCount, ...card }) => card);
      publicPages.set(key, { tag: res.tag, cards, until: Date.now() + 90000 });
      if (publicPages.size > 24) publicPages.delete(publicPages.keys().next().value);
    }
  }
  // 收藏状态只能在缓存写入完成后合并，不能在共享的零售卡片上原地修改。
  const saved = new Set(res.favoriteIds || []);
  const result = {
    stamp: res.stamp,
    list: list.map(card => ({ ...(cards ? shopCard(card) : card), favorite: saved.has(card.id) })),
    favoriteCount: res.favoriteCount || 0,
    total: Number(res.total),
    page: p.page,
    pageSize: p.pageSize,
  };
  if (includeHome) {
    try { result.blocks = await banners(res.blocks); result.homeNow=Date.now(); }
    catch (error) {
      // 海报签名失败不能挡住商品展示，下一次请求重新生成。
      console.warn("[shop] banner unavailable", error.statusCode || error.name);
    }
  }
  return result;
}

async function home(ctx) {
  if (sharedChannel.sid(ctx))
    return sharedChannel.home(ctx, await currentUser(ctx));
  if (ctx.data.blocksOnly === true || ctx.data.blocksOnly === "true")
    return { blocks: await banners((await rpc("api_shop_home_blocks", {})) || []), homeNow:Date.now() };
  const user = await currentUser(ctx);
  const flag = user?.role === "peer" ? "sharePeer" : "showInShop";
  const [{ count, brands }, blocks] = await Promise.all([
    rpc("api_shop_home", { p_flag: flag }),
    rpc("api_shop_home_blocks", {}),
  ]);
  return {
    todayStock: Number(count),
    brands: [{ value: "all", label: "全部" }, ...brands],
    banners: [],
    blocks: await signBlocks(blocks || []), homeNow:Date.now(),
  };
}

exports.main = createHandler([
  ["GET", "/shop/home", home],
  ["GET", "/shop/categories", catalog],
  ["GET", "/shop/units", units],
  ["GET", "/shop/facets", facets],
  ["GET", "/shop/covers", selection.covers],
  ["GET", "/shop/favorites", selection.favorites],
  ["PUT", "/shop/favorites/:id", selection.save],
  ["GET", "/shop/compare", selection.compare],
  ["GET", "/shop/availability", async ctx => sharedChannel.availability(ctx, await currentUser(ctx))],
  [
    "GET",
    "/shop/units/:id",
    async (ctx) => sharedChannel.detail(ctx, await currentUser(ctx)),
  ],
]);
