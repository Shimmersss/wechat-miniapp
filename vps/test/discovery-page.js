const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');

module.exports = async function discoveryUI(t, {app, call, buyer, peer, owner, model}) {
  const query = {modelId:model.id, modelName:model.name, modelCategory:'phone'};
  const open = async (sub, route = 'packages/shop/search/index', filters = query) => {
    const d = await openPage(sub, {app, call, route, query:filters, token:buyer.token});
    const {page} = d;
    const widget = d.mount(route.startsWith('pages/') ? '#filter' : '#search-filter', 'components/shop-filter/index',
      {value:page.data.filters, keyword:page.data.input || '', names:page.data.names || {}},
      {change:'onFilterChange', overlay:'onFilterOverlay'});
    return {...d, widget};
  };

  await t.test('搜索表单取消不改列表，零结果建议保留其他条件，逐个清除标签和新旧筛选互不影响', async sub => {
    const {page, widget, idle} = await open(sub);
    assert.equal(page.data.total, 5);
    await widget.onPanel();
    assert.equal(widget.data.previewTotal, 5);
    assert.ok(page.data.filterVisible);
    widget.onPick(tap({field:'storage', value:'512G'}));
    widget.onPriceInput(tap({field:'priceMin'}, '4567.80'));
    widget.onPriceInput(tap({field:'priceMax'}, '3999'));
    assert.match(widget.data.invalid, /最低/);
    assert.equal(widget.data.previewTotal, null);
    widget.onMask();
    assert.ok(!page.data.filterVisible);
    assert.equal(page.data.filters.storage, '');
    await widget.onPanel();
    widget.onPick(tap({field:'color', value:'白色'}));
    widget.onPick(tap({field:'batteryMin', value:'90'}));
    await widget.onRetry();
    assert.equal(widget.data.previewTotal, 0);
    assert.equal(widget.data.relax[0].count, 2);
    widget.onRelax();
    await idle();
    assert.equal(page.data.total, 2);
    assert.equal(page.data.tags.length, 2);
    const kept = page.data.tags.find(t => t.key !== 'modelId');
    assert.ok(kept);
    await page.onRemoveTag(tap({key:kept.key}));
    assert.equal(page.data.total, 5);
    assert.equal(page.data.tags.length, 1);
    widget.sync({value:page.data.filters});
    await widget.onPanel();
    widget.onPick(tap({field:'condition',value:'new'}));
    widget.onPriceRange(tap({index:0}));
    await widget.onRetry();
    assert.equal(widget.data.previewTotal, 1);
    widget.onConfirm();
    await idle();
    assert.equal(page.data.total, 1);
    assert.equal(page.data.list[0].price, 1789);
    assert.equal(page.data.filters.priceMax, '1999.99');
    await page.onRemoveTag(tap({key:'price'}));
    assert.equal(page.data.total, 2);
    assert.equal(page.data.filters.priceMax, '');
  });

  await t.test('切换非手机型号自动撤下电池条件，返回上层草稿保留预算，重置不恢复旧品牌', async sub => {
    const item = (await owner.query(`INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,
      serial_no,inbound_operator_id,template_snapshot,attributes,share_flags)
      SELECT m.id,'in_stock','used',10,99,88,90,'DISCOVERY-ACCESSORY',
      (SELECT inbound_operator_id FROM units LIMIT 1),'{"fields":[]}','{}','{"showInShop":true}'
      FROM models m WHERE category_id<>'phone' ORDER BY m.id LIMIT 1 RETURNING model_id`)).rows[0];
    assert.ok(item);
    const {page, widget, idle} = await open(sub, 'pages/shop/index', {});
    await page.onBrandTap(tap({key:'apple'}));
    widget.sync({value:page.data.filters});
    await widget.onPanel();
    widget.onPriceInput(tap({field:'priceMax'}, '2000'));
    widget.onPick(tap({field:'batteryMin',value:'95'}));
    await widget.onOpenModel();
    widget.onCloseModel();
    assert.equal(widget.data.draft.priceMax, '2000');
    assert.equal(widget.data.draft.batteryMin, '95');
    await widget.onOpenModel();
    const record = widget.catalog.rows.find(row => row.model.id === item.model_id);
    assert.ok(record);
    widget.onKind(tap({value:record.category}));
    const index = widget.data.models.findIndex(m => m.id === item.model_id);
    assert.ok(index >= 0);
    widget.onModel(tap({index}));
    await widget.onConfirmModel();
    assert.equal(widget.data.draft.modelCategory, record.category);
    assert.equal(widget.data.draft.brandKey, '');
    assert.equal(widget.data.draft.batteryMin, '');
    assert.equal(widget.data.draft.priceMax, '2000');
    assert.ok(widget.data.previewTotal >= 1);
    assert.ok(!widget.data.groups.some(group => group.field === 'batteryMin'));
    widget.onConfirm();
    await idle();
    assert.equal(page.data.filters.modelId, item.model_id);
    assert.equal(page.data.tags.length, 2);
    widget.sync({value:page.data.filters});
    await widget.onPanel();
    await widget.onReset();
    assert.equal(widget.data.draft.brandKey, '');
    assert.equal(widget.data.draft.modelId, '');
    widget.onConfirm();
    await idle();
    assert.equal(page.data.tags.length, 0);
    assert.equal(page.data.filtered, false);
  });

  await t.test('首页横排条件可单独移除，恢复默认时清空排序和筛选', async sub => {
    const {page,widget,idle} = await open(sub, 'pages/shop/index', {});
    const total=page.data.total;
    await page.onBrandTap(tap({key:'apple'}));
    widget.sync({value:page.data.filters});
    await widget.onPanel();
    widget.onPick(tap({field:'storage',value:'512G'}));
    await widget.onRetry();
    widget.onConfirm();
    await idle();
    widget.sync({value:page.data.filters});
    widget.onSort(tap({sort:'price'}));
    await idle();
    assert.equal(page.data.filters.sort,'price_asc');
    assert.ok(page.data.tags.some(tag=>tag.key==='storage'));
    await page.onRemoveTag(tap({key:'storage'}));
    assert.equal(page.data.filters.brandKey,'apple');
    assert.equal(page.data.filters.sort,'price_asc');
    assert.equal(page.data.tags.length,1);
    await page.onReset();
    assert.equal(page.data.total,total);
    assert.equal(page.data.filters.sort,'');
    assert.equal(page.data.filtered,false);
    assert.equal(page.data.scoped,false);
    assert.equal(page.data.tags.length,0);
  });

  await t.test('迟到的预览不得覆盖后一次点选，切换同行账号立即关闭面板并清空旧渠道型号', async sub => {
    const {page, widget, wx, load, idle} = await open(sub);
    const request = wx.request;
    let release;
    wx.request = options => request({...options, success:r => {
      if (options.url.endsWith('/shop/facets') && !release) release = () => options.success(r);
      else options.success(r);
    }});
    const old = widget.onPanel();
    await idle();
    assert.ok(release);
    widget.onPick(tap({field:'color',value:'白色'}));
    await widget.onRetry();
    assert.equal(widget.data.previewTotal, 2);
    release();
    await old;
    assert.equal(widget.data.previewTotal, 2);
    await widget.onOpenModel();
    load('utils/auth').saveSession({token:peer.token, user:await call('GET','/auth/me',{},peer.token)});
    await idle();
    assert.ok(!widget.data.open && !widget.data.modelOpen && !page.data.filterVisible);
    assert.equal(widget.data.models.length, 0);
    assert.equal(page.data.tags.length, 0);
    assert.equal(page.data.filters.modelId, '');
    assert.ok(page.data.list.length);
    assert.ok(page.data.list.every(row => row.priceType === 'wholesale'));
  });
};

