/** 详情、收藏和对比共用公开字段文案，不从库存资料推断未填写的状态。 */
const present = v => v !== undefined && v !== null && String(v).trim() !== '';
const labels = {
  grade: '成色', battery: '电池健康', storage: '存储容量', ram: '运行内存', color: '机身颜色',
  version: '版本', warrantyDays: '店铺质保', warrantyUntil: '官保到期', repairNote: '拆修说明',
  repairStatus: '拆修情况', activation: '激活状态', networkLock: '网络锁', idLock: 'ID 锁'
};

function display(key, value) {
  if (!present(value)) return '';
  if (key === 'battery') return String(value).trim().replace(/[%％]$/, '') + '%';
  if (key === 'warrantyDays') return Number(value) === 0 ? '无店保' : value + ' 天';
  if (key === 'warrantyUntil') return String(value).slice(0, 10);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) return value.filter(v => typeof v !== 'object').join('、');
  return typeof value === 'object' ? '' : String(value);
}

function productInfo(unit) {
  const info = [];
  const photos = [];
  const shown = new Set(['publicImages', 'shopWarranty']);
  function add(key, label, fieldValue) {
    if (!key || shown.has(key)) return;
    const value = display(key, fieldValue);
    if (!value) return;
    info.push({ key, label: labels[key] || label, value });
    shown.add(key);
  }
  ['grade', 'battery', 'storage', 'ram', 'color', 'version', 'warrantyDays'].forEach(key => add(key, key, unit[key]));
  for (const f of unit.publicFields || []) {
    if (shown.has(f.key)) continue;
    if (f.type === 'image') {
      const items = Array.isArray(f.value) ? f.value.filter(v => v?.url) : [];
      if (items.length) photos.push({ key: f.key, label: f.label, urls: items.map(v => v.url),
        previews: items.map(v => v.preview || v.url) });
    } else add(f.key, f.label, f.value);
  }
  const keys = ['grade', 'battery', 'repairStatus', 'warrantyDays'];
  const metrics = keys.map(k => info.find(f => f.key === k)).filter(Boolean);
  const specs = info.filter(f => !keys.includes(f.key) && !['version', 'storage', 'ram', 'color'].includes(f.key));
  return {
    subtitle: [unit.version, unit.storage, unit.ram && '运行内存 ' + unit.ram, unit.color].filter(present).join(' · '),
    info, metrics, specs, photos
  };
}

module.exports = { productInfo, display };
