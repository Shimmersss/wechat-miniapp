/** 设备标签样式校验：只接受完整、已知的字段，保存前规范化。默认值与小程序 label-template-config.js 一致。 */
const { fail } = require('./gateway');

const BOOLEAN_KEYS = [
  'showBrand', 'showModel', 'showWarranty', 'showCapacity', 'showColor', 'showBattery',
  'showGrade', 'showDivider', 'showBarcode', 'showCodeText', 'showVersion', 'showSystem'
];
const TEXT_KEYS = { priceLabel: [1, 6], systemLabel: [1, 4], customText: [0, 12] };
const CHOICES = { paper: ['60x40'], price: ['wholesale', 'retail', 'none'], fontSize: ['small', 'standard', 'large'] };

function normalizeLabelTemplate(input) {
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

module.exports = { normalizeLabelTemplate };
