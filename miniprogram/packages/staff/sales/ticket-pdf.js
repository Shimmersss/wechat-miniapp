const { imagePdf } = require('../print-pdf');
const { money } = require('../../../utils/format');

// 毫米排版，约 305 dpi。两种纸宽均保留常见热敏打印头两侧的不可打印区域。
const PX = 12;
const MAX_HEIGHT = 220;
const font = (size, bold) => (bold ? 'bold ' : '') + Math.round(size * PX)
  + 'px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Heiti SC", sans-serif';
const amount = value => '¥' + money(value, 2);
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

function layoutTicket(ctx, ticket, width, brandName) {
  if (![58, 80].includes(width) || !ticket?.items?.length || !ticket.no) throw new Error('小票内容或纸宽无效');
  const margin = width === 58 ? 5 : 4;
  const printable = width - 2 * margin;
  const pages = [];
  let page, y;
  function measure(text, size, bold) {
    ctx.font = font(size, bold);
    return ctx.measureText(text).width / PX;
  }
  function wrap(text, size, bold) {
    const lines = [];
    let line = '';
    const tokens = clean(text).match(/[A-Za-z0-9.]+(?:新|%|元)?|./gu) || [];
    for (const c of tokens.flatMap(word => measure(word, size, bold) > printable - 0.3 ? Array.from(word) : [word])) {
      if (line && measure(line + c, size, bold) > printable - 0.3) {
        lines.push(line.trim());
        line = '';
      }
      line += c;
    }
    if (line.trim()) lines.push(line.trim());
    return lines;
  }
  function text(str, size, bold = false, align = 'left', x = margin) {
    page.ops.push({ text: str, size, bold, align, x, y: y + size });
  }
  function lines(values, size, bold = false, center = false) {
    for (const value of values) {
      text(value, size, bold, center ? 'center' : 'left', center ? width / 2 : margin);
      y += size + 1.2;
    }
  }
  function rule() {
    y += 1.5;
    page.ops.push({ rule: true, x: margin, y, length: printable });
    y += 2;
  }
  function pair(label, value, size = 3, bold = false) {
    const amountWidth = measure(value, size, bold);
    if (amountWidth > printable) size = size * (printable - 0.5) / amountWidth;
    text(label, 3, bold);
    if (measure(label, 3, bold) + amountWidth + 2 > printable) y += 4.4;
    text(value, size, bold, 'right', width - margin);
    y += Math.max(size, 3) + 1.5;
  }
  function startPage() {
    page = { ops: [], width };
    pages.push(page);
    y = 4;
    lines(wrap(clean(brandName).slice(0, 50), 4.3, true), 4.3, true, true);
    lines(['销售小票' + (pages.length > 1 ? '（续）' : '')], 3.2, true, true);
    rule();
    lines(wrap(ticket.no, 2.35, false), 2.35);
    lines(wrap(ticket.soldAt + '  ' + ticket.payMethod, 2.8), 2.8);
    rule();
  }
  function finishPage() {
    page.height = Math.ceil(y + 10);
    page.footer = y + 5;
  }
  startPage();
  ticket.items.forEach((item, index) => {
    const title = wrap((index + 1) + '. ' + clean(item.name), 3.3, true);
    const spec = wrap(item.spec, 2.8);
    const hasRefund = item.returned || item.refunded > 0;
    const needed = title.length * 4.5 + spec.length * 4 + 12 + (hasRefund ? 10 : 0);
    if (y + needed + (index === ticket.items.length - 1 ? 37 : 0) > MAX_HEIGHT - 10 && index > 0) {
      finishPage();
      startPage();
    }
    // 极长规格也不让图片超过画布上限。跨页时标注所属行，价格与退款同页。
    function continueItem() {
      finishPage();
      startPage();
      lines(['第 ' + (index + 1) + ' 台（续）'], 2.8, true);
    }
    for (const value of title) {
      if (y + 4.5 > MAX_HEIGHT - 10) continueItem();
      lines([value], 3.3, true);
    }
    for (const value of spec) {
      if (y + 4 > MAX_HEIGHT - 10) continueItem();
      lines([value], 2.8);
    }
    if (y + 14 + (hasRefund ? 10 : 0) > MAX_HEIGHT - 10) continueItem();
    pair('成交价', amount(item.price), 3.35, true);
    if (hasRefund) pair(item.returned ? '退货退款' : '退差价', amount(item.refunded));
    rule();
  });
  if (y + 47 > MAX_HEIGHT) { finishPage(); startPage(); }
  pair('成交 ' + ticket.items.length + ' 台', amount(ticket.amount));
  pair('累计退款', amount(ticket.refundAmount));
  pair('净实收', amount(ticket.netAmount), 4.4, true);
  rule();
  finishPage();
  pages.forEach((sheet, i) => {
    sheet.ops.push({ x: width / 2, y: sheet.footer, size: 2.65, align: 'center',
      text: '顾客联    ' + (i + 1) + ' / ' + pages.length });
  });
  return pages;
}

function drawPage(canvas, page) {
  canvas.width = page.width * PX;
  canvas.height = page.height * PX;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  for (const op of page.ops) {
    if (op.rule) {
      ctx.fillRect(op.x * PX, Math.round(op.y * PX), op.length * PX, 3);
    } else {
      ctx.font = font(op.size, op.bold);
      ctx.textAlign = op.align;
      ctx.fillText(op.text, op.x * PX, op.y * PX);
    }
  }
}

function renderTicket(canvas, ticket, width, brandName, decode) {
  const pages = layoutTicket(canvas.getContext('2d'), ticket, width, brandName);
  return imagePdf(pages.map(page => {
    drawPage(canvas, page);
    const encoded = canvas.toDataURL('image/jpeg', 0.96).match(/^data:image\/jpeg;base64,(.+)$/)?.[1];
    if (!encoded) throw new Error('小票图像导出失败');
    return { width: page.width, height: page.height, pixels: { width: canvas.width, height: canvas.height },
      jpeg: new Uint8Array(decode(encoded)) };
  }));
}

async function writeTicket(ticket, width, brandName) {
  if (!wx.createOffscreenCanvas) throw new Error('请更新微信后导出小票');
  const canvas = wx.createOffscreenCanvas({ type: '2d', width: width * PX, height: 1 });
  const pdf = renderTicket(canvas, ticket, width, brandName, base64 => wx.base64ToArrayBuffer(base64));
  // 同一设备只保留最近打开的一张，避免在用户目录里长期堆积销售单据。
  const filePath = wx.env.USER_DATA_PATH + '/销售小票.pdf';
  await new Promise((resolve, reject) => wx.getFileSystemManager().writeFile({
    filePath, data: pdf.buffer, success: resolve, fail: reject
  }));
  return filePath;
}

module.exports = { layoutTicket, drawPage, renderTicket, writeTicket };
