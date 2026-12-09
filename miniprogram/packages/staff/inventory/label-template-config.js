/**
 * 设备标签样式（自由摆放版）：60 × 40 毫米标签上放若干元素，坐标单位为毫米，左上角为原点。
 *   文字：{ id, kind: 'text', x, y, w, size, align, bold, fields, text }
 *         x/y 为文字框左上角，w 为框宽（超出加省略号），size 为字高（毫米），align 为框内对齐；
 *         fields 按顺序拼接内容，text 为自定义文字。框高 = size × 1.3，基线在 y + size × 1.05。
 *   条形码：{ id, kind: 'barcode', y, h, showText }，水平居中（保证两侧静区），号码印在条码下方 3 毫米内。
 *   横线：{ id, kind: 'line', x, y, w }，线宽 0.35 毫米。
 * 字段与校验规则和服务端 cloudfunctions/common/label-template.js 一致。
 * 旧版开关式样式（没有 layout 字段）读取时换算为等效坐标，打印效果不变。
 */

const PAPER = { w: 60, h: 40, margin: 2.5 };

/** 可放进文字框的内容，按选择面板的顺序排列。prefix 表示可设置前缀（如“店保:30天”）。 */
const FIELDS = [
  { key: 'model', label: '型号' },
  { key: 'capacity', label: '内存+容量' },
  { key: 'color', label: '颜色' },
  { key: 'grade', label: '成色' },
  { key: 'battery', label: '电池健康', prefix: true },
  { key: 'warranty', label: '店保', prefix: true },
  { key: 'wholesale', label: '批发价', prefix: true },
  { key: 'retail', label: '零售价', prefix: true },
  { key: 'version', label: '版本型号' },
  { key: 'system', label: '系统版本', prefix: true },
  { key: 'brand', label: '店铺名称' },
  { key: 'text', label: '自定义文字' }
];
const FIELD_KEYS = FIELDS.map(field => field.key);
const PREFIX_KEYS = FIELDS.filter(field => field.prefix).map(field => field.key);
const DEFAULT_PREFIXES = { battery: '电池', warranty: '店保', wholesale: '批发价', retail: '零售价', system: '版本' };
const ALIGN_OPTIONS = [
  { value: 'left', label: '靠左' },
  { value: 'center', label: '居中' },
  { value: 'right', label: '靠右' }
];
const LIMITS = {
  items: 20, fields: 4, prefix: 6, text: 16,
  size: [2, 8], width: 4, barcodeHeight: [4, 15], codeText: 3, line: 0.35
};

const clone = value => JSON.parse(JSON.stringify(value));
const round = value => Math.round(value * 100) / 100;
const textHeight = size => size * 1.3;
const textBaseline = (y, size) => y + size * 1.05;

/** 元素占用的高度（毫米），用于边界检查和编辑框。 */
function itemHeight(item) {
  if (item.kind === 'text') return textHeight(item.size);
  if (item.kind === 'barcode') return item.h + (item.showText ? LIMITS.codeText : 0);
  return LIMITS.line;
}

/** 把元素收回标签范围内（不改变宽度、字号以外的设置）。 */
function clampItem(item) {
  const next = { ...item };
  if (next.kind !== 'barcode') {
    next.w = round(Math.min(PAPER.w, Math.max(LIMITS.width, next.w)));
    next.x = round(Math.min(PAPER.w - next.w, Math.max(0, next.x)));
  }
  if (next.kind === 'text') next.size = round(Math.min(LIMITS.size[1], Math.max(LIMITS.size[0], next.size)));
  if (next.kind === 'barcode') next.h = round(Math.min(LIMITS.barcodeHeight[1], Math.max(LIMITS.barcodeHeight[0], next.h)));
  next.y = round(Math.min(PAPER.h - itemHeight(next), Math.max(0, next.y)));
  return next;
}

/** 旧版开关式样式的默认值，只用于换算历史数据。 */
const LEGACY_DEFAULTS = {
  showBrand: false, showModel: true, showWarranty: true, showCapacity: true, showColor: true, showBattery: true,
  showGrade: false, showDivider: true, showBarcode: true, showCodeText: true, price: 'wholesale', priceLabel: '批发价',
  showVersion: true, showSystem: true, systemLabel: '版本', customText: '', fontSize: 'standard'
};
const LEGACY_SCALE = { small: 0.9, standard: 1, large: 1.12 };

