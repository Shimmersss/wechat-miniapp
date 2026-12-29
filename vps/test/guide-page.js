const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');

module.exports = async function guidePage(t, {app,boss,session,sales,warehouse,operator,manager,engineer,customer}) {
  const profile = 'packages/staff/profile/index', guide = 'packages/staff/guide/index';
  const desk = 'packages/staff/dashboard/index';
  const open = (sub, route, actor, extra={}) => openPage(sub, {app, token:actor.token, route, ...extra});

  await t.test('七个岗位的工具和指南走同一权限清单，指南搜索本地完成，跳转不带原词或隐私字段', async sub => {
    const finance = await session({role:'finance'});
    for (const actor of [boss,sales,warehouse,operator,finance,manager,engineer]) {
      const d = await open(sub,profile,actor);
      const p = d.page;
      const allowed = d.load('packages/staff/dashboard/tools').forUser(p.data.user);
      assert.deepEqual(p.data.groups.flatMap(g=>g.items.map(i=>i.key)).sort(),Array.from(allowed,t=>t.key).sort());
      assert.equal(p.data.canGuide,true);
      if (actor === warehouse) {
        p.onChooseTool(tap({key:'scan'}));
        assert.equal(d.navigation.length,0);
      }
      p.onGuide();
      const {page:q,requests,storage} = await d.follow(guide);
      assert.ok(!q.data.accessBlocked);
      const ids = new Set(['verify', ...q.data.recommended.map(r=>r.id), ...q.data.list.map(r=>r.id)]);
      assert.equal(ids.size,1+q.data.recommended.length+q.data.list.length);
      assert.equal(q.entries.length,ids.size);
      assert.ok(q.entries.every(row=>allowed.some(item=>item.key===row.tool) || ['report','profile','dashboard'].includes(row.tool)));
      if (actor === warehouse) {
        assert.ok(!ids.has('refund') && !ids.has('checkout') && !ids.has('supplier'));
        assert.ok(ids.has('inspect') && ids.has('count'));
      }
      if (actor === sales) assert.ok(ids.has('checkout') && !ids.has('refund'));
      if (actor === finance) assert.ok(ids.has('refund') && ids.has('settle') && !ids.has('checkout'));
      if (actor === manager) assert.ok(ids.has('agent') && !ids.has('settle') && !ids.has('rank'));
      if (actor === engineer) assert.ok(ids.has('intake') && !ids.has('settle'));
      if (actor === operator) assert.ok(ids.has('order') && !ids.has('refund'));
      const before = requests.length;
      q.onType(tap({},'不外传的本机查找词'));
      assert.equal(q.data.list.length,0);
      q.onType(tap({},'断网怎么办'));
      assert.equal(q.data.list[0].id,'verify');
      q.onOpen(tap({id:'verify'}));
      assert.match(q.data.entry.note,/未知/);
      q.onClose();
      assert.equal(requests.length,before);
      assert.doesNotMatch(JSON.stringify(Array.from(storage)),/不外传的本机查找词/);
      q.onAll();
      q.onGroup(tap({group:'当班'}));
      assert.ok(q.data.list.every(r=>r.group==='当班'));
      q.onOpen(tap({id:'verify'}));
      q.onAction();
      q.onAction();
      const back = await d.follow(profile);
      assert.equal(back.page,p);
    }
  });

  await t.test('指南工具不可由传入的页面地址替换，导航失败可重试，返回原问题继续查阅',async sub=>{
    const d = await open(sub,desk,boss);
    d.page.onToggleMore();
    d.page.onGuide();
    assert.equal(d.page.data.moreOpen,false);
    const book = await d.follow(guide);
    const p = book.page;
    p.onType(tap({},'如何打印小票'));
    assert.equal(p.data.list[0].id,'receipt');
    p.onType(tap({},'库存盘点'));
    assert.equal(p.data.list[0].id,'count');
    p.onType(tap({},'只退差价'));
    assert.equal(p.data.list[0].id,'refund');
    p.onOpen(tap({id:'refund',url:profile}));
    const go = d.wx.navigateTo;
    d.wx.navigateTo = options => options.fail({errMsg:'not available'});
    p.onAction();
    assert.match(d.toasts.pop(),/重试/);
    d.wx.navigateTo = go;
    p.onAction();
    p.onAction();
    const result = await d.follow('packages/staff/sales/list');
    assert.ok(!result.page.data.accessBlocked);
    assert.equal(d.navigation.at(-1),'/packages/staff/sales/list');
    result.page.$back();
    const back = await d.follow(guide);
    assert.equal(back.page.data.entry.id,'refund');
    back.page.onClose();
    assert.equal(back.page.data.input,'只退差价');
    const denied = await open(sub,guide,warehouse,{query:{topic:'refund'}});
    assert.equal(denied.page.data.entry,null);
    denied.page.onOpen(tap({id:'refund'}));
    denied.page.onAction();
    assert.equal(denied.navigation.length,0);
    denied.page.onOpen(tap({id:'label'}));
    assert.ok(denied.page.data.entry);
    const user = denied.page.data.user;
    denied.load('utils/auth').saveSession({user:{...user,permissions:[]},token:warehouse.token});
    assert.ok(denied.page.data.accessBlocked);
    denied.page.onAction();
    assert.equal(denied.navigation.length,0);
    const visitor = await open(sub,guide,customer);
    assert.ok(visitor.page.data.accessBlocked);
    assert.equal(visitor.page.data.entry,null);
  });

  await t.test('单项授权和字段可见性共同控制入口，过时的本机记录不跳到其他单据',async sub=>{
    const d = await open(sub,profile,boss);
    const tools = d.load('packages/staff/dashboard/tools');
    const {PERM} = d.load('constants/roles');
    const catalog = d.load('packages/staff/guide/catalog');
    const custom = {...d.page.data.user,visibleFields:[],permissions:[PERM.PURCHASE_MANAGE,PERM.SUPPLIER_VIEW,PERM.STOCKTAKE,PERM.LABEL_PRINT]};
    assert.deepEqual(Array.from(tools.forUser(custom),t=>t.key).sort(),['lookup','parcels','purchase']);
    assert.ok(catalog.available(custom).every(t=>!['order','label','supplier','count','inspect','agenda'].includes(t.id)));
    custom.visibleFields=['supplier'];
    assert.ok(catalog.available(custom).some(t=>t.id==='order'));
    assert.equal(catalog.available({...custom,permissions:[]}).length,0);
    const pending = d.load('utils/sales-pending');
    const user = d.page.data.user;
    const record = pending.begin(user,'sale');
    assert.equal(d.page.data.urgent[0].key,'pendingSale');
    assert.equal(d.page.data.badges.scan,'1');
    d.wx.removeStorageSync(pending.keyFor(user,'sale'));
    d.page.onVerify(tap({key:'pendingSale'}));
    assert.deepEqual(d.page.data.urgent,[]);
    assert.equal(d.navigation.length,0);
    assert.match(d.toasts.pop(),/变化/);
    pending.finish(user,record);
  });
};
