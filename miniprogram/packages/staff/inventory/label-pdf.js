const { imagePdf } = require('../print-pdf');
const patterns = require('./vendor/jsbarcode-code128');
const { encodeDeviceLabel } = require('../../../utils/device-label-code');
const { money } = require('../../../utils/format');
const { SIZE_OPTIONS } = require('./label-template-config');

// 60 × 40 毫米标签，按 203 / 300 DPI 热敏标签机出图：文字为 12 像素/毫米位图，条形码为对齐打印点的矢量。
const W = 60;
const H = 40;
const PX = 12;
const WIDTH = W * PX;
const HEIGHT = H * PX;
function dotSize(dpi = 203) {
  if (![203,300].includes(dpi)) throw new Error('请选择 203 或 300 DPI');
  return 25.4 / dpi;
}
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
function placeBarcode(code, top, height, dpi = 203) {
  const dot = dotSize(dpi);
  let dots = 4;
  while (dots > 0 && (code.modules + 20) * dots * dot > W) dots--;
  if (!dots) throw new Error('条形码超出标签宽度');
  const left = Math.round((W - code.modules * dots * dot) / 2 / dot) * dot;
  return { ...code, dots, dpi, x: left, y: top, h: height };
}

function plainText(value) {
  return value === undefined || value === null ? '' : String(value).replace(/[\r\n\t]+/g,' ').trim();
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
        const validDate = /^\d{4}-\d{2}-\d{2}$/.test(until) && Number.isFinite(Date.parse(until+'T00:00:00Z'))
          && new Date(until+'T00:00:00Z').toISOString().slice(0,10)===until;
        const official = validDate ? prefixed('officialWarranty', until) : '';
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
        if (amount===null || amount===undefined || !Number.isFinite(Number(amount))) throw new Error('设备价格缺失，请先核对设备资料');
        const value = '¥' + money(amount).replace(/,/g, '');
        return config.prefixes[key] ? `${config.prefixes[key]}: ${value}` : value;
      }
      default: return '';
    }
  });
  return parts.filter(Boolean).join('  ');
}