/**
 * 旧版固定版式 → 坐标：按旧排版算法（逐行累加、条码填满剩余、整体垂直居中）求出各元素位置。
 * 店名 / 型号 + 店保 / 规格 + 电池 / 分隔线 / 条码 / 价格 / 版本 + 自定义 + 系统。
 */
function fromLegacy(input) {
  const old = { ...LEGACY_DEFAULTS };
  for (const key of Object.keys(LEGACY_DEFAULTS)) {
    if (input && typeof input[key] === typeof LEGACY_DEFAULTS[key]) old[key] = input[key];
  }
  const k = LEGACY_SCALE[old.fontSize] || 1;
  const prefixes = { ...DEFAULT_PREFIXES, system: old.systemLabel || DEFAULT_PREFIXES.system };
  if (old.price !== 'none' && old.priceLabel) prefixes[old.price] = old.priceLabel;
  const width = PAPER.w - PAPER.margin * 2;
  const third = width / 3 - 0.6;
  const items = [];
  let y = 2;
  let seq = 0;
  const id = () => 'i' + (++seq);
  // 一行最多左中右三格：三格各占三分之一，单格占满整行。
  const row = (height, cells) => {
    const present = cells.filter(Boolean);
    if (!present.length) return;
    const baseline = y + height * 0.82;
    for (const cell of present) {
      let x = PAPER.margin;
      let w = width;
      if (present.length === 3) {
        w = third;
        x = cell.align === 'left' ? PAPER.margin : cell.align === 'center' ? PAPER.w / 2 - third / 2 : PAPER.w - PAPER.margin - third;
      } else if (present.length === 2) {
        const hasCenter = present.some(c => c.align === 'center');
        // 旧版左格按右格实际宽度伸缩；这里左框 38 毫米、右框占半行靠右，短的右侧文字不会与左侧重叠。
        w = hasCenter ? third : cell.align === 'right' ? width / 2 : 38;
        x = cell.align === 'left' ? PAPER.margin : cell.align === 'center' ? PAPER.w / 2 - w / 2 : PAPER.w - PAPER.margin - w;
      }
      items.push({ id: id(), kind: 'text', x, y: baseline - cell.size * 1.05, w, size: cell.size, align: cell.align, bold: true, fields: cell.fields, text: cell.text || '' });
    }
    y += height;
  };
  const cell = (align, size, fields, text) => ({ align, size: size * k, fields, text });

  if (old.showBrand) row(3.2 * k, [cell('left', 2.6, ['brand'])]);
  row(5 * k, [old.showModel && cell('left', 4.1, ['model']), old.showWarranty && cell('right', 3, ['warranty'])]);
  const specs = [old.showCapacity && 'capacity', old.showColor && 'color', old.showGrade && 'grade'].filter(Boolean);
  row(4.4 * k, [specs.length && cell('left', 3.2, specs), old.showBattery && cell('right', 3, ['battery'])]);
  if (old.showDivider && y > 2) {
    y += 0.5;
    items.push({ id: id(), kind: 'line', x: PAPER.margin, y, w: width });
    y += 0.8;
  }
  const codeH = old.showBarcode && old.showCodeText ? LIMITS.codeText : 0;
  const priceH = old.price !== 'none' ? 6.6 * k : 0;
  const bottomH = old.showVersion || old.showSystem || old.customText ? 4 * k : 0;
  const rest = PAPER.h - 1.4 - y - codeH - priceH - bottomH;
  if (old.showBarcode) {
    const h = Math.max(LIMITS.barcodeHeight[0], Math.min(9, rest - 0.6));
    items.push({ id: id(), kind: 'barcode', y: y + 0.3, h, showText: old.showCodeText });
    y += h + 0.6 + codeH;
  } else {
    y += Math.max(0, Math.min(rest, 3));
  }
  if (old.price !== 'none') row(priceH, [cell('center', 5.4, [old.price])]);
  row(4 * k, [
    old.showVersion && cell('left', 3, ['version']),
    old.customText && cell('center', 3, ['text'], old.customText),
    old.showSystem && cell('right', 3, ['system'])
  ]);
  // 旧版把剩余空间上下均分，内容整体垂直居中。
  const shift = Math.max(0, (PAPER.h - 1.4 - y) / 2);
  return {
    layout: 3, paper: '60x40', prefixes,
    items: items.map(item => clampItem({ ...item, y: item.y + shift }))
  };
}

