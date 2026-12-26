const { money, storeTime } = require('../../../utils/format');
const { lines } = require('../../../utils/canvas-poster');

const WIDTH = 900, HEIGHT = 1280;
const audience = { customer: '顾客零售', peer: '同行授权', agent: '代理分享' };
const priceLabel = { customer: '零售价', peer: '同行价', agent: '分享价' };

function round(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function type(ctx, size, bold = false) {
  ctx.font = (bold ? 'bold ' : '') + size + 'px sans-serif';
}

function text(ctx, value, x, y, width, size, color, bold = false, min = size) {
  let step = size;
  type(ctx, step, bold);
  while (step > min && ctx.measureText(value).width > width) type(ctx, --step, bold);
  const label = lines(ctx, value, width, 1)[0] || '';
  ctx.fillStyle = color;
  ctx.fillText(label, x, y);
  return ctx.measureText(label).width;
}

function line(ctx, color, y) {
  ctx.save();
  ctx.globalAlpha = .21;
  ctx.fillStyle = color;
  ctx.fillRect(52, y, WIDTH - 104, 2);
  ctx.restore();
}

function background(ctx, colors, brand, channel) {
  const [base, end, title, body, accent] = colors;
  const fill = ctx.createLinearGradient(65, 100, 795, HEIGHT);
  fill.addColorStop(0, base);
  fill.addColorStop(1, end);
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.save();
  ctx.lineWidth = 1.45;
  ctx.strokeStyle = accent;
  ctx.globalAlpha = .19;
  for (let i = 0; i < 30; i++) {
    ctx.beginPath();
    ctx.moveTo(465 + i * 12, -20);
    ctx.bezierCurveTo(635 + i * 9, 120 + i * 12, 900 - i * 9, -160 + i * 12, 955, 235 + i * 20);
    ctx.stroke();
  }
  ctx.restore();
  ctx.save();
  ctx.translate(52, 41);
  ctx.transform(1, 0, -.56, 1, 19, 0);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, 17, 34);
  ctx.fillStyle = title;
  ctx.fillRect(21, 12, 17, 34);
  ctx.restore();
  text(ctx, brand.name, 130, 78, 490, 37, title, true, 26);
  ctx.fillStyle = base;
  round(ctx, 666, 34, 182, 60, 30);
  ctx.fill();
  ctx.save();
  ctx.strokeStyle = body;
  ctx.globalAlpha = .4;
  ctx.stroke();
  ctx.restore();
  text(ctx, audience[channel], 701, 75, 134, 28, title, true);
}

// 保留整张实拍的比例，不裁掉四角、边缘或机况瑕疵。没有原图时只排真实文字。
function photograph(ctx, picture, x, y, w, h, colors, radius, mobile = false) {
  const [, , ink, body] = colors;
  ctx.save();
  round(ctx, x, y, w, h, radius);
  ctx.clip();
  ctx.globalAlpha = .09;
  ctx.fillStyle = ink;
  ctx.fillRect(x, y, w, h);
  ctx.globalAlpha = 1;
  if (picture) {
    const scale = Math.min(w / picture.width, h / picture.height);
    const width = scale * picture.width, height = scale * picture.height;
    const left = x + (w - width) / 2, top = y + (h - height) / 2;
    if (mobile && (width < w - 1 || height < h - 1)) {
      // 用照片边缘的原色填充画框余量，完整保留中间实拍。
      if (width < w - 1) {
        ctx.drawImage(picture, 0, 0, 1, picture.height, x, top, left - x + 1, height);
        ctx.drawImage(picture, picture.width - 1, 0, 1, picture.height, left + width - 1, top, left - x + 1, height);
      } else {
        ctx.drawImage(picture, 0, 0, picture.width, 1, left, y, width, top - y + 1);
        ctx.drawImage(picture, 0, picture.height - 1, picture.width, 1, left, top + height - 1, width, top - y + 1);
      }
    }
    ctx.drawImage(picture, left, top, width, height);
  } else {
    ctx.textAlign = 'center';
    text(ctx, '暂无实拍', x + w / 2, y + h / 2 + 9, w - 20, 27, body);
  }
  ctx.restore();
}

function specs(unit, detailed) {
  const battery = String(unit.battery ?? '').trim().replace(/%$/, '');
  const memory = [unit.ram, unit.storage].filter(Boolean).join('+');
  return [memory, unit.color, unit.condition === 'new' ? '全新' : unit.grade,
    detailed && battery && Number.isFinite(Number(battery)) && '电池 ' + battery + '%'].filter(Boolean).join(' · ');
}

