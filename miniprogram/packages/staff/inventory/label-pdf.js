const patterns = require('./vendor/jsbarcode-code128');
const { encodeDeviceLabel } = require('../../../utils/device-label-code');
const { money } = require('../../../utils/format');
const { SIZE_OPTIONS } = require('./label-template-config');

// 60 × 40 毫米标签，按 203 DPI 热敏标签机出图：文字为 12 像素/毫米位图，条形码为对齐打印点的矢量。
const W = 60;
const H = 40;
const PX = 12;
const WIDTH = W * PX;
const HEIGHT = H * PX;
const DOT = 25.4 / 203;
const MARGIN = 2.5;
const BATCH_LIMIT = 50;
const FONT_SCALE = { small: 0.9, standard: 1, large: 1.12 };

/** Code 128：纯数字用 C 集（奇数位最后一位切 B 集），其余用 B 集。 */
function code128(value) {
  const text = String(value);
  if (!/^[\x20-\x7e]{1,48}$/.test(text)) throw new Error('条形码内容无效');
  let symbols;
  if (/^\d{2,}$/.test(text)) {
    const even = text.length - text.length % 2;
    symbols = [105, ...text.slice(0, even).match(/\d{2}/g).map(Number)];
    if (even < text.length) symbols.push(100, text.charCodeAt(even) - 32);
  } else {
    symbols = [104, ...Array.from(text, char => char.charCodeAt(0) - 32)];
  }
  const checksum = symbols.reduce((sum, symbol, i) => sum + symbol * (i || 1), 0) % 103;
  const bits = [...symbols, checksum, 106].map(symbol => String(patterns[symbol])).join('');
  const bars = Array.from(bits.matchAll(/1+/g), match => [match.index, match[0].length]);
  return { bars, modules: bits.length };
}

/** 条码优先编码完整 IMEI；没有 IMEI 或无权查看完整串码时编码内部设备编号，收银和盘点都能识别。 */
function labelBarcode(label) {
  const imei = String(label?.imei1 || '');
  if (/^\d{15}$/.test(imei)) return { value: imei, text: imei };
  const id = String(label?.qrcodeText || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || id !== String(label.unitId)) {
    throw new Error('设备标签缺少有效的扫码编号');
  }
  return { value: encodeDeviceLabel(id), text: label.imeiMasked || label.serialMasked || '' };
}

/** 每个模块取整数个打印点（最多 4 点），两侧至少留 10 个模块空白，起点对齐点阵。 */
function placeBarcode(code, top, height) {
  let dots = 4;
  while (dots > 0 && (code.modules + 20) * dots * DOT > W) dots--;
  if (!dots) throw new Error('条形码超出标签宽度');
  const left = Math.round((W - code.modules * dots * DOT) / 2 / DOT) * DOT;
  return { ...code, dots, x: left, y: top, h: height };
}

function plainText(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** 一格内容：按格子里的顺序拼接字段，字段之间空两格。 */
function cellText(label, cell, config, brandName, today) {
  const prefixed = (key, value) => (config.prefixes[key] ? `${config.prefixes[key]}:${value}` : value);
  const parts = cell.fields.map((key) => {
    switch (key) {
      case 'brand': return plainText(brandName);
      case 'model': return plainText(label.name);
      case 'capacity': return [plainText(label.ram), plainText(label.storage)].filter(Boolean).join('+');
      case 'color': return plainText(label.color);
      case 'grade': return plainText(label.grade);
      case 'version': return plainText(label.version);
      case 'text': return plainText(cell.text);
      case 'battery': {
        const value = plainText(label.battery).replace(/%$/, '');
        return value ? prefixed('battery', value + '%') : '';
      }
      case 'warranty':
      case 'officialWarranty':
      case 'shopWarranty': {
        const until = plainText(label.warrantyUntil);
        const days = plainText(label.shopWarranty);
        const official = /^\d{4}-\d{2}-\d{2}$/.test(until) ? prefixed('officialWarranty', until) : '';
        const shop = Number(days) > 0 ? prefixed('warranty', days + '天') : '';
        if (key === 'officialWarranty') return official;
        if (key === 'shopWarranty') return shop;
        return official && until >= today ? official : shop;
      }
      case 'officialWarrantyDays': {
        const until = plainText(label.warrantyUntil);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || until < today) return '';
        // 先确定北京时间的日期，再按 UTC 日历日相减，避免时区和时分秒影响天数。
        const expiry = new Date(until + 'T00:00:00Z');
        if (!Number.isFinite(expiry.getTime()) || expiry.toISOString().slice(0, 10) !== until) return '';
        const remaining = (expiry.getTime() - Date.parse(today + 'T00:00:00Z')) / 86400000;
        return prefixed('officialWarranty', remaining + '天');
      }
      case 'condition': return { new: '全新', used: '二手' }[label.condition] || '';
      case 'activation':
      case 'networkLock':
      case 'repairStatus': return plainText(label[key]);
      case 'system': {
        const value = plainText(label.system);
        return value ? prefixed('system', value) : '';
      }
      case 'wholesale':
      case 'retail': {
        const amount = label[key];
        if (amount === undefined && key === 'wholesale') throw new Error('当前账号无权查看批发价，不能按此样式打印');
        const value = '¥' + (amount === null || amount === undefined ? '—' : money(amount).replace(/,/g, ''));
        return config.prefixes[key] ? `${config.prefixes[key]}: ${value}` : value;
      }
      default: return '';
    }
  });
  return parts.filter(Boolean).join('  ');
}

