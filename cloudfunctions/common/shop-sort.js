/** 商城综合排序设置校验：五条规则各出现一次，顺序即优先级。默认值与小程序 shop-sort/config.js 一致。 */
const { fail } = require('./gateway');

const RULE_DIRS = { pinned: null, newest: ['desc', 'asc'], brand: null, views: null, price: ['asc', 'desc'] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeShopSort(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '排序设置格式无效');
  if (Object.keys(input).some(key => !['rules', 'brandOrder', 'viewDays'].includes(key))) fail(400, '排序设置字段无效');
  const { rules, brandOrder, viewDays } = input;
  const keys = Object.keys(RULE_DIRS);
  if (!Array.isArray(rules) || rules.length !== keys.length) fail(400, '排序规则不完整');
  const seen = new Set();
  const cleanRules = rules.map((rule) => {
    if (!rule || typeof rule !== 'object' || !keys.includes(rule.key) || seen.has(rule.key)) fail(400, '排序规则无效');
    seen.add(rule.key);
    if (Array.isArray(rule) || Object.keys(rule).some(k => !['key','enabled','dir'].includes(k))) fail(400, '排序规则字段无效');
    if (typeof rule.enabled !== 'boolean') fail(400, '排序规则开关无效');
    const dirs = RULE_DIRS[rule.key];
    if (dirs && !dirs.includes(rule.dir)) fail(400, '排序方向无效');
    if (!dirs && rule.dir !== undefined) fail(400, '排序方向无效');
    return dirs ? { key: rule.key, enabled: rule.enabled, dir: rule.dir } : { key: rule.key, enabled: rule.enabled };
  });
  if (!Array.isArray(brandOrder) || brandOrder.length > 30
    || brandOrder.some(v => typeof v !== 'string' || !v.trim() || v.length > 60 || /[\u0000-\u001f\u007f]/.test(v))
    || new Set(brandOrder.map(v=>v.trim())).size !== brandOrder.length) fail(400, '品牌顺序无效（最多 30 个，不能重复）');
  if (!Number.isSafeInteger(viewDays) || viewDays < 1 || viewDays > 90) fail(400, '热度统计天数需为 1～90');
  return { rules: cleanRules, brandOrder: brandOrder.map(v => v.trim()), viewDays };
}

function normalizePins(unitIds) {
  if (!Array.isArray(unitIds) || unitIds.length > 20) fail(400, '置顶设备最多 20 台');
  if (unitIds.some(id => typeof id !== 'string' || !UUID.test(id)) || new Set(unitIds.map(id=>id.toLowerCase())).size !== unitIds.length)
    fail(400, '置顶设备无效或重复');
  return unitIds.map(id=>id.toLowerCase());
}

module.exports = { normalizeShopSort, normalizePins };
