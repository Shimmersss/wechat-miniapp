const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { productInfo } = require("../../miniprogram/utils/product-info");
const { titleLayout } = require("../../miniprogram/utils/window");

test("详情保留零值与否定答案，图片、保修和机况不重复", () => {
  const details = productInfo({
    grade: "95新", battery: "98%", warrantyDays: 0, storage: "512G", color: "银色",
    publicFields: [
      { key: "grade", value: "95新" }, { key: "battery", value: "98%" },
      { key: "shopWarranty", value: 0 }, { key: "activation", value: false },
      { key: "cycles", label: "循环次数", value: 0 }, { key: "repairStatus", value: "无拆修" },
      { key: "repairNote", value: null }, { key: "report", type: "image", value: [{ url: "test-image" }] }
    ]
  });
  assert.equal(details.subtitle, "512G · 银色");
  assert.deepEqual(details.metrics.map(v => v.value), ["95新", "98%", "无拆修", "无店保"]);
  assert.deepEqual(details.specs.map(v => v.value), ["否", "0"]);
  assert.deepEqual(details.photos[0].urls, ["test-image"]);
  assert.equal(productInfo({ battery: null, warrantyDays: null }).metrics.length, 0);
});

test("标题避让胶囊，短屏收起速览，缺少胶囊边界时使用安全间距", t => {
  t.after(() => { delete global.wx; });
  global.wx = {
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 812, statusBarHeight: 44 }),
    getMenuButtonBoundingClientRect: () => ({ left: 280, height: 32, top: 50 })
  };
  assert.deepEqual(titleLayout(), { titleTop: 44, titleHeight: 44, titleRight: 107, titleBottom: 88, homeSize: 'full', searchHeight: 106, inlineSearch: false });
  wx.getWindowInfo = () => ({ windowWidth: 327, windowHeight: 327, statusBarHeight: 0 });
  wx.getMenuButtonBoundingClientRect = () => { throw new Error(); };
  assert.equal(titleLayout().titleRight, 102);
  assert.equal(titleLayout().homeSize, 'short');
});

test("首页按避开导航和安全区后的空间排版，旋转后重新计算筛选定位", t => {
  t.after(() => { delete global.wx; });
  for (const [width, height, top, bottom, mode, search] of [
    [375, 812, 44, 34, 'compact', 106],
    [375, 752, 44, 24, 'compact', 106],
    [320, 640, 44, 24, 'slim', 92],
    [320, 568, 20, 0, 'slim', 92],
    [320, 500, 44, 0, 'short', 92],
    [640, 320, 0, 0, 'short', 0],
    [375, 844, 20, 0, 'full', 106]
  ]) {
    global.wx = {
      getWindowInfo: () => ({ windowWidth: width, windowHeight: height, statusBarHeight: top,
        screenHeight: height, safeArea: { bottom: height - bottom } }),
      getMenuButtonBoundingClientRect: () => ({ left: width - 94, height: 32, top: top + 6 })
    };
    const layout = titleLayout();
    assert.equal(layout.homeSize, mode);
    assert.equal(layout.searchHeight, search);
    assert.equal(layout.inlineSearch, search === 0);
    assert.equal(layout.titleBottom, top + 44);
  }
});

