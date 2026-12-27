const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');

module.exports = async function searchUI(t, {app, call, buyer, peer, model, boss, rows}) {
  const route = 'packages/shop/search/index';
  const query = {modelId:model.id, modelName:model.name, modelCategory:'phone'};
  const open = (sub, options = {}) => openPage(sub, {app, call, route, query, token:buyer.token, ...options});
  const submit = (page, word) => {
    page.onInput(tap({},word));
    return page.onSearch();
  };
  const raw = '二手 512GB 电池93% 4千以内 95新';

  await t.test('零匹配建议按公开规格取真实样机，点击才应用，原词、价格上下限与型号能一起还原', async sub => {
    const {page:p, mount, navigation, requests} = await open(sub);
    const base = {...p.data.filters, priceMin:'3000', priceMax:'7000', storage:'256G', sort:'price_desc'};
    await p.onFilterChange({detail:base});
    await submit(p,raw);
    assert.equal(p.data.total,0);
    assert.equal(p.data.input,raw);
    assert.equal(p.data.ideas.length,1);
    assert.equal(p.data.ideas[0].replacing,true);
    assert.equal(p.data.ideas[0].count,1);
    assert.equal(p.data.samples[0].id,rows[0].id);
    assert.equal(p.data.samples[0].price,3999.99);
    assert.doesNotMatch(JSON.stringify(p.data.samples), /DISCOVERY-|隐藏内存|员工说明|cost|wholesale|serial|internal/i);
    assert.deepEqual(p.data.filters,base);
    const index = tap({index:0});
    await p.onSuggestion(index);
    assert.equal(p.data.total,1);
    assert.equal(p.data.list[0].id,rows[0].id);
    assert.equal(p.data.input,'');
    assert.equal(p.data.restoreText,raw);
    assert.equal(p.data.ideas.length,0);
    assert.equal(p.data.samples.length,0);
    assert.deepEqual(p.data.filters,{...base, condition:'used', storage:'512G', batteryMin:'93', priceMax:'4000', grade:'95新'});
    const widget = mount('#search-filter','components/shop-filter/index',{value:p.data.filters,keyword:''});
    await widget.onPanel();
    const battery = widget.data.groups.find(row => row.field === 'batteryMin');
    assert.equal(battery.options.find(row => row.value === '93').count,1);
    widget.onMask();
    await p.onRestoreQuery();
    assert.equal(p.data.input,raw);
    assert.deepEqual(p.data.filters,base);
    assert.equal(p.data.restoreText,'');
    p.onSample(tap({id:rows[1].id}));
    assert.equal(navigation.length,0);
    p.onSample(tap({id:rows[0].id}));
    assert.equal(navigation.length,1);
    assert.ok(navigation[0].endsWith('?id='+rows[0].id));
    assert.ok(requests.every(r => r.method === 'GET'));
  });

  await t.test('预算、放宽一项和切回全店的款数与真实结果相同，原文有结果时不查建议', async sub => {
    const {page:p, requests} = await open(sub,{query:{}});
    const budgets = p.data.budgets;
    assert.ok(budgets.length >= 4);
    for (const [index, item] of budgets.entries()) {
      await p.onBudget(tap({index}));
      assert.equal(p.data.total,item.count);
      assert.equal(p.data.filters.priceMin,item.min);
      assert.equal(p.data.filters.priceMax,item.max);
      await p.onResetAll();
    }
    const base = {...p.data.filters,...query,color:'白色',batteryMin:'90'};
    await p.setFilters(base);
    assert.equal(p.data.total,0);
    assert.equal(p.data.simpler.length,2);
    for (const [index, item] of p.data.simpler.entries()) {
      await p.onLoosen(tap({index}));
      assert.equal(p.data.total,item.count);
      assert.equal(p.data.filters[item.key],'');
      assert.equal(p.data.filters.modelId, model.id);
      await p.setFilters(base);
    }
    await p.setFilters({...base, color:'', batteryMin:''});
    const from = requests.length;
    await submit(p,'512G');
    assert.ok(p.data.total > 0);
    assert.equal(p.data.ideas.length,0);
    assert.equal(requests.slice(from).filter(req=>req.url.endsWith('/shop/facets')).length,0);
    assert.equal(requests.slice(from).filter(req=>req.url.endsWith('/shop/units')).length,1);
  });

  await t.test('常用条件重进仍可用，未保存任何报价和链接，同行或分享进入后不读取原账号条件和历史', async sub => {
    const storage = new Map();
    const first = await open(sub,{storage});
    await submit(first.page,raw);
    await first.page.onSuggestion(tap({index:0}));
    first.page.onBookmark();
    assert.ok(first.page.data.bookmarked);
    const key = first.page.savedKey();
    const savedRow = storage.get(key)[0];
    assert.deepEqual(Object.keys(savedRow).sort(), ['filters','keyword','names']);
    assert.doesNotMatch(JSON.stringify(savedRow), /3999|1201|https|thumbUrl|serial|DISCOVERY-|员工说明|[Tt]oken/);
    assert.ok(first.page.data.history.includes(raw));
    const {page:p, load, idle, requests} = await open(sub,{storage,query:{}});
    assert.equal(p.data.stored.length,1);
    assert.ok(p.data.history.includes(raw));
    const before = requests.length;
    await p.onSaved(tap({index:0}));
    assert.ok(p.data.bookmarked);
    assert.equal(p.data.total,1);
    assert.equal(p.data.list[0].price,3999.99);
    assert.ok(requests.slice(before).some(r=>r.url.endsWith('/shop/units')));
    const login = async person => {
      load('utils/auth').saveSession({ token:person.token, user:await call('GET','/auth/me',{},person.token) });
      await idle();
    };
    await login(peer);
    assert.deepEqual(p.data.stored,[]);
    assert.deepEqual(p.data.history,[]);
    assert.equal(p.data.filters.modelId,'');
    assert.ok(p.data.list.every(item=>item.priceType==='wholesale'));
    await submit(p,'电池93% 512GB 1500以内');
    assert.ok(p.data.samples.length > 0);
    assert.ok(p.data.samples.every(item=>item.priceType==='wholesale'));
    assert.doesNotMatch(JSON.stringify(p.data.samples), /青色|白色|3999.99/);
    await login(buyer);
    assert.equal(p.data.stored.length,1);
    const share = await call('POST','/share/links',{channel:'customer',unitIds:rows.slice(0,2).map(row=>row.id)},boss.token);
    p.onHide();
    load('utils/channel').captureFromLaunch({query:{s:share.shareId}});
    await p.onShow();
    assert.ok(p.data.scoped);
    assert.deepEqual(p.data.stored,[]);
    assert.deepEqual(p.data.history,[]);
    assert.equal(p.data.total,2);
    assert.equal(p.savedKey(),'');
    assert.equal(p.historyKey(),'');
    await submit(p,raw);
    assert.equal(p.data.samples.length,1);
    assert.equal(p.data.samples[0].id,rows[0].id);
    await p.onSuggestion(tap({index:0}));
    assert.equal(p.data.total,1);
    assert.equal(p.data.canBookmark,false);
    p.onBookmark();
    assert.deepEqual(p.data.history,[]);
    assert.equal(storage.get(key).length,1);
    await p.onResetAll();
    assert.equal(p.data.total,2);
    p.onHide();
    load('utils/channel').clear();
    await p.onShow();
    p.onManageSaved();
    p.onSaved(tap({index:0}));
    assert.equal(p.data.managing,false);
    assert.equal(p.data.stored.length,0);
    assert.ok(!storage.has(key));
    assert.ok(p.data.history.includes(raw));
    p.onClearHistory();
    assert.deepEqual(p.data.history,[]);
    assert.ok(!storage.has(p.historyKey()));
    await call('PATCH','/share/links/'+share.shareId+'/revoke',{reason:'搜索验收结束'},boss.token);
  });

  await t.test('常用条件不静默覆盖，满 8 组或本地存储异常时保留原状态', async sub => {
    const {page:p,storage,wx,toasts} = await open(sub);
    const key = p.savedKey();
    const set = wx.setStorageSync;
    wx.setStorageSync = () => { throw Error(); };
    p.onBookmark();
    assert.equal(p.data.bookmarked,false);
    assert.match(toasts.pop(),/存储/);
    wx.setStorageSync = set;
    for (let i=0; i<8; i++) {
      await p.setFilters({...p.data.filters,priceMin:String(i)});
      p.onBookmark();
      assert.ok(p.data.bookmarked);
    }
    const rows = storage.get(key);
    await p.setFilters({...p.data.filters,priceMin:'8'});
    p.onBookmark();
    assert.match(toasts.pop(),/最多保存/);
    assert.equal(p.data.bookmarked,false);
    assert.equal(p.data.stored.length,8);
    assert.deepEqual(storage.get(key),rows);
    const get = wx.getStorageSync;
    wx.getStorageSync = storageKey => {
      if (storageKey === key) throw Error();
      return get(storageKey);
    };
    p.onBookmark();
    assert.match(toasts.pop(),/核对/);
    assert.deepEqual(storage.get(key),rows);
    wx.getStorageSync = get;
    p.saveHistory('123456789012345');
    assert.deepEqual(p.data.history,[]);
    p.saveHistory('512G');
    wx.removeStorageSync = () => { throw Error(); };
    p.onClearHistory();
    assert.match(toasts.pop(),/清空/);
    assert.deepEqual(p.data.history,['512G']);
  });

  await t.test('迟到的容量建议与样机不会覆盖新输入、已离开页面或切换身份后的列表', async sub => {
    const {page:p, wx, load, idle} = await open(sub);
    const request = wx.request;
    let release;
    wx.request = options => request({...options, success:result => {
      if (!release && options.url.endsWith('/shop/facets')) release = () => options.success(result);
      else options.success(result);
    }});
    const old = submit(p,raw);
    await idle();
    assert.ok(release);
    await submit(p,'白色');
    assert.equal(p.data.total,2);
    release();
    await old;
    assert.deepEqual(p.data.ideas,[]);
    assert.equal(p.data.input,'白色');
    wx.request = options => request({...options, success:result => {
      if (options.url.endsWith('/shop/units') && options.data.pageSize === 2) release = () => options.success(result);
      else options.success(result);
    }});
    for (const hide of [true,false]) {
      release = null;
      const late = submit(p,raw);
      await idle();
      assert.ok(release);
      if (hide) p.onHide();
      else load('utils/auth').saveSession({token:peer.token, user:await call('GET','/auth/me',{},peer.token)});
      release();
      await late;
      await idle();
      assert.deepEqual(p.data.samples,[]);
      assert.deepEqual(p.data.ideas,[]);
      if (hide) {
        p.setData({input:'白色'});
        await p.onShow();
      }
    }
    assert.ok(p.data.list.length && p.data.list.every(row => row.priceType === 'wholesale'));
    assert.deepEqual(p.data.history,[]);
  });
};
