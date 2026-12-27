const drafts = require("./inbound-draft-key");
const inbound = require("./inbound-pending");
const purchase = require("./purchase-pending");
const stocktake = require("./stocktake-pending");
const staff = require("./staff-pending");
const showcase = require("./showcase-pending");
const { print } = require("./label-pending");
const { ticket } = require("./ticket-pending");
const repair = require("./repair-pending");
const loan = require("./loan-pending");
const submissions = require("./sales-pending");
const { ROUTES } = require("./router");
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
  for (const kind of ["create", "accept"]) {
    try {
      const request = purchase.read(user, kind);
      if (request) local.push({
        key: kind === "create" ? "pendingPurchase" : "pendingAcceptance",
        text: "核对" + request.label + "结果", count: 1, urgent: true, url: ROUTES.PURCHASE_LIST,
      });
    } catch (_) {}
  }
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
function countable(todos) {
  const list = (todos || []).filter((t) => Number(t.count) > 0);
  const present = new Set(list.map((t) => t.key));
  return list.filter(
    (t) => !UNCOUNTED.has(t.key) && !present.has(SUBSET_OF[t.key]),
  );
}
const total = (todos) =>
  countable(todos).reduce((sum, t) => sum + Number(t.count), 0);
module.exports = { withDrafts, countable, total };
