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
  assert.deepEqual(titleLayout(), { titleTop: 44, titleHeight: 44, titleRight: 107, titleBottom: 88, shortWindow: false });
  wx.getWindowInfo = () => ({ windowWidth: 327, windowHeight: 327, statusBarHeight: 0 });
  wx.getMenuButtonBoundingClientRect = () => { throw new Error(); };
  assert.equal(titleLayout().titleRight, 102);
  assert.equal(titleLayout().shortWindow, true);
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
      ["red", "red-soft"], ["blue", "blue-soft"], ["tab-idle", "surface"]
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
