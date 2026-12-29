const assert = require('node:assert/strict');
const { isImei } = require('../../miniprogram/utils/validate');
const { validateValues } = require('../../miniprogram/utils/template');

function code(n, tac = '99000310') {
  const prefix = tac + String(n).padStart(6, '0');
  return Array.from({ length: 10 }, (_, digit) => prefix + digit).find(isImei);
}

module.exports = async function inboundFlow(t, context) {
  const { call, owner, boss, warehouse, sales, customer, session } = context;
  const api = (path, body, status = 200, token = boss.token) => call('POST', path, body, token, status);
  const verify = (units, extra = {}, ...rest) => api('/inbound/verify', { modelId: 'iphone-air', units, ...extra }, ...rest);
  const supplier = await api('/suppliers', { name: '入库核验供应商' });
  const device = (category,name,values) => api('/models', {
    category, name, series: '登记系列', brandLabel: '仓储测试', ...values
  });
  const phone = await device('phone','登记手机',{ tacs: ['99000311'], tacSource: '验收记录' });
  const cable = await device('accessory','编织数据线');
  const other = await device('accessory','充电转接件');
  const tablet = await device('tablet','登记平板');
  const form = await call('GET','/models/'+cable.id+'/form',{},boss.token);
  const attrs = { color: '黑色', grade: '99新' };
  const common = {
    modelId: cable.id, supplierId: supplier.id, templateVersion: form.version, attributes: attrs, cost: '4.01',
    retail: '7.20', wholesale: '5.10', agentBase: '5.20', inspectionConfirmed: true,
    flags: { showInShop: false, shareAgent: false, sharePeer: false }
  };
  const unit = (key, fields = {}, status, token) => api('/inbound/units',
    { ...common, noSerialReason: '包装没有串码', requestKey: key, ...fields }, status, token);
  const check = (key, kind = 'single', status, token) =>
    api('/inbound/reconcile', { kind, requestKey: key }, status, token);
  await t.test('整批核验标记主副卡交叉冲突、校验位、已核准型号及分类规则，不吐出设备编码', async () => {
    const a = code(1), b = code(2), c = code(3, '99000311');
    const rows = [{ imei1: a }, { imei1: b, imei2: a }, { imei1: '123' }, { imei1: c }, { imei1: code(4) }];
    const result = await verify(rows);
    assert.equal(result.validCount, 1);
    assert.deepEqual(result.list.map(x => x.index), [0,1,2,3,4]);
    assert.match(result.list[0].message,/第 2 台/);
    assert.match(result.list[1].message,/第 1 台/);
    assert.match(result.list[2].message,/校验位/);
    assert.match(result.list[3].message,/登记手机/);
    assert.ok(result.list[4].valid);
    assert.doesNotMatch(JSON.stringify(result), /\d{15}|[cC]ost|supplier|conflictUnitId/);
    const matched = await verify([{ imei1: c }], { modelId: phone.id });
    assert.equal(matched.list[0].verifiedModel, phone.name);
    assert.ok(matched.list[0].valid);
    const pads = await verify([{ imei1: a }, { serialNo: 'ABCD' }, { imei1: b, serialNo: 'XYZ-1' },
      { noSerialReason: '包装未标注' }, {}, { serialNo: '短' }, { imei2: code(7) }], { modelId: tablet.id });
    assert.deepEqual(pads.list.map(x => x.valid), [true,true,true,true,false,false,false]);
    const duplicate = await verify([{ serialNo:'Ab123' },{ serialNo:' AB123 ' }],{ modelId: cable.id });
    assert.equal(duplicate.validCount, 0);
    await verify(rows, { templateVersion: 9999 }, 409);
    await verify([], {}, 400);
    await verify(Array(101).fill(rows[0]), {}, 400);
    await verify(rows, {}, 403, sales.token);
    await verify(rows, {}, 403, customer.token);
    await verify(rows, {}, 200, warehouse.token);
    await unit('new_stock_forbidden', {}, 403, warehouse.token);
    await unit('new_stock_forbidden', {}, 403, sales.token);
    await check('new_stock_forbidden', 'single', 403, customer.token);
    assert.ok(validateValues([{ key:'d', type:'date', label:'日期' }], { d:'2024-40-91' }));
  });
  await t.test('定价按分保证目标毛利率，支持零值、分渠道、舍入临界、越界与旧版', async () => {
    const price = (d, status) => api('/pricing/suggest', { cost:'100.01', ...d }, status);
    const quote = await price({ retailMargin:'25', wholesaleProfit:'5.92' });
    assert.deepEqual(quote,{ retail:133.35, retailProfit:33.34, wholesale:105.93, wholesaleProfit:5.92,
      agentBase:105.93, agentProfit:5.92 });
    assert.equal((await price({ cost:0, retailMargin:0 })).retail, 0);
    assert.equal((await price({ cost:1, agentMargin:'99.99' })).agentBase, 10000);
    assert.equal((await price({ targetProfit:'12.30' })).retail,112.31);
    for (const args of [{ cost:0, retailMargin:10 },{ retailMargin:100 },{ retailMargin:'0.005' },
      { retailMargin:'1.0', retailProfit:'1' },{ targetProfit:0, agentMargin:5 },
      { cost:'999999999999.99', wholesaleMargin:'0.01' }]) await price(args,400);
  });
  await t.test('按数量提交并发重放只记一批，同一人可核对，别人的核对与迟到请求互不影响', async () => {
    const key = 'received_stock_01', second = await session({ role: 'purchaser' });
    const summary = await verify([{ cost:'999999999999.99', noSerialReason:'包装未标注' }],{ quantity:100, modelId:cable.id });
    assert.equal(summary.totalCost,'99999999999999.00');
    assert.equal(summary.quantity,100);
    const [a,b] = await Promise.all([unit(key,{ quantity:3 }),unit(key,{ quantity:3 })]);
    assert.deepEqual(a,b);
    assert.equal(a.created,3);
    assert.equal(a.ids[0],a.id);
    const { rows } = await owner.query('SELECT id FROM units WHERE lot_id=$1',[a.lotId]);
    assert.deepEqual(rows.map(x => x.id).sort(), a.ids.slice().sort());
    assert.deepEqual(await check(key), { ...a,state:'committed' });
    await unit(key,{ quantity:4 },409);
    await check(key,'batch',409);
    assert.deepEqual(await check(key,'single',200,second.token),{ state:'closed' });
    assert.deepEqual(await check(key),{ ...a,state:'committed' });
    const closed = 'never_received_inbound';
    assert.equal((await check(closed)).state,'closed');
    assert.equal((await check(closed)).state,'closed');
    await unit(closed,{},409);
    await unit('short',{},400);
    const { rows:[record] } = await owner.query('SELECT * FROM inbound_submissions WHERE request_key=$1 AND receipt IS NOT NULL',[key]);
    assert.doesNotMatch(JSON.stringify(record),/包装没有串码|supplier|serialNo|4\.01/);
  });
  await t.test('百台清单一次核验，逐台差异保序，共用批次。后段冲突回滚前面全部设备、流水及回执', async () => {
    const units = Array.from({ length:100 }, (_,i) => ({
      serialNo:'sn-bulk-'+i, cost: i%2 ? '7.20':'1.00', attributes: i%2 ? { color:'白色' } : {}
    }));
    const checked = await verify(units.map(({ serialNo,cost })=>({ serialNo,cost })), { modelId:cable.id });
    assert.equal(checked.totalCost,'410.00');
    assert.equal(checked.validCount,100);
    const send = (key, entries, status) => api('/inbound/batch', { requestKey:key,common,units:entries },status);
    const key = 'new_bulk_stock_1';
    const response = await send(key,units);
    assert.equal(response.created,100);
    assert.deepEqual(await send(key,units),response);
    assert.deepEqual(await check(key,'batch'),{ state:'committed',...response });
    const { rows } = await owner.query(`
      SELECT u.serial_no,u.cost,u.attributes->>'color' color FROM units u JOIN inventory_ledger l ON l.unit_id=u.id
      WHERE u.lot_id=$1 ORDER BY array_position($2::uuid[],u.id)`,[response.lotId,response.ids]);
    assert.deepEqual(rows, units.map(u=>({ serial_no:u.serialNo.toUpperCase(),cost:u.cost,color:u.attributes.color||'黑色' })));
    const clash = [{ serialNo:units[0].serialNo }];
    assert.equal((await verify(clash,{ modelId:cable.id })).validCount,0);
    assert.equal((await verify(clash,{ modelId:other.id })).validCount,1);
    const fresh = { serialNo:'SN-ROLLED-BACK' };
    await send('wrong_quantity', [{ ...fresh, quantity:2 }],400);
    await send('wrong_model_id', [{ ...fresh, modelId:other.id }],400);
    await send('conflict_last', [fresh,...clash],409);
    const clean = await owner.query("SELECT (SELECT count(*) FROM units WHERE serial_no='SN-ROLLED-BACK') AS n,(SELECT count(*) FROM inbound_submissions WHERE request_key='conflict_last') AS recorded");
    assert.deepEqual(clean.rows,[{ n:'0',recorded:'0' }]);
    await send('conflict_last', [fresh],200);
    const shared = [{ serialNo:'SN-RACE-1' },{ serialNo:'SN-RACE-2' }];
    const buyer = await session({ role: 'purchaser' });
    const race = (k,values,token = boss.token) => context.app.inject({ method:'POST',url:'/api/v1/inbound/batch',
      headers:{ authorization:'Bearer '+token },payload:{ common,requestKey:k,units:values } });
    const attempts = await Promise.all([race('stock_race_first', shared),race('stock_race_second',shared.slice().reverse(),buyer.token)]);
    assert.deepEqual(attempts.map(r=>r.statusCode).sort(),[200,409]);
  });
  await require('./inbound-page')(t, { ...context, code, phone, cable, supplier, tablet });
};
