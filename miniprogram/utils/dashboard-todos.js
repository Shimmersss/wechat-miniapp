const drafts = require("./inbound-draft-key");
const inbound = require("./inbound-pending");
const purchase = require("./purchase-pending");
const stocktake = require("./stocktake-pending");
const inventory = require("./unit-pending");
const staff = require("./staff-pending");
const showcase = require("./showcase-pending");
const { print } = require("./label-pending");
const { ticket } = require("./ticket-pending");
const repair = require("./repair-pending");
const loan = require("./loan-pending");
const submissions = require("./sales-pending");
const settlement = require("./settlement-pending");
const { ROUTES } = require("./router");
// 仅展示服务端按权限下发的工作项，路由与各业务看板的实际筛选条件一一对应。
const TASKS = [
  ['loanOverdue', '借还已逾期', 'LOANS', 'status=overdue', '单', 'late'],
  ['repairOverdue', '维修已超期', 'REPAIR_BOARD', 'overdue=true', '单', 'late'],
  ['purchaseException', '采购有异常', 'PURCHASE_LIST', 'status=exception', '单', 'late'],
  ['stocktake', '盘点差异待查', 'STOCKTAKE', 'bucket=todo', '单'],
  ['customerRequests', '顾客待跟进', 'CUSTOMER_REQUESTS', 'focus=new', '条'],
  ['agentOrders', '代理订单待确认', 'AGENT_ORDERS_ADMIN', 'status=locked', '单'],
  ['acceptance', '到货待验收', 'PURCHASE_LIST', 'bucket=inspection', '台'],
  ['recheck', '库存待复检', 'INVENTORY', 'status=recheck', '台'],
  ['loanRecheck', '归还复检跟进', 'LOANS', 'status=returned_recheck', '台'],
  ['lowStock', '待补货型号', 'STOCK_LEVELS', 'bucket=alerts', '款'],
  ['repairActive', '维修中', 'REPAIR_BOARD', 'status=active', '单'],
  ['agentApplications', '代理申请待审核', 'AGENT_REVIEW', 'status=pending', '人'],
  ['agentEarnings', '代理收益待转账', 'AGENT_SETTLEMENT', 'status=pending', '笔'],
  ['ageing', '库龄满 31 天', 'INVENTORY', 'status=in_stock&ageingOver=31', '台', 'reminder']
];
const AGENDA = [
  ['visitToday', '预约到店', 'CUSTOMER_REQUESTS', 'focus=today', '条'],
  ['purchaseToday', '预计收货', 'PURCHASE_LIST', 'bucket=due', '单'],
  ['loanToday', '借还到期', 'LOANS', 'status=today', '单'],
  ['repairToday', '维修跟进', 'REPAIR_BOARD', 'status=today', '单']
];
function fromCounts(counts, types = TASKS) {
  if (!counts) return [];
  return types.filter(([key]) => counts[key] > 0).map(([key,text,page,query,unit,tone]) => {
    const count = Number(counts[key]);
    // 归还后既要复检又能从借还记录查看，代理锁单也在顾客跟进里。同一个任务在底栏只加一次。
    const overlap = key === 'loanRecheck' ? counts.loanOverlap : key === 'agentOrders' ? counts.agentOverlap : 0;
    return { key, text, count, unit, tone: tone || '', url: ROUTES[page] + '?' + query,
      badgeCount: Math.max(0, count - (Number(overlap) || 0)) };
  });
}
const agenda = counts => fromCounts(counts, AGENDA);
function withDrafts(todos, user) {
  const local = [];
  for (const kind of ["sale", "refund"]) {
    try {
      const pending = submissions.read(user, kind);
      if (!pending) continue;
      local.push({
        key: kind === "sale" ? "pendingSale" : "pendingRefund",
        text: kind === "sale" ? "核对开单结果" : "核对退款结果",
        count: 1, urgent: true,
        url: kind === "sale" ? ROUTES.POS : ROUTES.SALES_DETAIL + "?id=" + pending.orderId,
      });
    } catch (_) {}
  }
  try {
    if (settlement.pending(user)) local.push({
      key: "pendingSettlement", text: "核对代理转账登记", count: 1, urgent: true, url: ROUTES.AGENT_SETTLEMENT,
    });
  } catch (_) {}
  const purchases = {create:"pendingPurchase",accept:"pendingAcceptance",receive:"pendingHandling",batchReceive:"pendingParcels"};
  for (const kind of Object.keys(purchases)) {
    try {
      const request = purchase.read(user, kind);
      if (request) local.push({
        key: purchases[kind], text: "核对" + request.label + "结果", count: 1, urgent: true,
        url: kind === "batchReceive" ? ROUTES.PURCHASE_PARCELS : ROUTES.PURCHASE_LIST,
      });
    } catch (_) {}
  }
  try {
    const request = inventory.read(user);
    if (request) local.push({
      key: "pendingInventory", text: "核对" + request.label + "结果", count: 1, urgent: true,
      url: request.id ? ROUTES.INVENTORY_DETAIL + "?id=" + request.id : ROUTES.INVENTORY,
    });
  } catch (_) {}
  try {
    const count = stocktake.read(user);
    if (count) local.push({
      key: "pendingStocktake", text: "核对" + count.label + "结果", count: 1, urgent: true, url: ROUTES.STOCKTAKE,
    });
  } catch (_) {}
  try {
    const request = loan.read(user);
    if (request) local.push({
      key: "pendingLoan", text: "核对" + request.label + "结果", count: 1, urgent: true, url: ROUTES.LOANS,
    });
  } catch (_) {}
  try {
    const request = repair.read(user);
    if (request) local.push({
      key: "pendingRepair", text: "核对" + request.label + "结果", count: 1, urgent: true, url: ROUTES.REPAIR_BOARD,
    });
  } catch (_) {}
  try {
    const request = staff.read(user);
    if (request) local.push({
      key: "pendingStaff", text: "核对" + request.label + "结果", count: 1, urgent: true,
      url: request.operation === "role" ? ROUTES.STAFF_ROLES : ROUTES.STAFF,
    });
  } catch (_) {}
  try {
    const request=print.read(user);
    if (request) local.push({key:"pendingPrint",text:"核对标签导出结果",count:1,urgent:true,url:ROUTES.INVENTORY_LABEL});
  } catch (_) {}
  for (const [key,store] of Object.entries(showcase)) {
    try {
      const request = store.read(user);
      if (request) local.push({
        key: "pendingStore_" + key, text: "核对" + request.label + "结果", count: 1, urgent: true,
        url: {home:ROUTES.SHOP_HOME,sort:ROUTES.SHOP_SORT,label:ROUTES.LABEL_TEMPLATE}[key],
      });
    } catch (_) {}
  }
  try {
    const request=ticket.read(user);
    if (request) local.push({key:"pendingTicket",text:"核对小票导出结果",count:1,urgent:true,url:ROUTES.SALES_TICKET+"?id="+request.id});
  } catch (_) {}
  let pending;
  try { pending = inbound.read(user); } catch (_) {}
  if (pending) local.push({
    key: "pendingInbound", text: pending.kind === "batch" ? "核对批量入库结果" : "核对入库结果",
    count: 1, urgent: true, url: pending.kind === "batch" ? ROUTES.INBOUND_BATCH : ROUTES.INBOUND,
  });
  for (const batch of [false, true]) {
    const key = drafts.keyFor(user, batch);
    if (!key) continue;
    try {
      const savedAt = wx.getStorageSync(key)?.savedAt;
      if (savedAt && !(savedAt === pending?.draftAt && pending.kind === (batch ? "batch" : "single")))
        local.push({
          key: batch ? "inboundBatchDraft" : "inboundDraft",
          text: "有未提交的入库草稿" + (batch ? "（批量）" : "（单台）"),
          count: 1,
          url: (batch ? ROUTES.INBOUND_BATCH : ROUTES.INBOUND) + "?restore=1",
        });
    } catch (e) {}
  }
  return local.concat((todos || []).filter((t) => Number(t.count) > 0));
}
// 超期维修已包含在“维修中”里：列表单独提示，计数时不重复相加
const SUBSET_OF = { repairOverdue: "repairActive" };
// 库龄预警是提醒不是待办，不计入数量
const UNCOUNTED = new Set(["ageing"]);
/** 参与数量合计的待办：去掉提醒类和被其他项包含的子集 */
function countable(todos, acrossTools = true) {
  const list = (todos || []).filter((t) => Number(t.count) > 0);
  const present = new Set(list.map((t) => t.key));
  return list.filter(t => !UNCOUNTED.has(t.key) && !present.has(SUBSET_OF[t.key]))
    .map(t => !acrossTools || t.badgeCount === undefined ? t : { ...t, count: t.badgeCount })
    .filter(t => t.count > 0);
}
const total = (todos) =>
  countable(todos).reduce((sum, t) => sum + Number(t.count), 0);
module.exports = { fromCounts, agenda, withDrafts, countable, total };
