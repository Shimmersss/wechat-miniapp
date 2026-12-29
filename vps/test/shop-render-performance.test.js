const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { openPage, tap } = require('./page-driver');
const routes = require('../../miniprogram/constants/routes');

// 复用真实页面、路由、请求层、组件观察器和路径更新。用本地固定输入量化每次发给视图的 JSON，
// 这里不测网络时间，实际在售范围与角色权限另由 integration.test.js 的 PostgreSQL 测试覆盖。
async function openList(t, path, length = 110) {
  const previous = process.env.PUBLIC_ORIGIN;
  process.env.PUBLIC_ORIGIN = 'https://shop-render.invalid';
  t.after(() => {
    if (previous === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = previous;
  });
  const user = { id: randomUUID(), role: 'customer' };
  const stock = { stamp: 'stable', failPage: 0, blocks: [], windows: [] };
  const rows = Array.from({ length }, (_, i) => ({
    id: randomUUID(), name: '测试机 ' + i, price: 1200 + i, priceType: 'retail', storage: '256G', grade: '95新',
    color: i % 2 ? '白色' : '蓝色', battery: 95, mediaKind: 'photo', cover: process.env.PUBLIC_ORIGIN + '/' + i,
    favorite: true, ...(path === routes.FAVORITES ? { savedAt: '2026-12-05T08:00:00Z', savedPrice: 1200 + i, priceDelta: 0 } : {})
  }));
  const reply = data => ({ statusCode: 200, json: () => ({ code: 0, data }) });
  const app = {
    async inject({ method, url, query, payload }) {
      if (method === 'PUT' && url.startsWith('/api/v1/shop/favorites/')) {
        const row = rows.find(item => url.endsWith('/' + item.id));
        row.favorite = payload.active;
        return reply({ unitId: row.id, active: row.favorite, favoriteCount: rows.filter(item => item.favorite).length });
      }
      assert.equal(method, 'GET');
      if (url === '/api/v1/auth/me') return reply(user);
      if (url === '/api/v1/shop/home') return reply({ blocks: stock.blocks });
      if (url === '/api/v1/shop/facets') return reply({ total: rows.length, priceCounts: [rows.length] });
      const params = new URLSearchParams(query);
      if (url === '/api/v1/shop/units/' + rows[0]?.id) {
        return reply({ ...rows[0], images: [], videos: [], modelId: 'model', stamp: stock.stamp });
      }
      if (url.startsWith('/api/v1/shop/shares/')) {
        const unit = { id: rows[0].id, images: [], videos: [], priceType: 'agent', price: 1350 };
        return reply({ shareId: url.split('/').pop(), units: [unit], stamp: 'shared' });
      }
      if (url === '/api/v1/shop/compare') {
        const list = params.get('ids').split(',').map(id => rows.find(row => row.id === id));
        return reply({ list: structuredClone(list), stamp: stock.stamp });
      }
      assert.match(url, /\/shop\/(units|favorites)$/);
      const page = Number(params.get('page')), pageSize = Number(params.get('pageSize'));
      stock.windows.push([page, pageSize]);
      if (page === stock.failPage) return { statusCode: 503, json: () => ({ code: 503, message: '暂时不可用' }) };
      const list = structuredClone(rows.slice((page - 1) * pageSize, page * pageSize));
      return reply({ list, page, pageSize, total: rows.length, stamp: stock.stamp, blocks: stock.separate ? undefined : stock.blocks,
        favoriteCount: rows.filter(row => row.favorite).length, counts: { all: rows.length } });
    }
  };
  const query = path === routes.PRODUCT ? { id: rows[0].id } : {};
  const d = await openPage(t, { app, token: randomUUID(), route: path.slice(1), query });
  const { page } = d, original = page.setData, changes = [];
  page.setData = function (patch, done) {
    changes.push(structuredClone(patch));
    original.call(this, patch, done);
  };
  const back = async () => {
    page.onHide();
    changes.length = 0;
    await page.onShow();
    await d.idle();
    assert.equal(page.data.error, '');
    assert.equal(page.data.loading, false);
  };
  return { ...d, rows, stock, changes, back };
}
const bytes = changes => changes.reduce((sum, patch) => sum + Buffer.byteLength(JSON.stringify(patch)), 0);

// 请求已经完成，只推迟微信成功回调。后续读写仍由同一客户端正常发起。
function delayResponse(wx, suffix, method = 'GET') {
  const request = wx.request;
  let release;
  wx.request = options => request({ ...options, success: response => {
    if (!release && options.method === method && options.url.endsWith(suffix)) release = () => options.success(response);
    else options.success(response);
  } });
  return () => {
    assert.ok(release, '必须已有响应可交回页面');
    release();
  };
}

for (const [name, path] of [['首页', routes.SHOP], ['搜索', routes.SEARCH], ['收藏', routes.FAVORITES]]) {
  test(name + '翻页只追加，复核 100 台相同结果不重绘，变价和换签只改对应字段', async t => {
    const { page, requests, rows, changes, back, idle } = await openList(t, path);
    for (let i = 1; i <= 4; i++) {
      changes.length = 0;
      page.onReachBottom();
      await idle();
      assert.equal(page.data.list.length, (i + 1) * 20);
      assert.equal(changes.some(patch => 'list' in patch), false);
      assert.equal(changes.flatMap(Object.keys).filter(key => key.startsWith('list[')).length, 20);
    }
    const initial = structuredClone(page.data.list), n = requests.length;
    await back();
    assert.equal(requests.slice(n).filter(r => /\/(units|favorites)$/.test(r.url)).length, 1);
    assert.deepEqual(page.data.list, initial);
    assert.ok(bytes(changes) < 128);
    assert.ok(changes.length <= 2);
    rows[37].price = 1000;
    rows[55].cover += '-new';
    if (path === routes.FAVORITES) rows[37].priceDelta = -237;
    await back();
    assert.equal(page.data.list[37].price, 1000);
    assert.equal(page.data.list[55].cover, rows[55].cover);
    assert.ok(bytes(changes) < 512);
    assert.ok(!changes.some(patch => 'list' in patch));
    if (path === routes.FAVORITES) assert.match(page.data.list[37].change, /237/);
    // 设备重排可能只因浏览次数改变，库存版本相同也要采用服务端次序。
    [rows[0], rows[99]] = [rows[99], rows[0]];
    await back();
    assert.deepEqual(page.data.list.map(row => row.id), rows.slice(0, 100).map(row => row.id));
    rows.splice(17);
    await back();
    assert.equal(page.data.list.length, 17);
    assert.equal(page.data.hasMore, false);
    assert.equal(page.data.page, 1);
  });
}

test('原设备公开字段变少或收藏失效时撤下所有旧值，不遗留价格和签名地址', async t => {
  const { rows, page, changes, back } = await openList(t, routes.FAVORITES);
  const { id, name, savedAt } = rows[2];
  rows[2] = { id, name, savedAt, favorite: true, unavailable: true };
  delete rows[3].battery;
  await back();
  assert.ok(changes.some(patch => patch['list[2]'] && patch['list[3]']));
  assert.equal(page.data.list[2].unavailable, true);
  for (const key of ['cover', 'price', 'savedPrice', 'change', 'priceDelta', 'spec']) assert.ok(!(key in page.data.list[2]));
  assert.ok(!('battery' in page.data.list[3]));
  assert.doesNotMatch(page.data.list[3].spec, /95%/);
});

test('同一批入口图只同步一次，海报按轮播顺序挂载，已展示的图片留到海报变更', async t => {
  const { page, changes } = await openList(t, routes.SHOP);
  assert.equal(page.data.moreBrands, false);
  for (const tile of page.data.tilePages[0].tiles) page.onBrandImageLoad(tap({ key: tile.key }));
  await wait(24);
  assert.equal(changes.length, 1);
  assert.equal(Object.keys(page.data.brandImagesReady).length, 8);
  page.onTileDot(tap({ index: 1 }));
  page.onTilePage({ detail: { current: 0 } });
  assert.equal(page.data.moreBrands, true);
  const posters = Array.from({ length: 6 }, (_, i) => ({
    enabled: true, id: 'slide' + i, type: 'image', imageUrl: process.env.PUBLIC_ORIGIN + '/banner' + i
  }));
  page.applyBanners(posters);
  assert.deepEqual(page.data.posterReady, [true, true, false, false, false, true]);
  assert.deepEqual(page.data.spotlight, []);
  for (const current of [1, 2, 3, 4, 5, 0]) page.onHomeSlide({ detail: { current } });
  assert.ok(page.data.posterReady.every(Boolean));
  posters[3].imageUrl += '-new';
  page.applyBanners(posters);
  assert.equal(page.data.posterReady[3], false);
  page.applyBanners([]);
  assert.equal(page.data.spotlight.length, 4);
});

test('搜索输入每字至多一次更新，按两次搜索只读一次。预算响应迟到不能挡住列表或覆盖新条件', async t => {
  const { page, changes, requests, wx, idle } = await openList(t, routes.SEARCH);
  page.onHide();
  const request = wx.request;
  let release;
  wx.request = options => request({ ...options, success: result => {
    if (options.url.endsWith('/facets')) release = () => options.success(result);
    else options.success(result);
  } });
  const pending = page.onShow();
  await idle();
  assert.ok(release);
  assert.equal(page.data.loading, false);
  assert.equal(page.data.list.length, 20);
  changes.length = 0;
  const n = requests.length;
  for (const word of ['i', 'ip', 'iph', 'ipho', 'iphon', 'iphone', 'iphone ', 'iphone 1', 'iphone 15', 'iphone 15p']) {
    page.onInput(tap({}, word));
  }
  assert.equal(changes.length, 10);
  assert.ok(bytes(changes) < 512);
  await Promise.all([page.onSearch(), page.onSearch()]);
  await idle();
  assert.equal(requests.length - n, 1);
  release();
  await pending;
  assert.deepEqual(page.data.budgets, []);
  assert.equal(page.data.keyword, 'iphone 15p');
});

test('商品卡和可用封面挂载不产生额外数据回写，缺图与修复各自更新状态', async t => {
  const { page, mount, changes } = await openList(t, routes.SHOP);
  const unit = page.data.list[0];
  mount('#card', 'components/product-card/index', { unit, actions: true });
  const cover = mount('#cover', 'components/offer-cover/index', { unitId: unit.id, src: unit.cover, kind: 'photo' });
  // page-driver 中每次挂载先用一次 setData 注入属性，之后才会调用组件观察器。
  assert.equal(changes.length, 2);
  assert.ok('unit' in changes[0] && 'unitId' in changes[1]);
  cover.sync({ src: '' });
  assert.equal(cover.data.state, 'failed');
  cover.sync({ src: unit.cover });
  assert.equal(cover.data.state, '');
});

for (const path of [routes.SHOP, routes.SEARCH, routes.FAVORITES]) {
  test(path + ' 同版本跨页重排有重叠时核对读到的位置，不漏掉移到首位的款式', async t => {
    const { page, rows, stock, idle } = await openList(t, path, 40);
    rows.unshift(rows.pop());
    page.onReachBottom();
    await idle();
    assert.deepEqual(stock.windows, [[1, 20], [2, 20], [1, 40]]);
    assert.deepEqual(page.data.list.map(row => row.id), rows.map(row => row.id));
    assert.equal(page.data.hasMore, false);
    assert.equal(page.data.total, 40);
  });

  test(path + ' 翻页失败重试若跨库存版本，重新核对首屏，不混入另一版本的后页', async t => {
    const { page, rows, stock, idle } = await openList(t, path);
    stock.failPage = 2;
    page.onReachBottom();
    await idle();
    assert.ok(page.data.error);
    assert.equal(page.data.loading, false);
    assert.equal(page.data.list.length, 20);
    stock.failPage = 0;
    stock.stamp = 'new';
    rows.shift();
    await page.onRetry();
    assert.equal(page.data.error, '');
    assert.equal(page.data.list[0].id, rows[0].id);
    page.onReachBottom();
    await idle();
    assert.deepEqual(page.data.list.map(item => item.id), rows.slice(0, 40).map(item => item.id));
  });
}

test('首页第六页失败后可原处重试，深翻页重排最多补读一窗 100 台', async t => {
  const { page, stock, rows, idle, changes } = await openList(t, routes.SHOP, 400);
  for (let n = 1; n < 5; n++) {
    page.onReachBottom();
    await idle();
  }
  stock.failPage = 6;
  page.onReachBottom();
  await idle();
  assert.ok(page.data.error);
  assert.equal(page.data.list.length, 100);
  stock.failPage = 0;
  changes.length = 0;
  await page.onRetry();
  assert.deepEqual(stock.windows.slice(-2), [[6, 20], [6, 20]]);
  assert.equal(page.data.list.length, 120);
  assert.ok(!changes.some(patch => 'list' in patch));
  rows.unshift(rows.pop());
  page.onReachBottom();
  await idle();
  assert.deepEqual(stock.windows.slice(-2), [[7, 20], [1, 100]]);
  assert.deepEqual(page.data.list.map(row => row.id), rows.slice(0, 100).map(row => row.id));
  page.onReachBottom();
  await idle();
  assert.deepEqual(page.data.list.map(row => row.id), rows.slice(0, 120).map(row => row.id));
});

for (const path of [routes.SEARCH, routes.FAVORITES]) {
  test(path + ' 换词后首屏未回就切页，再显示不沿用旧页码或迟到的旧价格', async t => {
    const { page, stock, rows, idle, wx, back } = await openList(t, path);
    for (let n = 1; n < 5; n++) {
      page.onReachBottom();
      await idle();
    }
    const release = delayResponse(wx, path === routes.SEARCH ? '/shop/units' : '/shop/favorites');
    page.onInput(tap({}, '测试机'));
    const pending = page.onSearch();
    await idle();
    assert.equal(page.data.page, 1);
    assert.equal(page.data.list.length, 0);
    rows[0].price = 1100;
    await back();
    release();
    await pending;
    assert.deepEqual(stock.windows.slice(-2), [[1, 20], [1, 20]]);
    assert.equal(page.data.list[0].price, 1100);
  });
}

for (const target of ['详情', '同型号推荐', '对比']) {
  test(target + ' 旧 GET 晚于取消收藏成功，只复核读取，不覆盖结果或重放操作', async t => {
    const compare = target === '对比', related = target === '同型号推荐';
    const { page, rows, load, idle, wx, requests } = await openList(t, compare ? routes.COMPARE : routes.PRODUCT);
    if (compare) {
      assert.ok(load('utils/shop-selection').add(rows.slice(0, 2)));
      await page.load();
    }
    const current = () => compare ? page.data.list[0] : related ? page.data.sameModel[0] : page.data.unit;
    const id = current().id;
    const suffix = compare ? '/shop/compare' : related ? '/shop/units' : '/shop/units/' + id;
    const release = delayResponse(wx, suffix);
    const start = requests.length;
    const pending = page.onReconnect();
    await idle();
    await page.onFavorite(tap({ id }));
    assert.equal(current().favorite, false);
    release();
    await pending;
    await idle();
    assert.equal(current().favorite, false);
    assert.equal(requests.slice(start).filter(r => r.method === 'PUT').length, 1);
    assert.equal(requests.slice(start).filter(r => r.url.endsWith(suffix)).length, 2);
  });
}

for (const shared of [false, true]) {
  test('详情转至' + (shared ? '分享' : '同行账号') + '，原账号设备与取消收藏回执均不生效', async t => {
    const { page, load, rows, idle, wx, requests, toasts } = await openList(t, routes.PRODUCT);
    const id = rows[0].id;
    const read = delayResponse(wx, '/shop/units/' + id);
    const write = delayResponse(wx, '/shop/favorites/' + id, 'PUT');
    const pending = page.onReconnect();
    await idle();
    const cancel = page.onFavorite(tap({ id }));
    await idle();
    if (shared) {
      page.onHide();
      load('utils/channel').captureFromLaunch({ query: { s: 'myCurrentShareId' } });
      await page.onShow();
    } else {
      Object.assign(rows[0], { priceType: 'wholesale', price: 900, favorite: true });
      load('utils/auth').saveSession({ token: randomUUID(), user: { id: randomUUID(), role: 'peer' } });
    }
    await idle();
    const start = requests.length;
    write();
    read();
    await Promise.all([cancel, pending]);
    await idle();
    assert.equal(requests.length, start);
    assert.deepEqual(toasts, []);
    assert.equal(page.data.unit.price, shared ? 1350 : 900);
    assert.equal(page.data.unit.favorite, shared ? undefined : true);
    if (shared) assert.deepEqual(page.data.sameModel, []);
  });
}

for (const path of [routes.FAVORITES, routes.COMPARE]) {
  test(path + ' 进入分享后普通商城迟到的个人列表不能再显示', async t => {
    const { page, load, rows, idle, wx, requests } = await openList(t, path);
    if (path === routes.COMPARE) {
      assert.ok(load('utils/shop-selection').add(rows.slice(0, 2)));
      await page.load();
    }
    assert.ok(page.data.list.length);
    const release = delayResponse(wx, path === routes.COMPARE ? '/shop/compare' : '/shop/favorites');
    const pending = page.onReconnect();
    await idle();
    const start = requests.length;
    page.onHide();
    load('utils/channel').captureFromLaunch({ query: { s: 'myCurrentShareId' } });
    await page.onShow();
    release();
    await pending;
    await idle();
    assert.equal(requests.length, start);
    assert.equal(page.data.scoped, true);
    assert.deepEqual(page.data.list, []);
    assert.deepEqual(page.data.compareRows, []);
  });
}

for (const path of [routes.SHOP, routes.SEARCH]) {
  test(path + ' 在途列表迟到不能撤销已确认收藏状态，返回时按原条件只读复核', async t => {
    const { page, rows, wx, load, idle } = await openList(t, path);
    const release = delayResponse(wx, '/shop/units');
    const old = page.onReconnect();
    await idle();
    rows[0].favorite = false;
    load('utils/events').emit('shop:favorite', {
      unitId: rows[0].id, active: false, favoriteCount: rows.length - 1, scope: load('utils/shop-selection').identity()
    });
    assert.ok(!page.data.list[0].favorite);
    release();
    await old;
    await idle();
    assert.equal(page.data.list[0].favorite, false);
    if (path === routes.SHOP) assert.equal(page.data.favoriteCount, rows.length - 1);
  });
}

test('迟到的收藏失败不打扰新账号，同一台设备的新操作不受旧请求阻塞', async t => {
  const { page, rows, idle, load, wx, requests, toasts } = await openList(t, routes.SHOP);
  const request = wx.request;
  const writes = [];
  wx.request = options => {
    if (options.method === 'PUT') writes.push(options);
    else request(options);
  };
  const id = rows[0].id;
  const old = page.onFavorite(tap({ id }));
  await idle();
  load('utils/auth').saveSession({ token: randomUUID(), user: { id: randomUUID(), role: 'customer' } });
  await idle();
  const newer = page.onFavorite(tap({ id }));
  await idle();
  const before = requests.length;
  writes[0].success({ statusCode: 404, data: { code: 404, message: '原账号设备不可用' } });
  await old;
  await idle();
  assert.equal(toasts.length, 0);
  assert.equal(requests.length, before);
  assert.equal(writes.length, 2);
  writes[1].success({ statusCode: 200, data: { code: 0, data: { unitId: id, active: false, favoriteCount: rows.length - 1 } } });
  await newer;
  assert.equal(page.data.list[0].favorite, false);
});

test('补读海报不阻塞商品，进入分享后迟到的普通海报不能覆盖当前页面', async t => {
  const { page, stock, idle, load, wx, storage } = await openList(t, routes.SHOP);
  const request = wx.request;
  let release;
  wx.request = options => request({ ...options, success: response => {
    if (options.url.endsWith('/shop/home')) release = () => options.success(response);
    else options.success(response);
  } });
  stock.blocks = [{ type: 'text', enabled: true, id: 'message', body: '普通商城限时消息' }];
  stock.separate = true;
  const previous = page.onReconnect();
  await idle();
  assert.ok(release);
  assert.equal(page.data.loading, false);
  assert.equal(page.data.list.length, 20);
  page.onHide();
  load('utils/channel').captureFromLaunch({ query: { s: 'myCurrentShareId' } });
  await page.onShow();
  assert.equal(page.data.scoped, true);
  release();
  await previous;
  assert.equal(page.data.homeBlocks.length, 0);
  assert.equal(page.data.spotlight.length, 0);
  assert.ok(!JSON.stringify([...storage.values()]).includes('普通商城限时消息'));
});

test('封面续签期间换账号，旧图片不能写入新列表，复用组件可重新展示新图', async t => {
  const { page, mount, idle, load, wx, rows } = await openList(t, routes.SHOP);
  const first = page.data.list[0];
  const cover = mount('#cover', 'components/offer-cover/index', { unitId: first.id, src: first.cover, kind: 'photo' });
  const request = wx.request;
  let ready;
  const requested = new Promise(resolve => { ready = resolve; });
  wx.request = options => {
    if (options.url.endsWith('/shop/covers')) return ready(options);
    request(options);
  };
  const pending = cover.onImageError(tap({ src: first.cover }));
  const call = await requested;
  rows[0].cover += '-other';
  load('utils/auth').saveSession({ token: randomUUID(), user: { id: randomUUID(), role: 'customer' } });
  await idle();
  cover.sync({ unitId: page.data.list[0].id, src: page.data.list[0].cover });
  call.success({ statusCode: 200, data: { code: 0, data: {
    stamp: 'stable', list: [{ id: first.id, cover: first.cover + '-old' }]
  } } });
  await pending;
  assert.equal(cover.data.replacement, '');
  assert.equal(cover.data.src, rows[0].cover);
  assert.equal(cover.data.state, '');
});

test('首页插画解码失败时只重试当前入口的原 PNG，迟到事件不影响其他入口', async t => {
  const { page, changes } = await openList(t, routes.SHOP);
  const { key, image } = page.data.tilePages[0].tiles[0];
  assert.match(image, /[.]png[?]format=webp$/);
  const other = page.data.tilePages[0].tiles[1].image;
  const error = tap({ group: 0, index: 0, key, src: image });
  page.onBrandImageError(error);
  const png = image.split('?')[0];
  assert.equal(page.data.tilePages[0].tiles[0].image, png);
  assert.equal(page.data.tilePages[0].tiles[1].image, other);
  page.onBrandImageError(error);
  page.onBrandImageError(tap({ group: 0, index: 0, key, src: png }));
  assert.equal(changes.length, 1);
});