function single(ctx, colors, share, photos, code) {
  const [, , ink, body, accent] = colors;
  const unit = share.units[0];
  const area = code ? 520 : 796;
  if (photos[0]) {
    photograph(ctx, photos[0], 52, 122, 796, 650, colors, 40, true);
    text(ctx, unit.name, 52, 858, 796, 66, ink, true, 38);
  } else {
    text(ctx, '设备资料', 52, 247, 760, 38, accent, true);
    type(ctx, 82, true);
    lines(ctx, unit.name, 790, 3).forEach((row, i) => text(ctx, row, 49, 395 + i * 105, 796, 82, ink, true));
    line(ctx, body, 711);
    text(ctx, '暂无实拍，可联系门店了解机况', 52, 802, 796, 33, body);
  }
  text(ctx, specs(unit, true), 54, 923, area, 35, body, false, 27);
  const price = '¥' + money(unit.price);
  const amountWidth = text(ctx, price, 49, 1043, area, 90, accent, true, 34);
  if (area - amountWidth >= 132) text(ctx, priceLabel[share.channel], 68 + amountWidth, 1040, 116, 28, body);
  type(ctx, 32);
  const desc = String(unit.desc || '').trim();
  if (desc) {
    ctx.fillStyle = ink;
    lines(ctx, desc, area, 2).forEach((s, i) => ctx.fillText(s, 54, 1113 + 44 * i));
  }
  line(ctx, body, 1192);
}

function group(ctx, colors, share, photos, code) {
  const [, , ink, body, accent] = colors;
  const units = share.units;
  const count = units.length;
  const large = count === 2;
  const size = large ? 300 : 204;
  const step = large ? 344 : 240;
  const start = large ? 280 : 267;
  const title = share.channel === 'peer' ? '同行现货' : '为你精选';
  const titleWidth = text(ctx, title, 50, 207, 430, 68, ink, true);
  text(ctx, count + ' 台', 82 + titleWidth, 207, 270, 66, accent, true);
  text(ctx, priceLabel[share.channel], 730, 205, 118, 32, body);
  units.slice(0, 3).forEach((unit, i) => {
    const y = start + step * i;
    const x = 90 + size;
    const mw = 848 - x;
    const baseline = y + size / 2;
    line(ctx, body, y - 18);
    photograph(ctx, photos[i], 52, y, size, size, colors, 26);
    text(ctx, unit.name, x, baseline - 43, mw, 45, ink, true, 30);
    text(ctx, specs(unit, !large), x, baseline + 11, mw, 31, body, false, 25);
    text(ctx, '¥' + money(unit.price), x - 2, baseline + 79, mw, 49, accent, true, 30);
  });
  line(ctx, body, 972);
  const call = count > 3 ? '另有 ' + (count - 3) + ' 台，' + (code ? '扫码查看' : '请打开合集查看') :
    (code ? '扫码查看单机档案' : '打开合集查看单机档案');
  text(ctx, call, 52, 1064, code ? 532 : 795, 41, ink, true, 30);
}

function paint(ctx, colors, share, brand, photos, code = null) {
  const [, , ink, body, , white] = colors;
  if (!share?.units?.length || !audience[share.channel]) throw Error('分享资料不完整');
  const one = share.units.length === 1;
  const expires = storeTime(share.expireAt);
  ctx.save();
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  background(ctx, colors, brand, share.channel);
  if (one) single(ctx, colors, share, photos, code);
  else group(ctx, colors, share, photos, code);
  if (code) {
    const y = one ? 890 : 997;
    ctx.fillStyle = white;
    round(ctx, 614, y, 234, 234, 20);
    ctx.fill();
    ctx.drawImage(code, 627, y + 13, 208, 208);
    if (one) text(ctx, share.channel === 'peer' ? '授权同行扫码' : '微信扫码查看', 650, y + 46 + 234, 191, 27, ink);
  }
  if (!one) {
    text(ctx, '价格与在售状态以小程序为准', 52, 1128, code ? 532 : 796, 30, body);
    if (brand.slogan && !code) text(ctx, brand.slogan, 52, 1176, 796, 28, body);
  }
  const foot = one && !code ? '限时分享 · 打开小程序核对在售状态' : '';
  if (expires) text(ctx, '有效至 ' + expires, 52, 1240, 415, 27, body);
  if (foot) text(ctx, foot, 462, 1240, 390, 25, body, false, 22);
  ctx.restore();
}

module.exports = { WIDTH, HEIGHT, paint, specs };