/** 在 720 × 480 画布上按布局从上到下排版文字与分隔线，返回条形码位置（毫米，左上为原点）。 */
function layoutLabel(ctx, label, config, brandName, options = {}) {
  const today = options.today || new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const k = FONT_SCALE[config.fontSize] || 1;
  const sizes = Object.fromEntries(SIZE_OPTIONS.map(option => [option.value, option]));
  const right = W - MARGIN;
  const width = W - MARGIN * 2;
  const ops = [];
  const boxes = [], warnings = [], reduced = new Set();
  dotSize(options.dpi);
  let y = 2;
  const font = (size, bold) => `${bold ? 'bold ' : ''}${Math.round(size * PX)}px sans-serif`;
  const measure = (text, size, bold) => {
    ctx.font = font(size, bold);
    return ctx.measureText(text).width / PX;
  };
  // 在允许的区域内逐点缩小。金额、号码和保修期限不允许只印出一部分。
  const fit = op => {
    let {text,size} = op;
    const min = Math.min(size,2.25);
    if (measure(text,size,op.bold)>op.max) {
      let px=Math.round(size*PX);
      while (px>Math.ceil(min*PX) && measure(text,px/PX,op.bold)>op.max) px--;
      size=px/PX;
      reduced.add(op.index);
    }
    if (measure(text,size,op.bold)>op.max) {
      if (op.protected) throw new Error('第 '+(op.index+1)+' 行的金额、保修或号码放不下，请单独成行或缩短前缀');
      const chars=Array.from(text);
      let lo=0,hi=chars.length;
      while (lo<hi) {
        const mid=Math.ceil((lo+hi)/2);
        if (measure(chars.slice(0,mid).join('')+'…',size,op.bold)<=op.max) lo=mid;
        else hi=mid-1;
      }
      if (!lo) throw new Error('第 '+(op.index+1)+' 行没有足够空间，请减少字段');
      text=chars.slice(0,lo).join('')+'…';
      warnings.push({index:op.index,align:op.align});
    }
    return {text,size};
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
  for (const [index,item] of config.rows.entries()) {
    if (item.type === 'text') {
      const cells = {};
      let height = 0;
      for (const cell of item.cells) {
        const text = cellText(label, cell, config, brandName, today);
        if (!text) continue;
        const size = sizes[cell.size] || sizes.m;
        const price=cell.fields.some(key=>['wholesale','retail'].includes(key));
        const guarded=price || cell.fields.some(key=>/warranty/i.test(key));
        cells[cell.align] = { text, size: size.font * k, bold: true, index, protected:guarded, private:price };
        height = Math.max(height, size.height * k);
      }
      if (height) blocks.push({ type: 'text', cells, height, index });
    } else if (item.type === 'divider') {
      if (blocks.length && blocks[blocks.length - 1].type !== 'divider') blocks.push({ type: 'divider', height: 1.3, index });
    } else if (item.type === 'barcode' && !barcodeInfo) {
      barcodeInfo = labelBarcode(label);
      blocks.push({ type: 'barcode', index, codeTextHeight: item.showText && barcodeInfo.text ? 3 : 0, text: barcodeInfo.text });
    }
  }
  while (blocks.length && blocks[blocks.length - 1].type === 'divider') blocks.pop();

  if (!blocks.length) throw new Error('这台设备没有可打印内容，请调整样式');
  const fixed = blocks.reduce((sum, block) => sum + (block.type === 'barcode' ? block.codeTextHeight + 0.6 : block.height), 0);
  const rest = H - 1.4 - y - fixed;
  const lines = [];
  let barcode = null;
  if (barcodeInfo && Math.min(9, rest) < 5) throw new Error('标签内容太多，请减少行数、内容或调小字号');
  if (!barcodeInfo && rest < 0) throw new Error('标签内容太多，请减少行数、内容或调小字号');
  for (const block of blocks) {
    const start=y;
    if (block.type === 'text') {
      row(block.height, block.cells);
    } else if (block.type === 'divider') {
      lines.push({ y: y + 0.5, height: 0.35 });
      y += block.height;
    } else {
      const height = Math.min(9, rest);
      barcode = placeBarcode(code128(barcodeInfo.value), y + 0.3, height, options.dpi);
      y += height + 0.6;
      if (block.codeTextHeight) row(block.codeTextHeight, {
        center:{text:block.text,size:2.5,bold:false,private:true,protected:true,index:block.index}
      });
    }
    boxes.push({index:block.index,y:start,h:y-start});
  }

  // 剩余空间上下均分，内容整体垂直居中。
  const shift = Math.max(0, (H - 1.4 - y) / 2);
  ops.forEach(op => { op.baseline += shift; });
  lines.forEach(line => { line.y += shift; });
  if (barcode) barcode.y += shift;
  if (!options.measureOnly) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'alphabetic';
  }
  for (const op of ops) {
    const fitted=fit(op);
    if (options.measureOnly) continue;
    ctx.font = font(fitted.size, op.bold);
    ctx.textAlign = op.align;
    const hide=options.privacy && op.private;
    ctx.fillText(hide?'••••':fitted.text, op.x * PX, op.baseline * PX, op.max * PX);
  }
  if (options.info) Object.assign(options.info,{
    boxes:boxes.map(({index,y,h})=>({index,top:(y+shift)*100/H,height:h*100/H})),
    warnings,reduced:[...reduced],free:Math.round(shift*20)/10,
    dots:barcode?.dots || 0,barcodeHeight:barcode?Math.round(barcode.h*10)/10:0,
    source:barcode?(barcodeInfo.value===String(label.imei1)?'IMEI':'设备编号'):''
  });
  if (options.measureOnly) return barcode;
  ctx.textAlign = 'left';
  for (const line of lines) ctx.fillRect(MARGIN * PX, line.y * PX, width * PX, line.height * PX);
  return barcode;
}

