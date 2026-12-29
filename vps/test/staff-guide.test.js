const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chapters, markdown } = require('../../scripts/staff-guide');
const { available, search } = require('../../miniprogram/packages/staff/guide/catalog');
const { ROLE_PERMISSIONS, defaultVisibleFields } = require('../../miniprogram/constants/roles');
const { TOOLS } = require('../../miniprogram/packages/staff/dashboard/tools');

test('所有工作台入口都有实际问题，手册与员工端内容一致，读取手册无需网关和本机身份配置', () => {
  const guide = fs.readFileSync(path.resolve(__dirname,'../../docs/STAFF-GUIDE.md'),'utf8');
  assert.equal(markdown(),guide);
  assert.equal(require.cache[require.resolve('../../miniprogram/config/index')],undefined);
  const icons = chapters().flatMap(section => section.topics.map(item => item.icon));
  for (const tool of TOOLS) assert.ok(icons.includes('packages/staff/dashboard/tools/'+tool.key+'.svg'),tool.key);
});

test('中文连写、全角输入、组合搜索与分组检索只匹配当前账号可用的操作', () => {
  const list = available({role:'boss',permissions:ROLE_PERMISSIONS.boss,visibleFields:defaultVisibleFields('boss')});
  for (const [term,id] of [
    ['补开小票','receipt'], ['采购开单','order'], ['想问',''], ['代理审批','agent'],
    ['条码 扫不出来','label'], ['ＩＭＥＩ','find'], ['断网怎么办？','verify'], ['怎么登记退款','refund']
  ]) {
    const result = search(list,term);
    if (!id) assert.deepEqual(result,[]);
    else assert.ok(result.some(entry => entry.id === id),term);
  }
  assert.ok(search(list,'核对','库存').every(item => item.group === '库存'));
  assert.deepEqual(search(list,'打印小票','库存'),[]);
  assert.deepEqual(available({role:'customer',permissions:ROLE_PERMISSIONS.boss}),[]);
});
