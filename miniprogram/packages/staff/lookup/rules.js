const { PERM } = require('../../../constants/roles');
const ROUTES = require('../../../constants/routes');
const { can } = require('../../../utils/permission');

// 菜单、快捷入口与结果页共同使用。具体可见范围和原单权限仍由各接口独立校验。
const purchase = [PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE];
const sections = [
  { kind:'unit', text:'设备', icon:'inventory', route:ROUTES.INVENTORY_DETAIL, perm:[PERM.INVENTORY_VIEW],
    note:'设备标签、完整 IMEI 或序列号' },
  { kind:'sale', text:'销售单', icon:'sales', route:ROUTES.SALES_DETAIL, perm:[PERM.SALES_CREATE,PERM.REFUND,PERM.STATS_VIEW],
    note:'顾客联条码或 SO 单号' },
  { kind:'shipment', text:'运单', icon:'parcels', route:ROUTES.PURCHASE_DETAIL, perm:purchase,
    note:'包裹上的完整运单号' },
  { kind:'purchase', text:'采购单', icon:'purchase', route:ROUTES.PURCHASE_DETAIL, perm:purchase,
    note:'PO 单号' },
  { kind:'repair', text:'维修单', icon:'repair', route:ROUTES.REPAIR_DETAIL, perm:[PERM.REPAIR_HANDLE,PERM.REPAIR_QUOTE,PERM.REPAIR_CASH],
    note:'RO 单号' },
  { kind:'loan', text:'借还单', icon:'loans', route:ROUTES.LOAN_DETAIL, perm:[PERM.LOAN_MANAGE],
    note:'LN 单号' }
];
const permission = [...new Set(sections.flatMap(row=>row.perm))];
const allowed = user => sections.filter(row => can(user,row.perm));

module.exports = { permission, allowed };
