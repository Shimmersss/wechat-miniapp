const { PERM, PERM_GROUPS, FIELD_LABELS, ROLE_PERMISSIONS, defaultVisibleFields } = require('../../../constants/roles');

const notes = {
  [PERM.PROFIT_VIEW]:'查看毛利还要开放毛利字段',
  [PERM.EXPORT]:'允许导出本人有权查看的报表',
  [PERM.STAFF_MANAGE]:'新增员工、变更岗位和绑定微信。角色权限仅老板可改',
  [PERM.AUDIT_VIEW]:'按当前可见范围查阅操作日志',
  [PERM.PRICE_EDIT]:'调整设备售价，提交时需要确认',
  [PERM.REFUND]:'登记退款。维修退款还需要维修收退款权限',
  [PERM.REPAIR_ASSIGN]:'分派在修工单还需要维修处理权限',
  [PERM.REPAIR_CASH]:'费用登记还需要成本字段',
  [PERM.REPAIR_QUOTE]:'仅用于旧工单的报价流程',
  [PERM.PARTS_MANAGE]:'仅用于旧配件流程',
  [PERM.AGENT_SETTLE]:'核对代理收益和已办理的线下转账',
  cost:'设备成本、维修费用等内部金额',
  supplier:'在获授权的业务单据中查看供应商',
  internalNote:'查看设备内部备注',
  fullImei:'核对完整 IMEI 与序列号',
  profit:'查看毛利还需要毛利与动销率权限',
  wholesalePrice:'查看设备的同行价'
};
const groups = PERM_GROUPS.map(g=>({ label:g.label, field:false, items:g.items }))
  .concat([{ label:'敏感字段', field:true, items:Object.entries(FIELD_LABELS) }]);
const keys = ['permissions','visibleFields'];
function copy(role) {
  return { permissions:[...role.permissions], visibleFields:[...role.visibleFields] };
}
function defaults(key) {
  return { key:'default', label:'岗位默认方案', permissions:ROLE_PERMISSIONS[key], visibleFields:defaultVisibleFields(key) };
}
function flip(current,field,key,value) {
  const category=keys[Number(field)];
  const next=new Set(current[category]);
  if (value ?? !next.has(key)) next.add(key);
  else next.delete(key);
  return { ...current,[category]:[...next] };
}
// 权限开关只有两个取值。先取最新版，只重放本人确实改过的开关。相同改动自动消解。
function merge(old,draft,latest) {
  const next=copy(latest);
  for (const k of keys) {
    const merged=new Set(next[k]);
    for (const added of draft[k]) if (!old[k].includes(added)) merged.add(added);
    for (const removed of old[k]) if (!draft[k].includes(removed)) merged.delete(removed);
    next[k]=[...merged];
  }
  return next;
}
function render(role,draft,reference,tab,keyword) {
  let changed=0, differences=0;
  const comparison=tab==='compare';
  const visible=[];
  const word=keyword.trim().toLowerCase();
  for (const group of groups) {
    const field=group.field;
    const category=keys[Number(field)];
    const list=[];
    let count=0;
    for (const [key,label] of group.items) {
      const value=draft[category].includes(key);
      const other=reference[category].includes(key);
      const dirty=role[category].includes(key)!==value;
      const hint=notes[key] || '';
      if (dirty) changed++;
      if (value) count++;
      if (value!==other) differences++;
      if (comparison && value===other || !comparison && (tab==='fields')!==field) continue;
      if (word && ![key,label,hint,group.label].join(' ').toLowerCase().includes(word)) continue;
      list.push({key,label,value,other,hint,dirty,field});
    }
    if (list.length) visible.push({ label:group.label,count,total:group.items.length,list });
  }
  return { visible,changed,differences,draft };
}
module.exports = { copy,defaults,flip,merge,render };
