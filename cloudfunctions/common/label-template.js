/**
 * 设备标签样式校验（自由摆放版）：只接受完整、已知的字段，坐标保留两位小数，元素须完整落在 60 × 40 毫米内。
 * 结构与小程序 packages/staff/inventory/label-template-config.js 一致：
 *   { layout: 3, paper: '60x40', prefixes: { battery, warranty, wholesale, retail, system },
 *     items: [{ id, kind: 'text', x, y, w, size, align, bold, fields, text }
 *           | { id, kind: 'barcode', y, h, showText } | { id, kind: 'line', x, y, w }] }
 */
const { fail } = require('./gateway');

const PAPER = { w: 60, h: 40 };
const FIELD_KEYS = ['model', 'capacity', 'color', 'grade', 'battery', 'warranty', 'wholesale', 'retail', 'version', 'system', 'brand', 'text'];
const PREFIX_KEYS = ['battery', 'warranty', 'wholesale', 'retail', 'system'];
const ALIGNS = ['left', 'center', 'right'];
const LIMITS = { items: 20, fields: 4, prefix: 6, text: 16, size: [2, 8], width: 4, barcodeHeight: [4, 15], codeText: 3, line: 0.35 };
const EPS = 0.01;

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every(key => key in value);

/** 标签文字只允许单行可见字符。 */
function labelText(value, min, max) {
  const text = typeof value === 'string' ? value.trim() : null;
  if (text === null || text.length < min || text.length > max || /[\u0000-\u001f\u007f]/.test(text))
    fail(400, `标签文字需为 ${min}～${max} 个字`);
  return text;
}

function mm(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min - EPS || value > max + EPS)
    fail(400, `${label}超出标签范围`);
  return Math.round(Math.min(max, Math.max(min, value)) * 100) / 100;
}

/** 横向元素：左边距与宽度合起来不能超出标签。 */
function horizontal(item) {
  const w = mm(item.w, LIMITS.width, PAPER.w, '元素宽度');
  return { x: mm(item.x, 0, PAPER.w - w, '元素位置'), w };
}

function normalizeItem(item) {
  if (!isObject(item) || typeof item.id !== 'string' || !/^[a-z0-9]{1,12}$/.test(item.id)) fail(400, '标签元素格式无效');
  if (item.kind === 'text') {
    if (!sameKeys(item, ['id', 'kind', 'x', 'y', 'w', 'size', 'align', 'bold', 'fields', 'text'])) fail(400, '文字元素字段不完整');
    if (!ALIGNS.includes(item.align) || typeof item.bold !== 'boolean') fail(400, '文字元素对齐或加粗设置无效');
    const { fields } = item;
    if (!Array.isArray(fields) || !fields.length || fields.length > LIMITS.fields
      || fields.some(key => !FIELD_KEYS.includes(key)) || new Set(fields).size !== fields.length)
      fail(400, `每个文字框需选择 1～${LIMITS.fields} 项不重复的内容`);
    const size = mm(item.size, LIMITS.size[0], LIMITS.size[1], '字号');
    return {
      id: item.id, kind: 'text', ...horizontal(item), y: mm(item.y, 0, PAPER.h - size * 1.3, '文字位置'),
      size, align: item.align, bold: item.bold, fields: [...fields],
      text: fields.includes('text') ? labelText(item.text, 1, LIMITS.text) : ''
    };
  }
  if (item.kind === 'barcode') {
    if (!sameKeys(item, ['id', 'kind', 'y', 'h', 'showText']) || typeof item.showText !== 'boolean') fail(400, '条形码元素格式无效');
    const h = mm(item.h, LIMITS.barcodeHeight[0], LIMITS.barcodeHeight[1], '条码高度');
    return { id: item.id, kind: 'barcode', y: mm(item.y, 0, PAPER.h - h - (item.showText ? LIMITS.codeText : 0), '条码位置'), h, showText: item.showText };
  }
  if (item.kind === 'line') {
    if (!sameKeys(item, ['id', 'kind', 'x', 'y', 'w'])) fail(400, '横线元素格式无效');
    return { id: item.id, kind: 'line', ...horizontal(item), y: mm(item.y, 0, PAPER.h - LIMITS.line, '横线位置') };
  }
  fail(400, '标签元素类型无效');
}

function normalizeLabelTemplate(input) {
  if (!isObject(input)) fail(400, '标签样式格式无效');
  if (!sameKeys(input, ['layout', 'paper', 'prefixes', 'items']) || input.layout !== 3)
    fail(400, '标签样式字段不完整，请更新小程序后再保存');
  if (input.paper !== '60x40') fail(400, '标签样式选项无效');
  if (!isObject(input.prefixes) || !sameKeys(input.prefixes, PREFIX_KEYS)) fail(400, '标签前缀格式无效');
  const prefixes = {};
  for (const key of PREFIX_KEYS) prefixes[key] = labelText(input.prefixes[key], 0, LIMITS.prefix);
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > LIMITS.items)
    fail(400, `标签需有 1～${LIMITS.items} 个元素`);
  const items = input.items.map(normalizeItem);
  if (new Set(items.map(item => item.id)).size !== items.length) fail(400, '标签元素标识重复');
  if (items.filter(item => item.kind === 'barcode').length > 1) fail(400, '条形码只能有一条');
  return { layout: 3, paper: '60x40', prefixes, items };
}

module.exports = { normalizeLabelTemplate };
