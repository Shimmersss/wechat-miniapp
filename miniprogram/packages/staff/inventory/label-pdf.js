const patterns = require('./vendor/jsbarcode-code128');
const { encodeDeviceLabel } = require('../../../utils/device-label-code');
const { money } = require('../../../utils/format');
const { LIMITS, textBaseline } = require('./label-template-config');

// 60 × 40 毫米标签，按 203 DPI 热敏标签机出图：文字为 12 像素/毫米位图，条形码为对齐打印点的矢量。
const W = 60;
const H = 40;
const PX = 12;
const WIDTH = W * PX;
const HEIGHT = H * PX;
const DOT = 25.4 / 203;
const MARGIN = 2.5;
const BATCH_LIMIT = 50;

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
function cellText(label, cell, config, brandName) {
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
      case 'warranty': {
        const value = plainText(label.shopWarranty);
        return value ? prefixed('warranty', value + '天') : '';
      }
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

/** 在 720 × 480 画布上按各元素坐标绘制文字与横线，返回条形码位置（毫米，左上为原点）。 */
function layoutLabel(ctx, label, config, brandName) {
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
  const ops = [];
  const lines = [];
  let barcode = null;
  for (const item of config.items) {
    if (item.kind === 'text') {
      const text = cellText(label, item, config, brandName);
      if (!text) continue;
      const x = item.align === 'left' ? item.x : item.align === 'center' ? item.x + item.w / 2 : item.x + item.w;
      ops.push({ text, size: item.size, bold: item.bold, x, baseline: textBaseline(item.y, item.size), align: item.align, max: item.w });
    } else if (item.kind === 'line') {
      lines.push(item);
    } else if (item.kind === 'barcode' && !barcode) {
      const info = labelBarcode(label);
      barcode = placeBarcode(code128(info.value), item.y, item.h);
      if (item.showText && info.text) {
        ops.push({ text: info.text, size: 2.5, bold: false, x: W / 2, baseline: item.y + item.h + 2.76, align: 'center', max: W - MARGIN * 2 });
      }
    }
  }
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
  for (const line of lines) ctx.fillRect(line.x * PX, line.y * PX, line.w * PX, LIMITS.line * PX);
  return barcode;
}

/** 条形码在标签上的水平范围（毫米），编辑页画拖动框用；无法生成时按 45 毫米居中估算。 */
function barcodeSpan(label) {
  try {
    const code = placeBarcode(code128(labelBarcode(label).value), 0, 1);
    return { x: code.x, w: code.modules * code.dots * DOT };
  } catch (_) {
    return { x: (W - 45) / 2, w: 45 };
  }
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

module.exports = { BATCH_LIMIT, code128, labelBarcode, barcodeSpan, cellText, layoutLabel, renderLabelPreview, makePdf, writeLabelsPdf };