/** 在 720 × 480 画布上按布局从上到下排版文字与分隔线，返回条形码位置（毫米，左上为原点）。 */
function layoutLabel(ctx, label, config, brandName) {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const k = FONT_SCALE[config.fontSize] || 1;
  const sizes = Object.fromEntries(SIZE_OPTIONS.map(option => [option.value, option]));
  const right = W - MARGIN;
  const width = W - MARGIN * 2;
  const ops = [];
  let y = 2;
  const font = (size, bold) => `${bold ? 'bold ' : ''}${Math.round(size * PX)}px sans-serif`;
  const measure = (text, size, bold) => {
    ctx.font = font(size, bold);
    return ctx.measureText(text).width / PX;
  };
  const fit = (text, size, bold, max) => {
    const chars = Array.from(text);
    let line = text;
    while (chars.length && measure(line, size, bold) > max) {
      chars.pop();
      line = chars.join('') + '…';
    }
    return line;
  };
  // 一行左、中、右三格，按同一基线对齐。三格都有时各占三分之一；只有左右时左格用右格剩余宽度。
  const row = (height, cells) => {
    const baseline = y + height * 0.82;
    const has = cell => cell && cell.text;
    const third = width / 3 - 0.6;
    const center = has(cells.center) ? cells.center : null;
    const sides = has(cells.left) || has(cells.right);
    let rightWidth = 0;
    if (has(cells.right)) {
      const max = center ? third : (has(cells.left) ? width / 2 : width);
      rightWidth = Math.min(measure(cells.right.text, cells.right.size, cells.right.bold), max);
      ops.push({ ...cells.right, x: right, baseline, align: 'right', max });
    }
    if (center) ops.push({ ...center, x: W / 2, baseline, align: 'center', max: sides ? third : width });
    if (has(cells.left)) {
      const max = center ? third : width - (rightWidth ? rightWidth + 1.2 : 0);
      ops.push({ ...cells.left, x: MARGIN, baseline, align: 'left', max });
    }
    y += height;
  };

  // 先算出每行实际内容：没有内容的文字行不占位，分隔线只出现在两段内容之间。
  const blocks = [];
  let barcodeInfo = null;
  for (const item of config.rows) {
    if (item.type === 'text') {
      const cells = {};
      let height = 0;
      for (const cell of item.cells) {
        const text = cellText(label, cell, config, brandName, today);
        if (!text) continue;
        const size = sizes[cell.size] || sizes.m;
        cells[cell.align] = { text, size: size.font * k, bold: true };
        height = Math.max(height, size.height * k);
      }
      if (height) blocks.push({ type: 'text', cells, height });
    } else if (item.type === 'divider') {
      if (blocks.length && blocks[blocks.length - 1].type !== 'divider') blocks.push({ type: 'divider', height: 1.3 });
    } else if (item.type === 'barcode' && !barcodeInfo) {
      barcodeInfo = labelBarcode(label);
      blocks.push({ type: 'barcode', codeTextHeight: item.showText && barcodeInfo.text ? 3 : 0, text: barcodeInfo.text });
    }
  }
  while (blocks.length && blocks[blocks.length - 1].type === 'divider') blocks.pop();

  const fixed = blocks.reduce((sum, block) => sum + (block.type === 'barcode' ? block.codeTextHeight + 0.6 : block.height), 0);
  const rest = H - 1.4 - y - fixed;
  const lines = [];
  let barcode = null;
  if (barcodeInfo && Math.min(9, rest) < 5) throw new Error('标签内容太多，请减少行数、内容或调小字号');
  if (!barcodeInfo && rest < 0) throw new Error('标签内容太多，请减少行数、内容或调小字号');
  for (const block of blocks) {
    if (block.type === 'text') {
      row(block.height, block.cells);
    } else if (block.type === 'divider') {
      lines.push({ y: y + 0.5, height: 0.35 });
      y += block.height;
    } else {
      const height = Math.min(9, rest);
      barcode = placeBarcode(code128(barcodeInfo.value), y + 0.3, height);
      y += height + 0.6;
      if (block.codeTextHeight) row(block.codeTextHeight, { center: { text: block.text, size: 2.5, bold: false } });
    }
  }

  // 剩余空间上下均分，内容整体垂直居中。
  const shift = Math.max(0, (H - 1.4 - y) / 2);
  ops.forEach(op => { op.baseline += shift; });
  lines.forEach(line => { line.y += shift; });
  if (barcode) barcode.y += shift;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  for (const op of ops) {
    const text = fit(op.text, op.size, op.bold, op.max);
    ctx.font = font(op.size, op.bold);
    ctx.textAlign = op.align;
    ctx.fillText(text, op.x * PX, op.baseline * PX);
  }
  ctx.textAlign = 'left';
  for (const line of lines) ctx.fillRect(MARGIN * PX, line.y * PX, width * PX, line.height * PX);
  return barcode;
}