/** 预览：同一排版加位图条形码，返回 PNG 数据地址。 */
function renderLabelPreview(label, config, brandName, options = {}) {
  if (!wx.createOffscreenCanvas) throw new Error('请更新微信后预览标签');
  const canvas = wx.createOffscreenCanvas({ type: '2d', width: WIDTH, height: HEIGHT });
  const ctx = canvas.getContext('2d');
  const barcode = layoutLabel(ctx, label, config, brandName, options);
  if (barcode && options.privacy) {
    ctx.font='bold 32px sans-serif';
    ctx.textAlign='center';
    ctx.fillText('条码已遮挡',WIDTH/2,(barcode.y+barcode.h/2+1)*PX);
  } else if (barcode) {
    const module = barcode.dots * dotSize(barcode.dpi);
    ctx.fillStyle = '#000';
    for (const [x, w] of barcode.bars) {
      ctx.fillRect((barcode.x + x * module) * PX, barcode.y * PX, w * module * PX, barcode.h * PX);
    }
  }
  return canvas.toDataURL('image/png');
}

/** items: [{ jpeg: Uint8Array, barcode }] → 每张标签一页的二进制 PDF；JPEG 原样嵌入，条形码为矢量。 */
function makePdf(items) {
  if (!items.length) throw new Error('请先选择设备');
  const pt = mm => (mm * 72 / 25.4).toFixed(5);
  return imagePdf(items.map(({ jpeg, barcode }) => {
    let overlay = '';
    if (barcode) {
      const module = barcode.dots * dotSize(barcode.dpi);
      // 部分无抗锯齿的驱动会把相交的整列涂黑，坐标舍入会吞掉单点白缝。
      // 每侧退入 0.02 个打印点，保留原点阵宽度，避免触碰相邻列。
      const inset = dotSize(barcode.dpi) * 0.02;
      const bottom = H - barcode.y - barcode.h;
      overlay = '0 g\n' + barcode.bars.map(([x, w]) =>
        `${pt(barcode.x + x * module + inset)} ${pt(bottom)} ${pt(w * module - inset * 2)} ${pt(barcode.h)} re`).join('\n') + '\nf\n';
    }
    return { jpeg, width: W, height: H, pixels: { width: WIDTH, height: HEIGHT }, overlay };
  }));
}

/** 按全店标签样式把多台设备合成一个 PDF；onProgress(done, total) 用于显示进度。 */
async function writeLabelsPdf(labels, brandName, config, { fileName = '设备标签', onProgress, dpi = 203, today, shouldStop } = {}) {
  if (!wx.createOffscreenCanvas) throw new Error('请更新微信后导出 PDF');
  if (!labels.length) throw new Error('请先选择设备');
  if (labels.length > BATCH_LIMIT) throw new Error(`一次最多导出 ${BATCH_LIMIT} 张标签`);
  const canvas = wx.createOffscreenCanvas({ type: '2d', width: WIDTH, height: HEIGHT });
  const ctx = canvas.getContext('2d');
  const items = [];
  for (let i = 0; i < labels.length; i++) {
    if (i && i%3===0) await new Promise(resolve => setTimeout(resolve,0));
    if (shouldStop?.()) throw new Error('已停止生成标签');
    const barcode = layoutLabel(ctx, labels[i], config, brandName, {dpi,today});
    const jpeg = canvas.toDataURL('image/jpeg', 0.92).match(/^data:image\/jpeg;base64,(.+)$/)?.[1];
    if (!jpeg) throw new Error('标签图像导出失败');
    items.push({ jpeg: new Uint8Array(wx.base64ToArrayBuffer(jpeg)), barcode });
    if (onProgress) onProgress(i + 1, labels.length);
  }
  if (shouldStop?.()) throw new Error('已停止生成标签');
  const filePath = wx.env.USER_DATA_PATH + '/' + fileName + '-60x40.pdf';
  await new Promise((resolve, reject) => wx.getFileSystemManager().writeFile({
    filePath, data: makePdf(items).buffer, success: resolve, fail: reject
  }));
  return filePath;
}

module.exports = { BATCH_LIMIT, code128, labelBarcode, cellText, layoutLabel, renderLabelPreview, makePdf, writeLabelsPdf };
