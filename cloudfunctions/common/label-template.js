/**
 * 设备标签样式校验（布局版）：只接受完整、已知的字段，保存前规范化。
 * 结构与小程序 packages/staff/inventory/label-template-config.js 一致：
 *   { layout: 2, paper: '60x40', fontSize, prefixes: { battery, warranty, officialWarranty, wholesale, retail, system },
 *     rows: [{ type: 'text', cells: [{ align, size, fields, text }] } | { type: 'divider' } | { type: 'barcode', showText }] }
 */
const { fail } = require('./gateway');

const FIELD_KEYS = ['model', 'capacity', 'color', 'grade', 'battery', 'warranty', 'officialWarranty', 'officialWarrantyDays', 'shopWarranty', 'condition', 'activation', 'networkLock', 'repairStatus', 'wholesale', 'retail', 'version', 'system', 'brand', 'text'];
const PREFIX_KEYS = ['battery', 'warranty', 'officialWarranty', 'wholesale', 'retail', 'system'];
const ALIGNS = ['left', 'center', 'right'];
const SIZES = ['xs', 's', 'm', 'l', 'xl'];
const FONT_SIZES = ['small', 'standard', 'large'];
const LIMITS = { rows: 10, cells: 3, fields: 4, prefix: 6, text: 16 };

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every(key => key in value);

/** 标签文字只允许单行可见字符。 */
function labelText(value, min, max) {
  const text = typeof value === 'string' ? value.trim() : null;
  if (text === null || text.length < min || text.length > max || /[\u0000-\u001f\u007f]/.test(text))
    fail(400, `标签文字需为 ${min}～${max} 个字`);
  return text;
}

function normalizeCell(cell) {
  if (!isObject(cell) || !sameKeys(cell, ['align', 'size', 'fields', 'text'])) fail(400, '标签格子格式无效');
  if (!ALIGNS.includes(cell.align) || !SIZES.includes(cell.size)) fail(400, '标签格子位置或字号无效');
  const { fields } = cell;
  if (!Array.isArray(fields) || !fields.length || fields.length > LIMITS.fields
    || fields.some(key => !FIELD_KEYS.includes(key)) || new Set(fields).size !== fields.length)
    fail(400, `每格需选择 1～${LIMITS.fields} 项不重复的内容`);
  const text = fields.includes('text') ? labelText(cell.text, 1, LIMITS.text) : '';
  return { align: cell.align, size: cell.size, fields: [...fields], text };
}

function normalizeRow(row) {
  if (!isObject(row)) fail(400, '标签行格式无效');
  if (row.type === 'divider') {
    if (!sameKeys(row, ['type'])) fail(400, '标签行格式无效');
    return { type: 'divider' };
  }
  if (row.type === 'barcode') {
    if (!sameKeys(row, ['type', 'showText']) || typeof row.showText !== 'boolean') fail(400, '条形码行格式无效');
    return { type: 'barcode', showText: row.showText };
  }
  if (row.type !== 'text' || !sameKeys(row, ['type', 'cells'])) fail(400, '标签行格式无效');
  if (!Array.isArray(row.cells) || !row.cells.length || row.cells.length > LIMITS.cells) fail(400, `每行需有 1～${LIMITS.cells} 格`);
  const cells = row.cells.map(normalizeCell);
  if (new Set(cells.map(cell => cell.align)).size !== cells.length) fail(400, '同一行的格子位置不能重复');
  return { type: 'text', cells };
}

function normalizeLabelTemplate(input) {
  if (!isObject(input)) fail(400, '标签样式格式无效');
  if (!sameKeys(input, ['layout', 'paper', 'fontSize', 'prefixes', 'rows'])) fail(400, '标签样式字段不完整，请更新小程序后再保存');
  if (input.layout !== 2 || input.paper !== '60x40' || !FONT_SIZES.includes(input.fontSize)) fail(400, '标签样式选项无效');
  if (!isObject(input.prefixes) || Object.keys(input.prefixes).some(key => !PREFIX_KEYS.includes(key))
    || PREFIX_KEYS.some(key => key !== 'officialWarranty' && !Object.hasOwn(input.prefixes, key)))
    fail(400, '标签前缀格式无效');
  const prefixes = {};
  for (const key of PREFIX_KEYS) prefixes[key] = labelText(Object.hasOwn(input.prefixes, key) ? input.prefixes[key] : '官保', 0, LIMITS.prefix);
  if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > LIMITS.rows) fail(400, `标签需有 1～${LIMITS.rows} 行`);
  const rows = input.rows.map(normalizeRow);
  if (rows.every(row => row.type === 'divider')) fail(400, '标签至少需要一行文字或条形码');
  if (rows.filter(row => row.type === 'barcode').length > 1) fail(400, '条形码只能有一条');
  return { layout: 2, paper: '60x40', fontSize: input.fontSize, prefixes, rows };
}

const BOOLEAN_KEYS = [
  'showBrand', 'showModel', 'showWarranty', 'showCapacity', 'showColor', 'showBattery',
  'showGrade', 'showDivider', 'showBarcode', 'showCodeText', 'showVersion', 'showSystem'
];
const TEXT_KEYS = { priceLabel: [1, 6], systemLabel: [1, 4], customText: [0, 12] };
const CHOICES = { paper: ['60x40'], price: ['wholesale', 'retail', 'none'], fontSize: ['small', 'standard', 'large'] };

function normalizeLegacyLabelTemplate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '标签样式格式无效');
  const known = [...BOOLEAN_KEYS, ...Object.keys(TEXT_KEYS), ...Object.keys(CHOICES)];
  if (Object.keys(input).some(key => !known.includes(key)) || known.some(key => !(key in input)))
    fail(400, '标签样式字段不完整');
  const config = {};
  for (const key of BOOLEAN_KEYS) {
    if (typeof input[key] !== 'boolean') fail(400, '标签样式开关格式无效');
    config[key] = input[key];
  }
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (!allowed.includes(input[key])) fail(400, '标签样式选项无效');
    config[key] = input[key];
  }
  for (const [key, [min, max]] of Object.entries(TEXT_KEYS)) {
    const value = typeof input[key] === 'string' ? input[key].trim() : null;
    // 标签文字只允许单行可见字符。
    if (value === null || value.length < min || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
      fail(400, `标签文字需为 ${min}～${max} 个字`);
    config[key] = value;
  }
  return config;
}

module.exports = { normalizeLabelTemplate, normalizeLegacyLabelTemplate };
