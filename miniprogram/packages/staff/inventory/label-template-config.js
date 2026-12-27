/**
 * 设备标签样式（布局版）：标签由若干行从上到下组成，行分三种——
 *   文字行：最多三格（左 / 中 / 右各一格），每格按顺序拼接若干内容，可选字号；
 *   分隔线；条形码（全店最多一条，可选是否在下方印号码）。
 * 字段与校验规则和服务端 cloudfunctions/common/label-template.js 一致。
 * 旧版开关式样式（没有 layout 字段）读取时转换为等效布局，打印效果不变。
 */

/** 可放进格子的内容，按选择面板的顺序排列。 */
const FIELDS = [
  { key: 'model', label: '型号' },
  { key: 'capacity', label: '内存+容量' },
  { key: 'color', label: '颜色' },
  { key: 'grade', label: '成色' },
  { key: 'battery', label: '电池健康' },
  { key: 'warranty', label: '保修（官保优先）' },
  { key: 'officialWarranty', label: '官保到期' },
  { key: 'officialWarrantyDays', label: '官保剩余天数' },
  { key: 'shopWarranty', label: '店保期限' },
  { key: 'condition', label: '新旧状态' },
  { key: 'activation', label: '激活状态' },
  { key: 'networkLock', label: '网络锁' },
  { key: 'repairStatus', label: '拆修情况' },
  { key: 'wholesale', label: '批发价' },
  { key: 'retail', label: '零售价' },
  { key: 'version', label: '版本型号' },
  { key: 'system', label: '系统版本' },
  { key: 'brand', label: '店铺名称' },
  { key: 'text', label: '自定义文字' }
];
const FIELD_KEYS = FIELDS.map(field => field.key);
const PREFIX_KEYS = ['battery', 'warranty', 'officialWarranty', 'wholesale', 'retail', 'system'];
const DEFAULT_PREFIXES = { battery: '电池', warranty: '店保', officialWarranty: '官保', wholesale: '批发价', retail: '零售价', system: '版本' };

/** 字号（毫米）与对应行高，数值沿用旧版标签各行的实际尺寸。 */
const SIZE_OPTIONS = [
  { value: 'xs', label: '特小', font: 2.6, height: 3.2 },
  { value: 's', label: '小', font: 3, height: 4 },
  { value: 'm', label: '中', font: 3.2, height: 4.4 },
  { value: 'l', label: '大', font: 4.1, height: 5 },
  { value: 'xl', label: '特大', font: 5.4, height: 6.6 }
];
const ALIGN_OPTIONS = [
  { value: 'left', label: '靠左' },
  { value: 'center', label: '居中' },
  { value: 'right', label: '靠右' }
];
const FONT_OPTIONS = [
  { value: 'small', label: '整体缩小' },
  { value: 'standard', label: '标准' },
  { value: 'large', label: '整体放大' }
];
const ROW_TYPES = [
  { value: 'text', label: '文字行' },
  { value: 'divider', label: '分隔线' },
  { value: 'barcode', label: '条形码' }
];
const LIMITS = { rows: 10, cells: 3, fields: 4, prefix: 6, text: 16 };

const clone = value => JSON.parse(JSON.stringify(value));

/** 旧版开关式样式的默认值，只用于转换历史数据。 */
const LEGACY_DEFAULTS = {
  showBrand: false, showModel: true, showWarranty: true, showCapacity: true, showColor: true, showBattery: true,
  showGrade: false, showDivider: true, showBarcode: true, showCodeText: true, price: 'wholesale', priceLabel: '批发价',
  showVersion: true, showSystem: true, systemLabel: '版本', customText: '', fontSize: 'standard'
};

/** 旧版固定版式 → 布局：店名 / 型号 + 店保 / 规格 + 电池 / 分隔线 / 条码 / 价格 / 版本 + 自定义 + 系统。 */
function fromLegacy(input) {
  const old = { ...LEGACY_DEFAULTS };
  for (const key of Object.keys(LEGACY_DEFAULTS)) {
    if (input && typeof input[key] === typeof LEGACY_DEFAULTS[key]) old[key] = input[key];
  }
  const prefixes = { ...DEFAULT_PREFIXES, system: old.systemLabel || DEFAULT_PREFIXES.system };
  if (old.price !== 'none' && old.priceLabel) prefixes[old.price] = old.priceLabel;
  const cell = (align, size, fields, text = '') => ({ align, size, fields, text });
  const rows = [];
  const textRow = cells => { if (cells.length) rows.push({ type: 'text', cells }); };
  if (old.showBrand) textRow([cell('left', 'xs', ['brand'])]);
  textRow([
    ...(old.showModel ? [cell('left', 'l', ['model'])] : []),
    ...(old.showWarranty ? [cell('right', 's', ['warranty'])] : [])
  ]);
  const specs = [old.showCapacity && 'capacity', old.showColor && 'color', old.showGrade && 'grade'].filter(Boolean);
  textRow([
    ...(specs.length ? [cell('left', 'm', specs)] : []),
    ...(old.showBattery ? [cell('right', 's', ['battery'])] : [])
  ]);
  if (old.showDivider) rows.push({ type: 'divider' });
  if (old.showBarcode) rows.push({ type: 'barcode', showText: old.showCodeText });
  if (old.price !== 'none') textRow([cell('center', 'xl', [old.price])]);
  textRow([
    ...(old.showVersion ? [cell('left', 's', ['version'])] : []),
    ...(old.customText ? [cell('center', 's', ['text'], old.customText)] : []),
    ...(old.showSystem ? [cell('right', 's', ['system'])] : [])
  ]);
  return { layout: 2, paper: '60x40', fontSize: old.fontSize, prefixes, rows };
}

