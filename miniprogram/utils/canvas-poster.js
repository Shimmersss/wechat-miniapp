// 图片通过微信本地文件 API 交给画布。临时小程序码只用于本次绘制，生成后立即释放。
let serial = 0;

function invoke(name, options, scope) {
  return new Promise((resolve, reject) => wx[name]({ ...options, success: resolve, fail: reject }, scope));
}

function lines(ctx, text, maxWidth, count) {
  const rows = [];
  let row = '';
  for (const ch of String(text || '').replace(/\s+/g, ' ')) {
    if (row && ctx.measureText(row + ch).width > maxWidth) {
      if (rows.length === count - 1) {
        const chars = Array.from(row);
        while (chars.length && ctx.measureText(chars.join('') + '…').width > maxWidth) chars.pop();
        rows.push(chars.join('') + '…');
        return rows;
      }
      rows.push(row);
      row = '';
    }
    row += ch;
  }
  if (row) rows.push(row);
  return rows;
}

function query(page, keys) {
  return new Promise((resolve, reject) => {
    const q = wx.createSelectorQuery().in(page);
    q.select('#poster-canvas').fields({ node: true, size: true });
    keys.forEach(key => q.select('.poster-' + key).fields({ computedStyle: ['color'] }));
    q.exec(result => {
      if (!result?.[0]?.node || result.length !== keys.length + 1 || result.slice(1).some(r => !r?.color))
        return reject(new Error('海报画布尚未就绪'));
      resolve({ canvas: result[0].node, colors: result.slice(1).map(r => r.color) });
    });
  });
}

function image(canvas, src) {
  return new Promise((resolve, reject) => {
    const img = canvas.createImage();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('海报图片读取失败'));
    img.src = src;
  });
}

async function saveCanvas(page, width, height, canvas) {
  const result = await invoke('canvasToTempFilePath', {
    canvas, width, height, destWidth: width, destHeight: height, fileType: 'png'
  }, page);
  if (!result.tempFilePath) throw new Error('图片生成失败，请重试');
  return result.tempFilePath;
}

// 普通商品图不写入或读取任何小程序码。可扫码海报仍必须先拿到服务端的真实图片。
async function renderPhoto(page, width, height, palette, paint) {
  const { canvas, colors } = await query(page, palette);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  await paint({ canvas, ctx, code: null, colors, width, height });
  return saveCanvas(page, width, height, canvas);
}

async function render(page, data, width, height, palette, paint) {
  const { qrcode } = data;
  if (!qrcode?.base64 || data.qrcodeStatus !== 'ready' || !['image/jpeg', 'image/png'].includes(qrcode.mime)) {
    throw new Error(data.message || '暂无法生成可扫码海报');
  }
  const { canvas, colors } = await query(page, palette);
  const ctx = canvas.getContext('2d');
  canvas.width = width;
  canvas.height = height;
  const fs = wx.getFileSystemManager();
  const suffix = qrcode.mime === 'image/jpeg' ? '.jpg' : '.png';
  const filePath = wx.env.USER_DATA_PATH + '/poster-' + Date.now() + '-' + ++serial + suffix;
  try {
    await new Promise((resolve, reject) => fs.writeFile({
      filePath, data: qrcode.base64, encoding: 'base64', success: resolve, fail: reject
    }));
    const code = await image(canvas, filePath);
    await paint({ canvas, ctx, code, colors, width, height });
    return await saveCanvas(page, width, height, canvas);
  } finally {
    await new Promise(resolve => fs.unlink({ filePath, complete: resolve }));
  }
}

module.exports = { render, renderPhoto, invoke, image, lines };
