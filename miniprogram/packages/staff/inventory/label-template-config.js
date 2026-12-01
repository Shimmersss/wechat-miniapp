/** 设备标签样式：默认值与服务端 cloudfunctions/common/label-template.js 的校验字段一致。 */
const DEFAULT_LABEL_TEMPLATE = {
  paper: '60x40',
  showBrand: false,
  showModel: true,
  showWarranty: true,
  showCapacity: true,
  showColor: true,
  showBattery: true,
  showGrade: false,
  showDivider: true,
  showBarcode: true,
  showCodeText: true,
  price: 'wholesale',
  priceLabel: '批发价',
  showVersion: true,
  showSystem: true,
  systemLabel: '版本',
  customText: '',
  fontSize: 'standard'
};

/** 「标签内容」页的开关，按标签上从上到下的位置排列。 */
const CONTENT_TOGGLES = [
  { key: 'showModel', label: '型号' },
  { key: 'showWarranty', label: '店保' },
  { key: 'showCapacity', label: '内存 + 容量' },
  { key: 'showColor', label: '颜色' },
  { key: 'showGrade', label: '成色' },
  { key: 'showBattery', label: '电池健康' },
  { key: 'showBarcode', label: '条形码' },
  { key: 'showCodeText', label: '条码号码' },
  { key: 'showVersion', label: '版本型号（国行等）' },
  { key: 'showSystem', label: '系统版本' }
];

const PRICE_OPTIONS = [
  { value: 'wholesale', label: '批发价', defaultLabel: '批发价' },
  { value: 'retail', label: '零售价', defaultLabel: '零售价' },
  { value: 'none', label: '不显示' }
];

const FONT_OPTIONS = [
  { value: 'small', label: '小' },
  { value: 'standard', label: '标准' },
  { value: 'large', label: '大' }
];

const TEXT_LIMITS = { priceLabel: 6, systemLabel: 4, customText: 12 };

/** 服务端未保存过（{}）或缺少新字段时按默认值补齐，只保留已知字段。 */
function mergeLabelTemplate(config) {
  const merged = { ...DEFAULT_LABEL_TEMPLATE };
  if (!config || typeof config !== 'object') return merged;
  for (const key of Object.keys(DEFAULT_LABEL_TEMPLATE)) {
    if (typeof config[key] === typeof DEFAULT_LABEL_TEMPLATE[key]) merged[key] = config[key];
  }
  return merged;
}

module.exports = { DEFAULT_LABEL_TEMPLATE, CONTENT_TOGGLES, PRICE_OPTIONS, FONT_OPTIONS, TEXT_LIMITS, mergeLabelTemplate };
