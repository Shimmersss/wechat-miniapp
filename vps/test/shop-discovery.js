const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const discoveryUI = require('./discovery-page');
const { PRICE_RANGES, BATTERY_OPTIONS } = require('../../miniprogram/constants/shop-ranges');

module.exports = async function discovery(t, {app, owner, session, call, boss}) {
  const peer = await session(), buyer = await session();
  await owner.query("UPDATE users SET role='peer' WHERE id=$1", [peer.user.id]);
  const model = (await owner.query("SELECT id,name,brand FROM models m WHERE category_id='phone' AND NOT EXISTS (SELECT FROM units WHERE model_id=m.id) ORDER BY id LIMIT 1")).rows[0];
  const {rows} = await owner.query(`
    INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,serial_no,no_serial_reason,lot_id,
      inbound_operator_id,template_snapshot,attributes,share_flags,internal_note,created_at)
    SELECT $1,'in_stock',CASE WHEN i IN (2,4) THEN 'new' ELSE 'used' END,412,
      (ARRAY[3999.99,1789,2000,6000,1999.99,8000,1777,8888])[i],1200+i,1320,
      CASE WHEN i>2 THEN 'DISCOVERY-EXAMPLE-'||i END,CASE WHEN i<=2 THEN '无序列号批次' END,CASE WHEN i<=2 THEN $2::uuid END,
      (SELECT inbound_operator_id FROM units LIMIT 1),
      jsonb_build_object('fields','[{"key":"storage","visibility":["peer","customer"]},
          {"key":"color","visibility":["customer"]},{"key":"grade","visibility":["peer","customer"]},
          {"key":"battery","visibility":["customer","peer"]}]'::jsonb ||
          CASE WHEN i=5 THEN '[{"key":"ram","visibility":["internal","customer"]}]'::jsonb ELSE '[]' END),
      jsonb_build_object('storage',CASE WHEN i%2=0 THEN '256G' ELSE '512G' END,
        'color',(ARRAY['青色','墨色','白色','青色','白色','灰色','客群外','未上架'])[i],
        'grade',CASE WHEN i IN (1,3,4) THEN '95新' ELSE '准新' END,'ram','隐藏内存',
        'battery',(ARRAY['99%','95','0','81','未检测','100','97','76'])[i]),
      jsonb_build_object('showInShop',i NOT IN (7,8),'sharePeer',i NOT IN (6,8)),
      '员工说明',now()+i*interval '1 second'
    FROM generate_series(1,8) i RETURNING id`, [model.id, randomUUID()]);
  const read = (type, params = {}, token = buyer.token, headers = {}, status = 200) =>
    call('GET', '/shop/' + type, params, token, status, headers);
  const directory = async (token, headers) => (await read('categories', {}, token, headers))
    .flatMap(c => c.brands.flatMap(b => b.series.flatMap(s => s.models))).find(m => m.id === model.id);
  const verify = async (filter, token, headers = {}) => {
    const q = {modelId:model.id, ...filter};
    const count = async patch => (await read('units', {...q, ...patch, countOnly:true}, token, headers)).total;
    const preview = await read('facets', q, token, headers);
    const actual = await read('units', q, token, headers);
    assert.equal(preview.total, actual.total);
    assert.equal(preview.minPrice, actual.total ? Math.min(...actual.list.map(x => x.price)) : null);
    assert.equal(preview.maxPrice, actual.total ? Math.max(...actual.list.map(x => x.price)) : null);
    for (const [key, n] of Object.entries(preview.clear)) {
      const patch = key === 'price' ? {priceMin:'', priceMax:''} : {[key]:''};
      assert.equal(n, await count(patch), 'clear ' + key);
    }
    for (const [key, choices] of Object.entries(preview.values))
      for (const row of choices) assert.equal(row.count, await count({[key]:row.value}), key + ' ' + row.value);
    for (const [i, item] of PRICE_RANGES.slice(1).entries())
      assert.equal(preview.priceCounts[i], await count({priceMin:item.min, priceMax:item.max}));
    for (const [i, item] of BATTERY_OPTIONS.slice(1).entries())
      assert.equal(preview.batteryCounts[i], await count({batteryMin:item.value}));
    assert.doesNotMatch(JSON.stringify(preview), /员工说明|隐藏内存|未上架|DISCOVERY-|cost|wholesale|retail|serial|id"/);
    return preview;
  };

  await t.test('切换单项与清空的款数逐项等于真实列表，跨新旧批次和分币边界取对应的代表卡片', async () => {
    const result = await verify({}, buyer.token);
    assert.deepEqual(result.priceCounts, [1, 2, 0, 1, 1]);
    assert.deepEqual(result.batteryCounts, [1, 2, 2, 2, 3]);
    assert.equal(result.total, 5);
    assert.equal(result.minPrice, 1999.99);
    assert.doesNotMatch(JSON.stringify(result), /客群外/);
    const filtered = await verify({condition:'used', color:'青色', storage:'512G', grade:'95新', priceMax:'3999.99', batteryMin:95}, buyer.token);
    assert.equal(filtered.total, 1);
    assert.equal(filtered.minPrice, 3999.99);
    const empty = await verify({color:'白色', batteryMin:'90'}, buyer.token);
    assert.equal(empty.total, 0);
    assert.equal(empty.clear.batteryMin, 2);
    const next = await verify({condition:'new', storage:'256G'}, buyer.token);
    assert.equal(next.total, 2);
    assert.equal(next.minPrice, 1789);
    const info = await directory(buyer.token);
    assert.deepEqual([info.price, info.usedPrice, info.newPrice, info.total, info.fresh, info.used], [1999.99, 1999.99, 1789, 5, 2, 4]);
  });

  await t.test('同行、零售、零电量与未公开属性不互串，不采纳外部指定的可见范围或统计分段', async () => {
    const result = await verify({audience:'customer', flag:'showInShop', p_shared:'[]', budgets:'[]'}, peer.token);
    assert.equal(result.minPrice, 1201);
    assert.equal(result.values.color, undefined);
    assert.equal((await directory(peer.token)).newPrice, 1202);
    for (const [token, filter] of [[peer.token, {keyword:'青色'}], [peer.token, {color:'白色'}], [buyer.token, {keyword:'隐藏内存'}]]) {
      const q = {modelId:model.id, ...filter};
      assert.equal((await read('units', q, token)).total, 0);
      assert.equal((await read('facets', q, token)).total, 0);
    }
    assert.equal((await read('facets', {modelId:model.id, batteryMin:0})).total, 4);
    for (const q of [{priceMin:10,priceMax:'9.99'},{batteryMin:'100.1'},{condition:'other'},{color:'a'.repeat(81)},{brandKey:'missing'}]) {
      await read('facets', q, peer.token, {}, 400);
      await read('units', q, buyer.token, {}, 400);
    }
  });

  await t.test('同批两件分享按链接逐台统计，分享与身份不同仍只读分享价，撤销立即停止', async sub => {
    const unitIds = rows.slice(0,2).map(r => r.id);
    for (const [channel, token, min] of [['customer', peer.token, 1789], ['peer', peer.token, 1201]]) {
      const link = await call('POST', '/share/links', {channel, unitIds}, boss.token);
      const headers = {'X-Channel': link.shareId};
      if (channel === 'peer') {
        for (const path of ['facets','categories','units']) await read(path, {}, buyer.token, headers, 403);
      }
      const result = await verify({keyword:'G'}, token, headers);
      assert.equal(result.total, 2);
      assert.equal(result.minPrice, min);
      assert.equal(!!result.values.color, channel === 'customer');
      const row = await directory(token, headers);
      assert.equal(row.total, 2);
      assert.equal(row.price, min);
      await sub.test(channel + ' 链接内清空筛选不退出分享，点浏览全部后才切换', test =>
        discoveryUI.verifyShare(test, {app, token, unitIds, min, shareId:link.shareId}));
      await call('PATCH', '/share/links/'+link.shareId+'/revoke', {reason:'结束选购'}, boss.token);
      for (const path of ['facets','categories','units']) await read(path, {}, token, headers, 404);
    }
  });
  await discoveryUI(t, {app, call, buyer, peer, owner, model});
  await require('./search-page')(t, {app, call, buyer, peer, model, boss, rows});
  await require('./shortlist')(t, {app, call, buyer, peer, owner, model, rows});
};
