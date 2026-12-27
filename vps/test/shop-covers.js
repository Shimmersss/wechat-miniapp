const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openPage, tap } = require('./page-driver');

module.exports = async function coverChecks(t, {app, call, customer, id, modelId, internalImage}) {
  const token = customer.token;
  const covers = (ids, expected = 200) => call('GET', '/shop/covers', {ids}, token, expected);
  const input = {modelId, pageSize:20};
  async function bytes(url) {
    const target = new URL(url);
    assert.equal(target.origin, process.env.PUBLIC_ORIGIN);
    assert.equal(target.searchParams.get('thumb'), '1');
    const res = await app.inject(target.pathname + target.search);
    assert.equal(res.statusCode, 200);
    return res.rawPayload;
  }
  await t.test('轻量卡片与完整列表同价同序，一张封面地址，重新取图按当前在售资格与公开实拍判权', async () => {
    const full = await call('GET', '/shop/units', input, token);
    const cards = await call('GET', '/shop/units', {...input, view:'cards'}, token);
    assert.equal(cards.stamp, full.stamp);
    assert.equal(cards.total, full.total);
    const common = ({id,storage,color,grade,battery,name,price,priceType,lotCount,favorite}) =>
      ({id,storage,color,grade,battery,name,price,priceType,lotCount,favorite});
    assert.deepEqual(cards.list.map(common), full.list.map(common));
    const current = cards.list.find(row => row.id === id);
    assert.equal(current.mediaKind, 'photo');
    assert.doesNotMatch(JSON.stringify(cards), /publicFields|thumbUrl|posterUrl|images|imei|serial|cost|desc|supplier|internalNote/);
    const missing = randomUUID();
    const result = await covers([missing, id, internalImage.fileId].join(','));
    assert.equal(result.stamp, cards.stamp);
    assert.deepEqual(result.list[0], {id:missing, unavailable:true});
    assert.deepEqual(result.list[2], {id:internalImage.fileId, unavailable:true});
    assert.deepEqual(Object.keys(result.list[1]).sort(), ['cover','id','mediaKind']);
    assert.deepEqual(await bytes(result.list[1].cover), await bytes(current.cover));
    for (const bad of ['', 'no', id+','+id.toUpperCase(), Array.from({length:25}, () => randomUUID()).join(',')])
      await covers(bad, 400);
    await call('GET','/shop/covers',{ids:id,field:'receiptImages'},token,400);
    const batch = Array.from({length:24}, () => randomUUID());
    batch[14] = id;
    const rows = (await covers(batch.join(','))).list;
    assert.deepEqual(rows.map(row => row.id), batch);
    assert.equal(rows.filter(row => row.cover).length, 1);
  });

  await t.test('同屏 24 台封面逐台按身份排队，返回后整批核对，事件中切换分享立即废弃', async sub => {
    const d = await openPage(sub, {app, call, token, route:'packages/shop/search/index',query:{modelId}});
    const { renew } = d.load('utils/shop-covers');
    const channel = d.load('utils/channel');
    const events = d.load('utils/events');
    const read = d.wx.getStorageSync;
    let reads = 0;
    d.wx.getStorageSync = key => { reads++; return read(key); };
    const ids = Array.from({length:24}, () => randomUUID());
    ids[9] = id;
    const rows = await Promise.all(ids.map(renew));
    assert.deepEqual(Array.from(rows, row => row?.id), ids);
    assert.ok(rows[9].cover);
    assert.equal(d.requests.filter(row => row.url.endsWith('/shop/covers')).length, 1);
    assert.ok(reads <= 95, '分发结果时不应为每张封面重复读账号和分享来源，实测 ' + reads);

    const off = events.on('shop:covers', () => channel.open(d.page, {s:'a'.repeat(16),preview:'1'}));
    try {
      assert.deepEqual(await Promise.all([renew(id), renew(ids[1])]), [null, null]);
    } finally {
      off();
      channel.close(d.page);
    }
    d.wx.getStorageSync = () => { throw Error('读取身份失败'); };
    assert.equal(await renew(id), null);
    d.wx.getStorageSync = read;
    assert.ok((await renew(id)).cover);
  });

  await t.test('同屏封面失败合并一次续签，连续失败只提示手动重试，列表项复用后放弃旧图', async sub => {
    const d = await openPage(sub, {app,call,token,route:'packages/shop/search/index',query:{modelId}});
    const source = d.page.data.list.find(row => row.id === id);
    assert.ok(source?.cover);
    const tile = key => d.mount(key, 'components/offer-cover/index', {unitId:id,src:source.cover,kind:source.mediaKind});
    const main = tile('#main'), copy = tile('#copy'), recycled = tile('#reused');
    const error = tap({src:source.cover});
    const pending = [main.onImageError(error), copy.onImageError(error), recycled.onImageError(error)];
    recycled.sync({unitId:randomUUID(),src:'',kind:''});
    const hits = () => d.requests.filter(row => row.url.endsWith('/shop/covers')).length;
    await Promise.all(pending);
    assert.equal(hits(), 1);
    assert.equal(recycled.data.replacement, '');
    assert.equal(main.data.replacement, copy.data.replacement);
    assert.notEqual(main.data.replacement, source.cover);
    assert.deepEqual(await bytes(main.data.replacement), await bytes(source.cover));
    await main.onImageError(error);
    assert.equal(main.data.state, '');
    await main.onImageError(tap({src:main.data.replacement}));
    assert.equal(main.data.state, 'failed');
    assert.equal(hits(), 1);
    await main.onRetry();
    assert.equal(hits(), 2);
    assert.equal(main.data.state, '');
    recycled.sync({unitId:id, src:source.cover, kind:'photo'});
    const task = recycled.onImageError(error);
    recycled.detach();
    await task;
    assert.equal(recycled.data.replacement, '');
  });
};
