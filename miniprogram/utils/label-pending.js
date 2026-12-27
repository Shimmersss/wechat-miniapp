const { operations }=require('./operation-pending');
const { PERM }=require('../constants/roles');
const { can }=require('./permission');
const { inventory }=require('../api/index');

function validPrint(result) {
  const {unitIds,dpi,reviewVersion,plan,outdated,version}=result;
  if (![203,300].includes(dpi) || !Array.isArray(unitIds) || unitIds.length<1 || unitIds.length>50 ||
    typeof reviewVersion!=='string' || !Number.isSafeInteger(version) || version<0) return false;
  if (outdated===true) return !plan;
  return plan?.reviewVersion===reviewVersion && plan.version===version && Array.isArray(plan.labels) &&
    plan.labels.length===unitIds.length && plan.labels.every((row,i)=>row.unitId===unitIds[i]);
}

const print=operations({
  name:'标签导出',keyPrefix:'batch_labels',titles:{print:'导出设备标签'},
  allowed:user=>can(user,PERM.INVENTORY_VIEW) && can(user,PERM.LABEL_PRINT),needsId:()=>false,
  reconcile:inventory.checkLabels,valid:validPrint
});
const label=operations({
  name:'标签样式',keyPrefix:'label_style',titles:{label:'发布标签样式'},
  allowed:user=>user?.role==='boss' && can(user,PERM.LABEL_PRINT),needsId:()=>false,
  reconcile:inventory.checkLabelTemplate,valid:result=>Number.isInteger(result.version) && result.version>0
});

module.exports={print,label,validPrint};