const DEFAULT_LABEL_TEMPLATE = fromLegacy({});

const visibleText = (value, max, min = 0) => typeof value === 'string'
  && value.trim().length >= min && value.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(value);

/** 布局是否完整有效（与服务端校验同一规则，但格子内容允许暂时为空，保存前另行检查）。 */
function validLayout(config) {
  if (!config || config.layout !== 2 || config.paper !== '60x40') return false;
  if (!FONT_OPTIONS.some(option => option.value === config.fontSize)) return false;
  const prefixes = config.prefixes;
  if (!prefixes || typeof prefixes !== 'object' || PREFIX_KEYS.some(key => !visibleText(prefixes[key], LIMITS.prefix))) return false;
  if (!Array.isArray(config.rows) || config.rows.length > LIMITS.rows) return false;
  if (config.rows.filter(row => row && row.type === 'barcode').length > 1) return false;
  return config.rows.every((row) => {
    if (!row || typeof row !== 'object') return false;
    if (row.type === 'divider') return true;
    if (row.type === 'barcode') return typeof row.showText === 'boolean';
    if (row.type !== 'text' || !Array.isArray(row.cells) || !row.cells.length || row.cells.length > LIMITS.cells) return false;
    const aligns = row.cells.map(cell => cell && cell.align);
    if (new Set(aligns).size !== aligns.length) return false;
    return row.cells.every(cell => ALIGN_OPTIONS.some(option => option.value === cell.align)
      && SIZE_OPTIONS.some(option => option.value === cell.size)
      && Array.isArray(cell.fields) && cell.fields.length <= LIMITS.fields
      && new Set(cell.fields).size === cell.fields.length && cell.fields.every(key => FIELD_KEYS.includes(key))
      && visibleText(cell.text, LIMITS.text));
  });
}

/** 服务端未保存过（{}）用默认布局；旧版开关式样式转换为布局；损坏的数据回到默认。 */
function mergeLabelTemplate(config) {
  if (!config || typeof config !== 'object' || !Object.keys(config).length) return clone(DEFAULT_LABEL_TEMPLATE);
  if (config.layout === undefined) return fromLegacy(config);
  const upgraded = { ...config, prefixes: { ...DEFAULT_PREFIXES, ...config.prefixes } };
  return validLayout(upgraded) ? clone(upgraded) : clone(DEFAULT_LABEL_TEMPLATE);
}

/** 保存前检查：返回错误提示，没有问题返回空字符串；同时去掉首尾空白。 */
function prepareForSave(config) {
  const next = clone(config);
  for (const key of PREFIX_KEYS) next.prefixes[key] = next.prefixes[key].trim();
  for (let i = 0; i < next.rows.length; i++) {
    const row = next.rows[i];
    if (row.type !== 'text') continue;
    for (const cell of row.cells) {
      cell.text = cell.text.trim();
      if (!cell.fields.length) return { error: `第 ${i + 1} 行有空格子，请选择内容或删除该格` };
      if (cell.fields.includes('text') && !cell.text) return { error: `第 ${i + 1} 行的自定义文字还没填写` };
      if (!cell.fields.includes('text')) cell.text = '';
    }
  }
  if (!next.rows.length || next.rows.every(r=>r.type==='divider')) return { error:'请至少添加一行文字或条形码' };
  if (!validLayout(next)) return { error:'请检查文字长度、位置和字段' };
  return { config: next };
}

module.exports = {
  FIELDS, FIELD_KEYS, PREFIX_KEYS, DEFAULT_PREFIXES, SIZE_OPTIONS, ALIGN_OPTIONS, FONT_OPTIONS, ROW_TYPES, LIMITS,
  DEFAULT_LABEL_TEMPLATE, fromLegacy, validLayout, mergeLabelTemplate, prepareForSave
};
