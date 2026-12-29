const test = require('node:test');
const assert = require('node:assert/strict');
const { interpret, proposals } = require('../../miniprogram/packages/shop/search/interpret');
const { safe, condition, signature } = require('../../miniprogram/packages/shop/search/saved');
const { EMPTY_FILTERS } = require('../../miniprogram/utils/shop-filter');

test('组合搜索区分容量分隔符与价格千位，金额转换精确到分，电池和成色单独识别', () => {
  for (const [q, keyword, storage, changes] of [
    ['１６ＰＭ，２５６ＧＢ 预算 5,999.99 元以内', '16 Pro Max', '256G', {priceMax:'5999.99'}],
    ['16，256GB', '16', '256G', {}],
    ['华为Mate60Pro 3千以上 电池95+', '华为 Mate 60 Pro', '', {priceMin:'3000',batteryMin:'95'}],
    ['预算4.5千 256g 苹果16 Pro Max', '苹果 16 Pro Max', '256G', {priceMax:'4500'}],
    ['二手 苹果16PM 4～6千 准新', '苹果 16 Pro Max', '', {condition:'used',priceMin:'4000',priceMax:'6000',grade:'准新'}],
    ['苹果 4000-6000元 95新', '苹果', '', {priceMin:'4000',priceMax:'6000',grade:'95新'}],
    ['全新 Pura70 5G 1TB', 'Pura 70 5G', '1T', {condition:'new'}],
    ['iPhone16ProMax 电池健康度≥93% 不超过6.1k', 'iPhone 16 Pro Max', '', {batteryMin:'93',priceMax:'6100'}],
    ['MacBook Air 4,500 到 6,000', 'MacBook Air', '', {priceMin:'4500',priceMax:'6000'}],
    ['手机 1.02万以上', '手机', '', {priceMin:'10200'}]
  ]) {
    const result = interpret(q);
    assert.ok(result, q);
    assert.deepEqual([result.original, result.keyword, result.storage, result.changes], [q, keyword, storage, changes], q);
  }
});

test('无明确改写、范围互斥、超界、多个容量与不支持的方向不建议自动拆分', () => {
  for (const q of ['','\u0000','iPhone 16 Pro Max','iPhone 16 5G','苹果','128G 或 256G',
    '二手全新','电池101%','电池90 以下','电池 90%及以下','电池85-95','电池零','6千到4千',
    '4千内 3千以内 4千以内','95新以上','预算1000000000元','99新 95新','iPhone16pro'.repeat(10)]) {
    assert.equal(interpret(q), null, q);
  }
  assert.equal(interpret('电池 98%', {...EMPTY_FILTERS, category:'tablet'}), null);
  assert.equal(interpret('4千以内', {...EMPTY_FILTERS, priceMin:'5000'}), null);
});

test('候选只接受有货的公开容量原值，保留现有条件并标注替换项', () => {
  const base = {...EMPTY_FILTERS, storage:'128G', grade:'99新', color:'青色', sort:'price_desc'};
  const parsed = interpret('16pm 256GB', base);
  assert.equal(parsed.draft.storage, '');
  assert.deepEqual(proposals(parsed, {total:4,values:{}}, base), []);
  const list = proposals(parsed, {total:5,values:{storage:[
    {value:'128G',count:2}, {value:'256Gb',count:0}, {value:'256G',count:1}, {value:'256 GB',count:2}
  ]}},base);
  assert.deepEqual(list.map(v => [v.keyword,v.count,v.replacing,v.filters]), [
    ['16 Pro Max',1,true,{...base,storage:'256G'}], ['16 Pro Max',2,true,{...base,storage:'256 GB'}]
  ]);
  assert.equal(base.storage, '128G');
});

test('常用条件白名单忽略响应、渠道和链接，不记录长串码、疑似手机号或越界输入', () => {
  for (const item of ['12345678901','１２３４ ５６７８ ９０１２','123-4567-8901','https://invalid.example/','a'.repeat(101)]) {
    assert.equal(safe(item), false);
    assert.equal(condition(item,{}), null);
  }
  for (const draft of [{condition:'unknown'},{sort:'unsupported'},{brandKey:'apple'},{priceMin:'-1'},{batteryMin:'122'},{}])
    assert.equal(condition('',draft), null);
  const modelId = '12345678-1234-4aa0-ba55-123456789012';
  assert.equal(condition('', {modelId,modelName:'便携设备'}).filters.modelId,modelId);
  assert.equal(condition(modelId,{}),null);
  assert.equal(condition('', {modelId:'123456789012345'}),null);
  const row = condition(' 16', {storage:'256G'});
  assert.equal(row,null);
  const ok = condition('16', {storage:'256G', price:100, thumbUrl:'https://invalid.example', channel:'invalid'});
  assert.equal(signature(ok),signature(condition('16', {storage:'256G'})));
  assert.deepEqual(ok.filters,{...EMPTY_FILTERS,storage:'256G'});
  assert.doesNotMatch(JSON.stringify(ok),/thumbUrl|https|channel|"price"/);
});
