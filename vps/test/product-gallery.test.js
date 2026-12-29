const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');

// 单独控制签名换发和请求完成顺序。实际 VPS、缩略图响应及播放地址另由 product-gallery.js 验收。
const config = { storageKeys: { channel: 'ch', user: 'u', token: 't' }, brand: {} };
const shop = {}, share = {};
require.cache[require.resolve('../../miniprogram/config/index')] = { loaded: true, exports: config };
require.cache[require.resolve('../../miniprogram/api/index')] = { loaded: true, exports: { shop, share } };
require.cache[require.resolve('../../miniprogram/utils/track')] = { loaded: true, exports: { pageView() {} } };

const tap = (dataset, detail) => ({ currentTarget: { dataset }, detail });
const clip = (index, src, currentTime, duration) => tap({ kind: 'videos', index, src }, { currentTime, duration });
const media = (count, kind) => Array.from({ length: count }, (_, i) => kind + i);
const videos = index => tap({ pane: 'videos', index });
const expire = page => { page.photoReadAt -= 241000; };

async function open(t, extra = {}, shared = false) {
  const previews = [], toasts = [], jumps = [], storage = new Map();
  const unit = { id: randomUUID(), modelId: randomUUID(), stamp: randomUUID(), priceType: 'retail',
    images: media(6, 'photo'), videos: media(3, 'clip'), ...extra };
  shop.unit = async () => unit;
  shop.units = async () => ({ list: [unit, { id: randomUUID(), modelId: unit.modelId }] });
  share.resolve = async () => ({ stamp: unit.stamp, units: [unit] });
  global.wx = {
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key), previewImage: input => previews.push(input),
    showToast: input => toasts.push(input.title), pageScrollTo: input => jumps.push(input.selector)
  };
  global.getApp = () => ({ globalData: { privacy: false } });
  let page;
  global.Page = spec => {
    page = { ...spec, setData(patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (key.startsWith('broken.')) this.data.broken[key.slice(7)] = value;
        else this.data[key] = value;
      }
    } };
  };
  const file = require.resolve('../../miniprogram/packages/shop/product/index');
  delete require.cache[file];
  require(file);
  t.after(() => {
    page.onUnload();
    for (const key of ['Page', 'wx', 'getApp']) delete global[key];
  });
  await page.onLoad({ id: unit.id, ...(shared ? { s: 's'.repeat(16) } : {}) });
  await page.onShow();
  assert.equal(page.data.unit, unit, page.data.error);
  return { page, unit, previews, toasts, jumps };
}

test('多段实拍分开续播，切回照片保留位置，迟到的播放器和滑动事件不覆盖新选择', async t => {
  const { page: p, jumps } = await open(t);
  p.onSeeSameModel();
  assert.deepEqual(jumps, ['#model-choices']);
  await p.onThumb(tap({ index: 5, src: 'photo5' }));
  p.onSwiperChange({ detail: { current: 1, source: '' } });
  assert.equal(p.data.thumbAnchor, 'picture-3');
  await p.onPane(videos());
  p.onVideoTime(clip(0, 'clip0', 65.8, 100));
  assert.equal(p.data.movieTimes[0], undefined);
  await p.onPane(videos(2));
  assert.equal(p.data.clipAnchor, 'clip-1');
  assert.equal(p.data.resume[0], '1:05');
  p.onVideoTime(clip(2, 'clip2', 7.7, 30));
  p.onVideoEnded(clip(0, 'clip0'));
  p.onMediaError(clip(0, 'clip0'));
  p.onSwiperChange({ detail: { current: 0, source: 'touch' } });
  assert.deepEqual(p.data.broken, {});
  await p.onPane(tap({ pane: 'images' }));
  assert.equal(p.data.current, 5);
  p.onSwiperChange({ detail: { current: 2, source: 'touch' } });
  assert.equal(p.data.current, 2);
  await p.onPane(videos());
  assert.equal(p.data.clip, 2);
  assert.deepEqual(p.data.movieTimes, { 0: 65, 2: 7 });
  p.onVideoEnded(clip(2, 'clip2'));
  await p.onPane(videos(0));
  assert.equal(p.data.resume[2], undefined);
  assert.equal(p.data.movieTimes[2], 0);
});