/** 预览：同一排版加位图条形码，返回 PNG 数据地址。 */
function renderLabelPreview(label, config, brandName) {
  if (!wx.createOffscreenCanvas) throw new Error('请更新微信后预览标签');
  const canvas = wx.createOffscreenCanvas({ type: '2d', width: WIDTH, height: HEIGHT });
  const ctx = canvas.getContext('2d');
  const barcode = layoutLabel(ctx, label, config, brandName);
  if (barcode) {
    const module = barcode.dots * DOT;
    ctx.fillStyle = '#000';
    for (const [x, w] of barcode.bars) {
      ctx.fillRect((barcode.x + x * module) * PX, barcode.y * PX, w * module * PX, barcode.h * PX);
    }
  }
  return canvas.toDataURL('image/png');
}

function ascii(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 127) throw new Error('PDF 内容编码无效');
    bytes[i] = code;
  }
  return bytes;
}

/** items: [{ jpeg: Uint8Array, barcode }] → 每张标签一页的二进制 PDF；JPEG 原样嵌入，条形码为矢量。 */
function makePdf(items) {
  if (!items.length) throw new Error('请先选择设备');
  const pt = mm => (mm * 72 / 25.4).toFixed(3);
  const objects = [
    ascii('<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>'),
    ascii(`<< /Type /Pages /Kids [${items.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${items.length} >>`)
  ];
  items.forEach(({ jpeg, barcode }, i) => {
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('标签图像导出失败');
    let content = `q ${pt(W)} 0 0 ${pt(H)} 0 0 cm /L Do Q\n`;
    if (barcode) {
      const module = barcode.dots * DOT;
      const bottom = H - barcode.y - barcode.h;
      content += '0 g\n' + barcode.bars.map(([x, w]) =>
        `${pt(barcode.x + x * module)} ${pt(bottom)} ${pt(w * module)} ${pt(barcode.h)} re`).join('\n') + '\nf\n';
    }
    const id = 3 + i * 3;
    objects.push(ascii(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pt(W)} ${pt(H)}] /Resources << /XObject << /L ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`));
    objects.push(ascii(`<< /Length ${content.length} >>\nstream\n${content}endstream`));
    objects.push([
      ascii(`<< /Type /XObject /Subtype /Image /Width ${WIDTH} /Height ${HEIGHT} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),
      jpeg,
      ascii('\nendstream')
    ]);
  });
  const parts = [ascii('%PDF-1.4\n'), new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])];
  let size = parts[0].length + parts[1].length;
  const push = part => { parts.push(part); size += part.length; };
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(size);
    push(ascii(`${index + 1} 0 obj\n`));
    (Array.isArray(body) ? body : [body]).forEach(push);
    push(ascii('\nendobj\n'));
  });
  const startxref = size;
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) tail += `${String(offset).padStart(10, '0')} 00000 n \n`;
  push(ascii(tail + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`));
  const pdf = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { pdf.set(part, at); at += part.length; }
  return pdf;
}

/** 按全店标签样式把多台设备合成一个 PDF；onProgress(done, total) 用于显示进度。 */
async function writeLabelsPdf(labels, brandName, config, { fileName = '设备标签', onProgress } = {}) {
  if (!wx.createOffscreenCanvas) throw new Error('请更新微信后导出 PDF');
  if (!labels.length) throw new Error('请先选择设备');
  if (labels.length > BATCH_LIMIT) throw new Error(`一次最多导出 ${BATCH_LIMIT} 张标签`);
  const canvas = wx.createOffscreenCanvas({ type: '2d', width: WIDTH, height: HEIGHT });
  const ctx = canvas.getContext('2d');
  const items = [];
  for (let i = 0; i < labels.length; i++) {
    const barcode = layoutLabel(ctx, labels[i], config, brandName);
    const jpeg = canvas.toDataURL('image/jpeg', 0.92).match(/^data:image\/jpeg;base64,(.+)$/)?.[1];
    if (!jpeg) throw new Error('标签图像导出失败');
    items.push({ jpeg: new Uint8Array(wx.base64ToArrayBuffer(jpeg)), barcode });
    if (onProgress) onProgress(i + 1, labels.length);
  }
  const filePath = wx.env.USER_DATA_PATH + '/' + fileName + '-60x40.pdf';
  await new Promise((resolve, reject) => wx.getFileSystemManager().writeFile({
    filePath, data: makePdf(items).buffer, success: resolve, fail: reject
  }));
  return filePath;
}

module.exports = { BATCH_LIMIT, code128, labelBarcode, cellText, layoutLabel, renderLabelPreview, makePdf, writeLabelsPdf };