function luminance(hex) {
  const [r, g, b] = hex.match(/[a-f\d]{2}/gi).map(v => parseInt(v, 16) / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}

test("三个主题的正文、辅助文字、价格、标签和按钮均有清晰对比", () => {
  const style = fs.readFileSync(path.join(__dirname, "../../miniprogram/styles/theme.wxss"), "utf8");
  const palettes = Object.fromEntries(["root", "dark", "retail"].map(name => {
    const declarations = style.split(".theme-" + name + " {")[1].split("}")[0];
    const entries = Array.from(declarations.matchAll(/--c-([\w-]+):\s*#([0-9a-f]{6});/gi), m => [m[1], m[2]]);
    return [name, Object.fromEntries(entries)];
  }));
  for (const [theme, palette] of Object.entries(palettes)) {
    const tokens = { ...palettes.root, ...palette };
    for (const [fg, bg] of [
      ["ink", "bg"], ["muted", "surface"], ["muted", "bg"], ["price", "surface"],
      ["action-ink", "action"], ["on-selected", "selected"], ["on-ink", "ink"],
      ["accent", "accent-soft"], ["green", "green-soft"], ["orange", "orange-soft"],
      ["red", "red-soft"], ["on-ink", "red"], ["blue", "blue-soft"], ["tab-idle", "surface"]
    ]) {
      const levels = [luminance(tokens[fg]), luminance(tokens[bg])];
      const contrast = (Math.max(...levels) + .05) / (Math.min(...levels) + .05);
      assert.ok(contrast >= 4.5, [theme, fg, bg, contrast.toFixed(2)].join(" "));
    }
  }
});

test("对比按公开参数键对齐，保留 0、否和缺失，整列失效不参与差异判断", () => {
  const { comparison } = require("../../miniprogram/packages/shop/compare/table");
  const a = { id: "a", storage: "128G", grade: "99新", battery: 90, warrantyDays: 0, publicFields: [
    { key: "activation", value: false }, { key: "cycles", label: "循环次数", value: 0 }
  ] };
  const b = { id: "b", storage: "128G", grade: "95新", battery: "90%", warrantyDays: 0, publicFields: [
    { key: "cycles", label: "循环次数", value: 0 }, { key: "repairStatus", value: "无拆修" }
  ] };
  const inactive = { id: "x", unavailable: true };
  const table = comparison([a, inactive, b]);
  assert.equal(table.active, 2);
  assert.deepEqual(table.differences.map(r => r.key), ["grade", "repairStatus", "activation"]);
  assert.deepEqual(table.rows.find(r => r.key === "activation").values.map(v => v.value), ["否", "", ""]);
  assert.deepEqual(table.rows.find(r => r.key === "cycles").values.map(v => v.value), ["0", "", "0"]);
  assert.equal(comparison([a, inactive]).differences.length, 0);
  assert.equal(comparison([inactive]).rows.length, 0);
});

test("目录按分类与新旧统计有货机型，同一品牌跨分类不串行", () => {
  const { groupsFor } = require("../../miniprogram/pages/category/groups");
  const kind = (value, fresh, used) => ({ value, label: value, brands: [
    { label: "苹果", value: "apple", series: [
      { label: "一", models: [{ id: value, name: value, total: fresh + used, fresh, used }] },
      { label: "二", models: [{ id: "empty", name: "已下架", total: 0, fresh: 0, used: 0 }] }
    ] }
  ] });
  const all = [kind("phone", 2, 1), kind("tablet", 0, 3)];
  const both = groupsFor(all, "", "", "/assets");
  assert.equal(both.models, 2);
  assert.equal(both.total, 6);
  assert.deepEqual(both.groups.map(g => [g.key, g.count, g.icon]), [
    ["phone/apple", 3, "/assets/apple.png"], ["tablet/apple", 3, "/assets/tablet.png"]
  ]);
  assert.deepEqual(groupsFor(all, "", "new").groups.map(g => g.count), [2]);
  assert.equal(groupsFor(all, "tablet", "used").total, 3);
  assert.equal(groupsFor(all, "tablet", "new").groups.length, 0);
});

test("预设价格分段精确到分，型号名称不发给接口", () => {
  const { EMPTY_FILTERS, PRICE_RANGES, toQuery, priceError } = require("../../miniprogram/utils/shop-filter");
  for (let i = 2; i < PRICE_RANGES.length; i++) {
    assert.equal(Number(PRICE_RANGES[i].min) * 100, Math.round(Number(PRICE_RANGES[i - 1].max) * 100) + 1);
  }
  assert.equal(priceError("0", "1999.99"), "");
  assert.ok(priceError("2000", "1999.99"));
  assert.deepEqual(toQuery({ ...EMPTY_FILTERS, condition: "used", modelName: "名称", modelId: "key", priceMin: "0" }),
    { condition: "used", modelId: "key", priceMin: "0" });
});

test("从详情返回保持翻页，追加只发变更卡片，缩减时退至真实末页", () => {
  const { windowFor, resultPatch } = require("../../miniprogram/utils/shop-page");
  const list = Array.from({ length: 32 }, (_, id) => ({ id }));
  const request = windowFor(4, true, true);
  assert.equal(request.pageSize, 80);
  assert.equal(windowFor(9, true, true).pageSize, 100);
  assert.equal(windowFor(4, true, false).pageSize, 20);
  assert.deepEqual(resultPatch([], { list, total: 32 }, request, true), { page: 2, total: 32, list, hasMore: false });
  const patch = resultPatch(list.slice(0, 20), { list: list.slice(19), total: 32 }, windowFor(1, false), false);
  assert.equal(patch.list, undefined);
  assert.deepEqual(patch["list[20]"], { id: 20 });
  assert.equal(patch["list[32]"], undefined);
  assert.equal(patch.hasMore, false);
});

test("本地型号选择支持跨分类组合检索、全角输入与新旧起价，非手机不沿用电池条件", () => {
  const { directory, position, searchModels } = require("../../miniprogram/utils/shop-models");
  const { EMPTY_FILTERS, chooseModel, toQuery, tagsFor, removeTag } = require("../../miniprogram/utils/shop-filter");
  const model = (value, label) => ({value, label, brands:[{value:"apple", label:"苹果", series:[
    {label:"系列",models:[{id:value, name:"X-15 Pro", total:2, fresh:1, used:1, price:1200, usedPrice:1200, newPrice:2400}]}
  ]}]});
  const catalog = directory([model("phone","手机"), model("tablet","平板")]);
  const scope = position(catalog, {...EMPTY_FILTERS, brandKey:"apple"});
  assert.deepEqual(scope, {kind:"phone", brand:"apple"});
  const {rows} = searchModels(catalog, {...scope, input:"平板 Ｘ１５ 苹果", condition:"new"});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, 2400);
  const filters = chooseModel({...EMPTY_FILTERS, brandKey:"apple", batteryMin:"90", color:"蓝", storage:"256G"}, rows[0]);
  assert.deepEqual(toQuery(filters), {modelId:"tablet", color:"蓝", storage:"256G"});
  assert.deepEqual(tagsFor(filters).map(t => t.key), ["modelId","storage","color"]);
  assert.equal(removeTag(filters, "modelId").modelCategory, "");
});

test("选项数字刷新不会改变已有颜色位置，已选择的失效项仍可清除", () => {
  const { choices } = require("../../miniprogram/components/shop-filter/choices");
  const { EMPTY_FILTERS } = require("../../miniprogram/utils/shop-filter");
  const color = [{value:"白",count:4},{value:"黑",count:3}];
  const initial = choices({values:{color}}, EMPTY_FILTERS);
  const next = choices({values:{color:color.slice().reverse()}}, {...EMPTY_FILTERS, storage:"64G"}, initial.groups);
  assert.deepEqual(next.groups.find(g => g.field === "color").options.map(c => c.label), ["白","黑"]);
  assert.equal(next.groups.find(g => g.field === "storage").options[0].count, 0);
});

test("小屏海报标题超出一行时点正文仍能读全文，相关现货有独立入口", () => {
  const {presentation, methods} = require("../../miniprogram/utils/home-poster");
  const item = presentation({type:"text", id:"notice", keyword:"平板", title:"周末到店检测和回收时间安排", body:"周日提前打烊"});
  const page = {__visible:true, data:{homeBlocks:[item]}, setData:patch => Object.assign(page.data, patch)};
  methods.onBannerRead.call(page, {currentTarget:{dataset:{id:item.id}}});
  assert.equal(page.data.readingBanner.title, item.title);
  assert.equal(presentation({...item, title:"周日到店"}).extended, false);
});
