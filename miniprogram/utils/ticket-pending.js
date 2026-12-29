const {operations}=require('./operation-pending');
const {PERM}=require('../constants/roles');
const {can}=require('./permission');
const {sales}=require('../api/index');

function valid(result,row) {
  return result.state==='committed' && result.orderId===row.id &&
    [58,80].includes(result.width) && [203,300].includes(result.dpi) &&
    /^[a-f0-9]{32}$/.test(result.reviewVersion) &&
    (result.outdated===true?!result.plan:result.plan?.reviewVersion===result.reviewVersion &&
      result.plan.no && result.plan.items?.length>0 && Number.isFinite(result.plan.netAmount));
}
const ticket=operations({
  name:'销售小票',keyPrefix:'sales_ticket',titles:{ticket:'导出销售小票'},needsId:()=>true,
  allowed:user=>can(user,[PERM.SALES_CREATE,PERM.REFUND]),reconcile:sales.checkTicket,valid
});
module.exports={ticket,valid};
