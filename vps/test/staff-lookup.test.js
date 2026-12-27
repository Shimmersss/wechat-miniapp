const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { parse, target } = require('../../miniprogram/packages/staff/lookup/records');
const { allowed } = require('../../miniprogram/packages/staff/lookup/rules');
const { ROLE_PERMISSIONS } = require('../../miniprogram/constants/roles');
const { encodeDeviceLabel } = require('../../miniprogram/utils/device-label-code');
const { encodeTicket } = require('../../miniprogram/packages/staff/sales/ticket-code');

test('查单区分顾客联、设备标签和普通串码。只在明确的字段前缀处处理格式',()=>{
  for(const id of [randomUUID(),'00000000-0000-0000-0000-000000000000','ffffffff-ffff-ffff-ffff-ffffffffffff']) {
    const sale='SO'+id.replace(/-/g,'');
    assert.deepEqual(parse(encodeDeviceLabel(id)),{mode:'label',value:id});
    assert.deepEqual(parse(encodeTicket(sale)),{mode:'ticket',value:sale});
  }
  assert.deepEqual(parse('　ＳＦ６０００１２３４　'),{mode:'exact',value:'SF60001234'});
  assert.deepEqual(parse('s/n: az-003'),{mode:'exact',value:'AZ-003'});
  assert.equal(parse('SNabcd').value,'SNABCD');
  assert.equal(parse('IMEI2：'+'8'.repeat(15)).value,'8'.repeat(15));
  assert.equal(parse('A00000',true).mode,'tail');
  for(const bad of ['97'+'9'.repeat(40),'98'+'9'.repeat(40),'A'.repeat(41),'','--',
    'SN 0000\nSN 6666','B 12345678','IMEI 1234','https://example.invalid/123456789012345']) {
    assert.throws(()=>parse(bad));
  }
  for(const bad of ['12345','A'.repeat(11),'12/345','123-56']) assert.throws(()=>parse(bad,true));
});

test('查单路由只接收登记过的业务类型和原单编号，不透传条码、输入词或可变路径',()=>{
  const scopes=role=>allowed({role,permissions:ROLE_PERMISSIONS[role]});
  const id=randomUUID(), purchaseId=randomUUID();
  const item={kind:'shipment',id,purchaseId,url:'/unexpected',word:'example'};
  assert.equal(target(item,scopes('sales')),null);
  assert.equal(target({...item,id:id+'?shop'},scopes('boss')),null);
  assert.equal(target({...item,kind:'audit'},scopes('boss')),null);
  assert.deepEqual(target(item,scopes('warehouse')),{
    route:'/packages/staff/purchase/detail',query:{id:purchaseId,tab:'shipments',shipmentId:id}
  });
});