module.exports.verifyShare = async function verifyShare(t, {app, token, unitIds, min, shareId}) {
  const {page, load, idle} = await openPage(t, {app, token, route:'pages/shop/index'});
  const channel = load('utils/channel');
  const all = page.data.total;
  assert.ok(all > unitIds.length);
  page.onHide();
  channel.captureFromLaunch({query:{s:shareId}});
  await page.onShow();
  await idle();
  assert.equal(page.data.scoped, true);
  await page.setFilters({...page.data.filters, sort:'price_desc', priceMin:'7000'});
  assert.equal(page.data.error, '');
  assert.equal(page.data.total, 0);
  await page.onReset();
  assert.equal(channel.getHeaderValue(), shareId);
  assert.equal(page.data.scoped, true);
  assert.equal(page.data.filtered, false);
  assert.equal(page.data.homeBlocks.length, 0);
  assert.equal(page.data.spotlight.length, 0);
  assert.deepEqual(Array.from(page.data.list, u => u.id).sort(), unitIds.slice().sort());
  assert.equal(Math.min(...page.data.list.map(u => u.price)), min);
  const share = page.onShareAppMessage();
  assert.ok(share.path.endsWith('?s='+shareId));
  assert.equal((await share.promise).path, share.path);
  const network = load('api/index').share;
  const original = network.resolve;
  try {
    network.resolve = async () => { throw new Error('连接中断'); };
    const fallback = await page.onShareAppMessage().promise;
    assert.equal(fallback.path, share.path);
    assert.equal(fallback.imageUrl, '/assets/images/share-cover.png');
  } finally { network.resolve = original; }
  await page.onBrowseAll();
  assert.equal(page.data.scoped, false);
  assert.equal(channel.getHeaderValue(), '');
  assert.equal(page.data.total, all);
};