test('纯视频可定位最后一段，续签保留进度，重新上架或切身份后不继承', async t => {
  const { page: p, unit } = await open(t, { images: [], videos: media(9, 'clip') });
  assert.equal(p.data.pane, 'videos');
  await p.onPane(videos(8));
  p.onVideoTime(clip(8, 'clip8', 6.5, 10));
  await p.onPane(videos(9));
  await p.onPane(tap({ pane: 'images' }));
  await p.onPane(tap({ pane: 'videos', index: 1, src: 'old' }));
  assert.equal(p.data.clip, 8);
  shop.unit = async () => ({ ...unit, videos: media(9, 'new') });
  expire(p);
  await p.onMediaError(clip(8, 'clip8'));
  assert.equal(p.data.clip, 8);
  assert.equal(p.data.movieTimes[8], 6);
  p.onMediaError(clip(8, 'clip8'));
  assert.deepEqual(p.data.broken, {});
  p.setData({ user: { id: randomUUID(), role: 'customer' } });
  await p.load();
  assert.equal(p.data.clip, 0);
  assert.deepEqual(p.data.movieTimes, {});
  await p.onPane(videos(3));
  shop.unit = async () => ({ ...unit, videos: [], images: ['cover'], stamp: randomUUID() });
  await p.load();
  assert.equal(p.data.pane, 'images');
  assert.equal(p.data.clip, 0);
});

test('续签用新地址打开当前检测图，清单变化时不按旧下标切到其他视频', async t => {
  const report = url => [{ type: 'image', key: 'report', label: '检测', value: [{ url }] }];
  const { page: p, unit, previews, toasts } = await open(t, { publicFields: report('before') });
  shop.unit = async () => ({ ...unit, publicFields: report('after') });
  expire(p);
  await p.onPreview(tap({ field: 'report', original: 'before' }));
  assert.deepEqual(previews[0].urls, ['after']);
  assert.equal(previews[0].current, 'after');
  await p.onPreview(tap({ field: 'report', original: 'before' }));
  assert.equal(previews.length, 1);
  shop.unit = async () => ({ ...unit, stamp: randomUUID(), videos: media(3, 'other') });
  expire(p);
  await p.onPane(videos(2));
  assert.equal(p.data.pane, 'images');
  assert.match(toasts.at(-1), /重新选择/);
});

test('过期点击被后续读取取代或页面隐藏后，不弹图也不切换播放器', async t => {
  const { page: p, unit, previews } = await open(t);
  const stale = Promise.withResolvers();
  shop.unit = () => stale.promise;
  expire(p);
  const preview = p.onPreview(tap({ src: 'photo2' }));
  shop.unit = async () => unit;
  await p.onReconnect();
  stale.resolve(unit);
  await preview;
  assert.equal(previews.length, 0);
  expire(p);
  const switchClip = p.onPane(videos(1));
  p.onHide();
  await switchClip;
  assert.equal(p.data.pane, 'images');
});

test('分享不跳转普通同款，离线不为旧实拍发起请求，恢复后重读分享', async t => {
  const { page: p, unit, jumps, previews } = await open(t, { priceType: 'agent' }, true);
  let reads = 0;
  share.resolve = async () => { reads++; return { stamp: unit.stamp, units: [unit] }; };
  assert.deepEqual(p.data.sameModel, []);
  p.onSeeSameModel();
  assert.deepEqual(jumps, []);
  expire(p);
  p.setData({ offline: true });
  p.onHide();
  await p.onShow();
  await p.onPane(videos());
  await p.onPreview(tap({ src: 'photo1' }));
  await p.onMediaError(tap({ kind: 'images', index: 0, src: 'photo0' }));
  await p.onRetryMedia();
  assert.equal(reads, 0);
  assert.equal(previews.length, 0);
  assert.equal(p.data.unit, unit);
  assert.equal(p.data.broken.images0, true);
  p.setData({ offline: false });
  await p.onReconnect();
  assert.equal(reads, 1);
  assert.deepEqual(p.data.broken, {});
});
