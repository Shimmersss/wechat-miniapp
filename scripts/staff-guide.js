#!/usr/bin/env node
// 从店员端的实际入口和指南内容生成可检索的仓库手册。只加载公开路由、菜单与说明，不读取本机配置。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { entries } = require('../miniprogram/packages/staff/guide/entries');
const { available } = require('../miniprogram/packages/staff/guide/catalog');
const { ROLE_PERMISSIONS, defaultVisibleFields } = require('../miniprogram/constants/roles');
const root = path.resolve(__dirname, '..');
const file = path.join(root, 'docs/STAFF-GUIDE.md');

function chapters() {
  const rows = available({ role:'boss', permissions:ROLE_PERMISSIONS.boss, visibleFields:defaultVisibleFields('boss') });
  assert.equal(rows.length, entries.length, '手册必须覆盖全部已登记的条目');
  const seen = new Set();
  const groups = new Map();
  for (const row of rows) {
    assert.ok(!seen.has(row.id) && /^[a-z]+$/.test(row.id), '问题编号重复或无效 ' + row.id);
    seen.add(row.id);
    assert.ok(row.title && row.note && row.steps.length >= 2 && row.steps.every(Boolean));
    assert.ok(row.url.startsWith('/packages/staff/'));
    for (const suffix of ['.wxml','.js']) assert.ok(fs.existsSync(path.join(root,'miniprogram',row.url+suffix)),row.url);
    const icon = 'packages/staff/dashboard/tools/' + row.icon + '.svg';
    assert.ok(fs.existsSync(path.join(root,'miniprogram',icon)),icon);
    if (!groups.has(row.group)) groups.set(row.group,[]);
    groups.get(row.group).push({ id:row.id, number:seen.size, title:row.title, label:row.label, steps:row.steps, note:row.note, icon });
  }
  return Array.from(groups, ([name,topics]) => ({name,topics}));
}

function markdown() {
  const groups = chapters();
  const lines = [
    '# 店员操作手册', '',
    '在员工端打开 **我的 → 操作指南**，也可以从工作台“常用工具”右上角进入。搜“断网”“库存盘点”“重打小票”等短词，看完步骤可以直接打开工具。',
    '',
    '这份手册汇集各岗位的操作。小程序按当前账号权限显示可用内容。找不到入口时，请先核对登录身份和岗位。',
    '',
    '**遇到提交超时，先保留本机记录，核对原单和线下流水。不要重复收款、退款、转账或出入库。**',
    '',
    groups.map(g => '['+g.name+'](#'+g.name+')').join(' · '), ''
  ];
  for (const group of groups) {
    lines.push('## '+group.name,'');
    for (const item of group.topics) {
      lines.push('### '+item.number+'. '+item.title,'','**入口**　'+item.label,'');
      item.steps.forEach((step,i) => lines.push((i+1)+'. '+step));
      lines.push('', '> '+item.note, '');
    }
  }
  lines.push('<!-- 内容来源为 miniprogram/packages/staff/guide/entries.js。编辑后运行 node scripts/staff-guide.js --write。 -->','');
  return lines.join('\n');
}

module.exports = { chapters, markdown };
if (require.main === module) {
  const text = markdown();
  if (process.argv[2] === '--write') fs.writeFileSync(file,text);
  else if (process.argv[2] === '--check') {
    if (text !== fs.readFileSync(file,'utf8')) throw Error('店员手册已变化，请运行 node scripts/staff-guide.js --write');
    console.log('店员手册与小程序一致，共 ' + entries.length + ' 个问题');
  } else process.stdout.write(text);
}
