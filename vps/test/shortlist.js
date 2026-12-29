const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');

module.exports = async function shortlist(t, {app, call, buyer, peer, owner, model, rows}) {
  const [a, b, c, d, e, f, g] = rows.map(row => row.id);
  const saved = (search = {}, token = buyer.token, status = 200, headers) =>
    call('GET', '/shop/favorites', {view:'saved', ...search}, token, status, headers);
  const compare = (ids, referenceId, token, status = 200, headers) =>
    call('GET', '/shop/compare', {view:'board', ids:ids.join(','), ...(referenceId && {referenceId})}, token, status, headers);
  const mark = (id, token = buyer.token, active = true) => call('PUT', '/shop/favorites/' + id, {active}, token);
  const open = (sub, name, args = {}) => openPage(sub, {app, call, token:buyer.token, route:'packages/shop/' + name + '/index', ...args});
  const ids = list => Array.from(list, row => row.id);
  const scoped = {'X-Channel':'this_is_a_link_1'};

  await t.test('收藏基准价只记一次，分币变化、同批单机和不可售记录按条件分页，受限属性不参与查找', async () => {
    for (const id of [a, b, c, d, e, f]) await mark(id);
    await mark(a, peer.token);
    const before = await saved();
    assert.equal(before.total, 6);
    assert.deepEqual(before.counts, {all:6, available:6, reduced:0, unavailable:0});
    await owner.query(`UPDATE units SET retail=CASE id WHEN $1 THEN 1789 WHEN $2 THEN 1999.99 WHEN $3 THEN 6000.01 ELSE retail END,
      share_flags=CASE WHEN id=$4 THEN '{"showInShop":false}' ELSE share_flags END WHERE id IN ($1,$2,$3,$4)`, [a, c, d, f]);
    await mark(a);
    const drops = await saved({mode:'reduced', sort:'drop'});
    assert.notEqual(before.stamp, drops.stamp);
    assert.deepEqual(drops.counts, {all:6, available:5, reduced:2, unavailable:1});
    assert.deepEqual(ids(drops.list), [a,c]);
    assert.deepEqual(drops.list.map(r => [r.savedPrice, r.price, r.priceDelta]), [[3999.99,1789,-2210.99], [2000,1999.99,-0.01]]);
    assert.ok(drops.list.every(r => r.favorite && r.priceType === 'retail'));
    assert.doesNotMatch(JSON.stringify(drops.list), /attributes|publicFields|DISCOVERY-|internal|cost|serial|wholesale|imei|员工说明/);
    const asc = await saved({sort:'price_asc', pageSize:2, page:2});
    assert.deepEqual(ids(asc.list).sort(), [c,e].sort());
    const all = await saved({sort:'price_desc'});
    assert.equal(all.list[0].id, d);
    assert.equal(all.list[0].priceDelta, 0.01);
    assert.equal(all.list[5].id, f);
    assert.deepEqual(Object.keys(all.list[5]).sort(), ['favorite','id','name','savedAt','unavailable']);
    const unavailable = await saved({mode:'unavailable',keyword:model.name});
    assert.equal(unavailable.total, 1);
    assert.equal(unavailable.list[0].id, f);
    assert.equal((await saved({mode:'unavailable',keyword:'灰色'})).total, 0);
    assert.equal((await saved({keyword:'隐藏内存'})).total, 0);
    const combo = await saved({keyword:' 白色   512g ', mode:'available'});
    assert.deepEqual(ids(combo.list).sort(), [c,e].sort());
    assert.deepEqual(combo.counts, {all:2, available:2, reduced:1, unavailable:0});
    assert.equal(combo.favoriteCount, 6);
    assert.equal((await saved({keyword:'青色'},peer.token)).total, 0);
    assert.equal((await saved({},peer.token)).list[0].savedPrice, 1201);
    await owner.query("UPDATE users SET role='customer' WHERE id=$1", [peer.user.id]);
    assert.equal((await saved({},peer.token)).favoriteCount, 0);
    await owner.query("UPDATE users SET role='peer' WHERE id=$1", [peer.user.id]);
    for (const params of [{mode:'private'}, {sort:'cost'}, {audience:'peer'}, {pageSize:101}, {keyword:'A'.repeat(101)}])
      await saved(params, buyer.token, 400);
    await saved({}, buyer.token, 403, scoped);
  });

  await t.test('对比按勾选顺序确定同价参照，换参照按当前身份重算，失效列没有历史价格', async () => {
    const tied = await compare([b,a,c]);
    assert.equal(tied.referenceId, b);
    assert.deepEqual(tied.list.map(r => r.priceDifference), [0,0,210.99]);
    const alt = await compare([b,d,c], c, buyer.token);
    assert.deepEqual(alt.list.map(r => r.priceDifference), [-210.99,4000.02,0]);
    assert.equal(alt.referenceId, c);
    const next = await compare([c,f,b], f, buyer.token);
    assert.equal(next.referenceId, b);
    assert.deepEqual(next.list[1], {id:f, unavailable:true});
    const lost = await compare([f,g], undefined, buyer.token);
    assert.equal(lost.referenceId, null);
    assert.ok(lost.list.every(row => row.unavailable && !('priceDifference' in row)));
    const trade = await compare([g,a,c], g, peer.token);
    assert.deepEqual(trade.list.map(r => r.priceDifference), [0,-6,-4]);
    assert.doesNotMatch(JSON.stringify(trade.list), /青色|DISCOVERY-|客群外|员工说明|隐藏内存/);
    await compare([a,b], c, buyer.token, 400);
    await compare([a,b], a, buyer.token, 403, scoped);
  });

  await t.test('收藏页检索、撤销移除和快捷咨询，替换对比时保留列顺序，过期系统菜单无法覆盖后续选择', async sub => {
    let sheet;
    const {page, confirm, idle, navigation, load} = await open(sub, 'favorites',
      {platform:{showActionSheet(options) { sheet = options; }}});
    const selection = load('utils/shop-selection');
    assert.equal(page.data.total, 6);
    await page.onMode(tap({mode:'reduced'}));
    await page.onOrder(tap({},1));
    assert.equal(page.data.list[1].change, '降了 ¥0.01');
    assert.match(page.data.list[1].spec, /0%/);
    page.onContact(tap({id:a}));
    assert.equal(navigation.pop(), '/packages/shop/consult/index?unitId=' + a);
    page.onInput(tap({}, '512G 白色'));
    await page.onSearch();
    assert.deepEqual(ids(page.data.list), [c]);
    await page.onClearAll();
    for (const id of [a,b,c]) await page.onCompare(tap({id}));
    const replace = page.onCompare(tap({id:d}));
    assert.equal(sheet.itemList.length, 3);
    assert.match(sheet.itemList[1], /256G/);
    sheet.success({tapIndex:1});
    await replace;
    assert.deepEqual(ids(selection.current()), [a,d,c]);
    const stale = page.onCompare(tap({id:e}));
    selection.remove(c);
    sheet.success({tapIndex:0});
    await stale;
    assert.deepEqual(ids(selection.current()), [a,d]);
    const other = [b,c].map(id => page.data.list.find(row => row.id === id));
    selection.add([page.data.list.find(row => row.id === e)]);
    const pair = selection.choose(page, other);
    assert.match(sheet.itemList[2], /保留/);
    sheet.success({tapIndex:2});
    assert.equal(await pair, true);
    assert.deepEqual(ids(selection.current()), [e,b,c]);
    await page.onMode(tap({mode:'unavailable'}));
    page.onContact(tap({id:f}));
    assert.equal(navigation.length, 0);
    const cancel = page.onRemove(tap({id:f}));
    confirm(false);
    await cancel;
    assert.equal(page.data.total, 1);
    const removal = page.onRemove(tap({id:f}));
    confirm();
    await removal;
    await idle();
    assert.equal(page.data.total, 0);
    assert.equal(page.data.favoriteCount, 5);
  });

  await t.test('对比换参照时忽略迟到响应，移除参照回落到最低价，切到同行清空原选择', async sub => {
    const {page, wx, load, idle} = await open(sub, 'compare');
    const selection = load('utils/shop-selection');
    selection.add((await compare([c,b,d], undefined, buyer.token)).list);
    await page.load();
    assert.equal(page.data.referenceId, b);
    const request = wx.request;
    let release;
    wx.request = options => request({...options, success:r => {
      if (options.url.endsWith('/shop/compare') && !release) release = () => options.success(r);
      else options.success(r);
    }});
    const old = page.onReference(tap({id:c}));
    await idle();
    assert.ok(release);
    await page.onReference(tap({id:d}));
    release();
    await old;
    assert.equal(page.data.referenceId, d);
    assert.match(page.data.list[0].delta, /^低 .*4,000\.02/);
    page.onDifference();
    await page.onRemove(tap({id:d}));
    assert.equal(page.data.referenceId, b);
    assert.ok(page.data.onlyDifference);
    await page.onRemove(tap({id:b}));
    assert.ok(!page.data.onlyDifference);
    load('utils/auth').saveSession({token:peer.token, user:await call('GET','/auth/me',{},peer.token)});
    await idle();
    assert.equal(page.data.list.length, 0);
    assert.equal(selection.current().length, 0);
  });
};
