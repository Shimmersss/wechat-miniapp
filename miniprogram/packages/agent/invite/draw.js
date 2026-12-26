const { lines, render } = require('../../../utils/canvas-poster');

function draw(page, data, brand) {
  if (!/^[A-Z0-9]{8}$/.test(data.inviteCode)) throw new Error('请重新获取邀请码');
  return render(page, data, 800, 1100, ['ink', 'lighter', 'text', 'quiet', 'lime', 'white'], board => {
    const { ctx, colors, code, width, height } = board;
    const [ink, lighter, text, quiet, lime, white] = colors;
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, ink);
    gradient.addColorStop(1, lighter);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = lime;
    ctx.globalAlpha = .32;
    for (let i = 0; i < 28; i++) {
      ctx.beginPath();
      ctx.moveTo(430 + i * 9, -5);
      ctx.bezierCurveTo(750, 55 + i * 6, 590, 305 + i * 3, 810, 260 + i * 7);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = lime;
    ctx.font = 'bold 32px sans-serif';
    ctx.fillText(lines(ctx, brand.name, 550, 1)[0], 60, 92);
    ctx.fillStyle = text;
    ctx.font = 'bold 70px sans-serif';
    ctx.fillText('邀请你成为', 58, 208);
    ctx.fillText('门店代理', 58, 298);
    ctx.font = '28px sans-serif';
    ctx.fillStyle = quiet;
    ctx.fillText('选择门店开放的现货，设置加价后分享。', 60, 390);
    ctx.fillText('门店确认收款，按单记账并线下转账。', 60, 440);
    ctx.fillStyle = lime;
    ctx.fillRect(60, 515, 90, 8);
    ctx.fillStyle = text;
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText('微信扫码申请', 60, 638);
    ctx.font = '27px sans-serif';
    ctx.fillStyle = quiet;
    ctx.fillText('也可手动填写邀请码', 60, 700);
    ctx.font = 'bold 56px monospace';
    ctx.fillStyle = lime;
    ctx.fillText(data.inviteCode, 58, 800);
    ctx.fillStyle = white;
    ctx.fillRect(414, 562, 326, 326);
    ctx.drawImage(code, 433, 581, 288, 288);
    ctx.font = '24px sans-serif';
    ctx.fillStyle = quiet;
    ctx.fillText('请在小程序中阅读代理协议，提交资料后等待门店审核。', 60, 1014);
  });
}

module.exports = { draw };