const DEFAULT_LABEL_TEMPLATE = fromLegacy({});

const visibleText = (value, max) => typeof value === 'string'
  && value.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const num = value => typeof value === 'number' && Number.isFinite(value);
const EPS = 0.01;

/** 样式是否完整有效（与服务端校验同一规则，但文字框内容允许暂时为空，保存前另行检查）。 */
function validLayout(config) {
  if (!config || config.layout !== 3 || config.paper !== '60x40') return false;
  const prefixes = config.prefixes;
  if (!prefixes || typeof prefixes !== 'object' || PREFIX_KEYS.some(key => !visibleText(prefixes[key], LIMITS.prefix))) return false;
  const items = config.items;
  if (!Array.isArray(items) || items.length > LIMITS.items) return false;
  if (new Set(items.map(item => item && item.id)).size !== items.length) return false;
  if (items.filter(item => item && item.kind === 'barcode').length > 1) return false;
  return items.every((item) => {
    if (!item || typeof item.id !== 'string' || !/^[a-z0-9]{1,12}$/.test(item.id) || !num(item.y) || item.y < 0) return false;
    if (!['text', 'barcode', 'line'].includes(item.kind)) return false;
    if (item.kind === 'barcode') {
      if (typeof item.showText !== 'boolean' || !num(item.h) || item.h < LIMITS.barcodeHeight[0] || item.h > LIMITS.barcodeHeight[1]) return false;
    } else if (!num(item.x) || !num(item.w) || item.x < 0 || item.w < LIMITS.width || item.x + item.w > PAPER.w + EPS) {
      return false;
    }
    if (item.kind === 'text') {
      if (!num(item.size) || item.size < LIMITS.size[0] || item.size > LIMITS.size[1]) return false;
      if (!ALIGN_OPTIONS.some(option => option.value === item.align) || typeof item.bold !== 'boolean') return false;
      if (!Array.isArray(item.fields) || item.fields.length > LIMITS.fields || new Set(item.fields).size !== item.fields.length
        || item.fields.some(key => !FIELD_KEYS.includes(key)) || !visibleText(item.text, LIMITS.text)) return false;
    }
    return item.y + itemHeight(item) <= PAPER.h + EPS;
  });
}

/** 服务端未保存过（{}）用默认样式；旧版开关式样式换算为坐标；损坏或更早的布局数据回到默认。 */
function mergeLabelTemplate(config) {
  if (!config || typeof config !== 'object' || !Object.keys(config).length) return clone(DEFAULT_LABEL_TEMPLATE);
  if (config.layout === undefined) return fromLegacy(config);
  return validLayout(config) ? clone(config) : clone(DEFAULT_LABEL_TEMPLATE);
}

/** 保存前检查：返回 { config } 或 { error }；同时去掉首尾空白、坐标保留两位小数。 */
function prepareForSave(config) {
  const next = clone(config);
  for (const key of PREFIX_KEYS) next.prefixes[key] = next.prefixes[key].trim();
  if (!next.items.length) return { error: '标签上还没有任何元素' };
  next.items = next.items.map(clampItem);
  for (const item of next.items) {
    if (item.kind !== 'text') continue;
    item.text = item.text.trim();
    if (!item.fields.length) return { error: '有文字框还没选内容，请选择内容或删除' };
    if (item.fields.includes('text') && !item.text) return { error: '有文字框的自定义文字还没填写' };
    if (!item.fields.includes('text')) item.text = '';
  }
  return { config: next };
}

/** 新元素的标识：同一样式内不重复即可。 */
function newItemId(items) {
  let n = items.length + 1;
  while (items.some(item => item.id === 'n' + n)) n++;
  return 'n' + n;
}

module.exports = {
  PAPER, FIELDS, FIELD_KEYS, PREFIX_KEYS, DEFAULT_PREFIXES, ALIGN_OPTIONS, LIMITS,
  DEFAULT_LABEL_TEMPLATE, textHeight, textBaseline, itemHeight, clampItem, fromLegacy, validLayout,
  mergeLabelTemplate, prepareForSave, newItemId
};
