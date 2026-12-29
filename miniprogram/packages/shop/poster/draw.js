const { isBackendFileUrl } = require('../../../config/index');
const { render, renderPhoto, invoke, image } = require('../../../utils/canvas-poster');
const { WIDTH, HEIGHT, paint } = require('./art');

const styles = [
  { id: 'teal', label: '石青' },
  { id: 'sand', label: '暖砂' },
  { id: 'mist', label: '雾蓝' }
];

async function download(src) {
  if (!isBackendFileUrl(src)) throw Error('实拍照片地址无效，请重新读取');
  const file = await invoke('getImageInfo', { src });
  if (!file.path) throw Error('未能读取实拍照片');
  return file.path;
}

// 照片由当前分享授权，仅在页面内缓存本地路径。价格和文案每次按当次核对的快照排版。
function draw(page, record, tone, withCode, cache) {
  if (!styles.some(item => item.id === tone)) throw Error('请选择分享样式');
  const palette = ['', '-end', '-title', '-body', '-accent'].map(key => tone + key).concat('white');
  async function compose({ canvas, ctx, colors, code }) {
    const photos = [];
    for (const unit of record.units.slice(0, 3)) {
      if (!unit.cover) { photos.push(null); continue; }
      const url = unit.cover;
      try {
        const path = cache.get(url) || await download(url);
        const photo = await image(canvas, path);
        if (!(photo.width > 0 && photo.height > 0)) throw Error('照片尺寸无效');
        photos.push(photo);
        cache.set(url, path);
      } catch (error) {
        cache.delete(url);
        throw Error(error.message || '实拍照片下载失败，请重新加载');
      }
    }
    paint(ctx, colors, record, page.data.brand, photos, code);
  }
  return withCode ? render(page, record, WIDTH, HEIGHT, palette, compose) :
    renderPhoto(page, WIDTH, HEIGHT, palette, compose);
}

module.exports = { styles, draw };
