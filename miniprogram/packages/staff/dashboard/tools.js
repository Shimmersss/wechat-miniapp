/**
 * 工作台工具：工具清单、常用工具布局、待办角标。
 * 这里只放纯逻辑，页面负责读写本机存储和渲染；入口是否显示仍以权限点为准。
 */
const { PERM } = require('../../../constants/roles');
const ROUTES = require('../../../constants/routes');
const { can, isStaff } = require('../../../utils/permission');
const lookup = require('../lookup/rules');

/** 顺序即默认优先级；图标文件为 tools/<key>.svg */
const TOOLS = [
  { key: 'scan', text: '扫码收银', url: ROUTES.POS, perm: PERM.SALES_CREATE },
  { key: 'inventory', text: '库存查询', url: ROUTES.INVENTORY, perm: PERM.INVENTORY_VIEW },
  { key: 'inbound', text: '入库登记', url: ROUTES.INBOUND, perm: PERM.INBOUND },
  { key: 'consult', text: '顾客跟进', url: ROUTES.CUSTOMER_REQUESTS, perm: PERM.CONSULT_MANAGE },
  { key: 'purchase', text: '采购验收', url: ROUTES.PURCHASE_LIST, perm: [PERM.PURCHASE_MANAGE, PERM.ACCEPTANCE] },
  { key: 'repair', text: '维修开单', url: ROUTES.REPAIR_BOARD, perm: [PERM.REPAIR_HANDLE, PERM.REPAIR_QUOTE, PERM.REPAIR_CASH] },
  { key: 'loans', text: '出借借入', url: ROUTES.LOANS, perm: PERM.LOAN_MANAGE },
  { key: 'stocktake', text: '库存盘点', url: ROUTES.STOCKTAKE, perm: PERM.STOCKTAKE, requireInventory: true },
  { key: 'levels', text: '补货提醒', url: ROUTES.STOCK_LEVELS, perm: PERM.INVENTORY_VIEW },
  { key: 'sales', text: '销售记录', url: ROUTES.SALES_LIST, perm: [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW] },
  { key: 'suppliers', text: '供应商', url: ROUTES.SUPPLIERS, perm: PERM.SUPPLIER_VIEW, field:'supplier' },
  { key: 'share', text: '分渠道分享', url: ROUTES.SHARE, perm: PERM.SHARE },
  { key: 'labels', text: '设备标签', url: ROUTES.INVENTORY_LABEL, perm: PERM.LABEL_PRINT, requireInventory: true },
  { key: 'shopSort', text: '商城排序', url: ROUTES.SHOP_SORT, perm: PERM.SHARE, roles: ['boss'] },
  { key: 'shopHome', text: '首页海报', url: ROUTES.SHOP_HOME, perm: PERM.SHARE, roles: ['boss'] },
  { key: 'template', text: '型号模板', url: ROUTES.TEMPLATES, perm: PERM.TEMPLATE_MANAGE },
  { key: 'agentReview', text: '代理审核', url: ROUTES.AGENT_REVIEW, perm: PERM.AGENT_REVIEW },
  { key: 'agentOrders', text: '代理订单', url: ROUTES.AGENT_ORDERS_ADMIN, perm: [PERM.AGENT_REVIEW, PERM.SALES_CREATE, PERM.AGENT_SETTLE] },
  { key: 'agentSettle', text: '代理收益', url: ROUTES.AGENT_SETTLEMENT, perm: [PERM.AGENT_SETTLE, PERM.AGENT_REVIEW] },
  { key: 'staff', text: '员工权限', url: ROUTES.STAFF, perm: PERM.STAFF_MANAGE },
  { key: 'parcels', text: '批量签收', url: ROUTES.PURCHASE_PARCELS, perm: [PERM.PURCHASE_MANAGE, PERM.ACCEPTANCE] },
  { key: 'audit', text: '操作日志', url: ROUTES.AUDIT, perm: PERM.AUDIT_VIEW },
  { key: 'lookup', text: '快捷查单', url: ROUTES.STAFF_LOOKUP, perm: lookup.permission }
];

/** 待办归属的工具：角标显示对应待办之和；库龄预警是提醒不是待办，不计入 */
const TODO_TOOL = {
  customerRequests: 'consult',
  acceptance: 'purchase',
  pendingPurchase: 'purchase',
  pendingAcceptance: 'purchase',
  pendingHandling: 'purchase',
  pendingParcels: 'parcels',
  recheck: 'inventory',
  purchaseException: 'purchase',
  stocktake: 'stocktake',
  lowStock: 'levels',
  pendingStocktake: 'stocktake',
  pendingStaff: 'staff',
  pendingInventory: 'inventory',
  pendingSettlement: 'agentSettle',
  pendingRepair: 'repair',
  pendingLoan: 'loans',
  pendingTicket: 'sales',
  agentApplications: 'agentReview',
  agentOrders: 'agentOrders',
  agentEarnings: 'agentSettle',
  loanOverdue: 'loans',
  loanRecheck: 'loans',
  repairOverdue: 'repair',
  repairActive: 'repair',
  pendingInbound: 'inbound',
  inboundDraft: 'inbound',
  inboundBatchDraft: 'inbound',
  pendingStore_home: 'shopHome',
  pendingStore_sort: 'shopSort',
  pendingStore_label: 'labels',
  pendingPrint: 'labels',
  pendingRefund: 'sales',
  pendingSale: 'scan'
};

/** 默认常用区两行：工具不超过 8 个全部放下，否则放 7 个，留一格给“更多” */
const ROW_SIZE = 4;
const DEFAULT_ROWS = 2;

/**
 * @param {(perm: string|string[]) => boolean} allow 当前账号是否有该权限
 * @param {string} [role] 当前角色；带 roles 的工具只对这些角色显示
 */
function allowedTools(allow, role, visibleFields = []) {
  return TOOLS.filter(t => allow(t.perm) && (!t.requireInventory || allow(PERM.INVENTORY_VIEW))
    && (!t.roles || t.roles.includes(role)) && (!t.field || visibleFields.includes(t.field)));
}

function forUser(user) {
  return isStaff(user) ? allowedTools(perm => can(user,perm),user.role,user.visibleFields) : [];
}

// 核对入口只使用当前账号本机保留的原单编号，点击时再查一次，避免打开已处理或已替换的记录。
function localReceipts(user) {
  const { withDrafts } = require('../../../utils/dashboard-todos');
  return pendingTodos(withDrafts([],user)).filter(entry => entry.urgent);
}
function verify(page, event) {
  if (!page.__authOk) return;
  const key = event.currentTarget.dataset.key;
  const before = page.data.urgent.find(row => row.key === key);
  const next = localReceipts(page.data.user);
  const target = next.find(row => row.key === key);
  if (!before || !target || target.url !== before.url) {
    page.setData({ urgent:next });
    return page.$toast('待核对记录已变化，请重新查看');
  }
  page.$go(target.url);
}

// 专岗把最常处理的单据放到首屏。没有对应权限时继续沿用通用工作台。
function workFocus(user, allow) {
  if (user.role==='engineer' && allow(PERM.REPAIR_HANDLE)) return {
    title:'维修中的工单', key:'repairActive', unit:'单', link:'维修看板', url:ROUTES.REPAIR_BOARD+'?status=active',
    cells:[
      {key:'repairOverdue',text:'已超期',url:ROUTES.REPAIR_BOARD+'?status=overdue',unit:'单'},
      {key:'repairToday',text:'今天跟进',url:ROUTES.REPAIR_BOARD+'?status=today',unit:'单'}
    ]
  };
  if (user.role==='purchaser' && allow(PERM.ACCEPTANCE)) return {
    title:'到货待验收', key:'acceptance', unit:'台', link:'查看待验收', url:ROUTES.PURCHASE_LIST+'?bucket=inspection',
    cells:[
      {key:'purchaseToday',text:'预计今天到',url:ROUTES.PURCHASE_LIST+'?bucket=due',unit:'单'},
      {key:'purchaseException',text:'有异常',url:ROUTES.PURCHASE_LIST+'?status=exception',unit:'单'},
      ...(allow(PERM.INVENTORY_VIEW)?[{key:'lowStock',text:'待补货',url:ROUTES.STOCK_LEVELS,unit:'款'}]:[])
    ]
  };
  return null;
}

const GROUPS = [
  ['销售与服务', ['lookup','scan','sales','consult','share']],
  ['库存与采购', ['inventory','inbound','purchase','parcels','stocktake','levels','labels','suppliers','template']],
  ['维修与借还', ['repair','loans']],
  ['代理合作', ['agentOrders','agentReview','agentSettle']],
  ['门店管理', ['shopHome','shopSort','staff','audit']]
];
const MATCH = {
  lookup:'扫码 查找 单号 尾号 记录', scan:'开单 挂单 收款', sales:'销售单 退款 退货 小票 顾客联 成交 明细',
  purchase:'到货 运单 物流 快递 签收 收货', inventory:'设备 查询 复检 改价 串码 imei sn 已售',
  parcels:'包裹 到货 快递 运单 扫码 收货', stocktake:'盘盈 差异 盘亏', levels:'缺货 断货 低库存 预警 最低', inbound:'批量 扫码 入仓',
  consult:'咨询 预约 到店 联系', repair:'维修工单 检修 结单', loans:'出借 归还 逾期',
  labels:'打印 条码 pdf',template:'型号 分类 规格 字段', staff:'岗位 人员 微信 角色',
  audit:'日志 审计',shopHome:'轮播 排期 商城',shopSort:'置顶 排序 商城',share:'海报 同行 转发',
  agentReview:'申请 审核',agentSettle:'转账 结算 抵扣',agentOrders:'锁定 成交'
};
function groups(allowed, search = '') {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const byKey = new Map(allowed.map(t=>[t.key,t]));
  return GROUPS.map(([title,keys]) => ({
    title,
    items:keys.map(key => byKey.get(key)).filter(t => t && words.every(word =>
      [t.text, title, MATCH[t.key] || ''].some(text => text.includes(word))))
  })).filter(g => g.items.length);
}

/**
 * 还原布局。saved 是用户保存的工具 key 顺序；没保存过时用默认布局。
 * 已失去权限或已下线的工具自动剔除，新开通的工具进“更多”，不打乱用户的排序。
 */
function resolveLayout(tools, saved) {
  const byKey = new Map(tools.map((t) => [t.key, t]));
  let keys;
  if (Array.isArray(saved)) {
    keys = [...new Set(saved)].filter((k) => byKey.has(k));
  } else {
    const capacity = ROW_SIZE * DEFAULT_ROWS;
    keys = tools.slice(0, tools.length > capacity ? capacity - 1 : capacity).map((t) => t.key);
  }
  return { pinned: keys.map((k) => byKey.get(k)), more: tools.filter((t) => !keys.includes(t.key)) };
}

/** 把 key 移到 to 位置，返回新数组 */
function moveKey(keys, key, to) {
  const rest = keys.filter((k) => k !== key);
  const at = Math.max(0, Math.min(to, rest.length));
  return [...rest.slice(0, at), key, ...rest.slice(at)];
}

/** 拖动中的格子坐标换算成列表位置，超出已有工具时落在最后一格 */
function indexAt(col, row, total) {
  const c = Math.max(0, Math.min(ROW_SIZE - 1, col));
  const r = Math.max(0, row);
  return Math.max(0, Math.min(total - 1, r * ROW_SIZE + c));
}

/** 待办角标：{ 工具 key: 显示文字 }；超期维修已含在维修中，不重复相加 */
function toolBadges(todos) {
  const { countable } = require('../../../utils/dashboard-todos');
  const sums = {};
  // 每个入口分别显示它能处理的全部任务，跨入口去重只用于底栏总数。
  countable(todos, false).forEach((t) => {
    const key = TODO_TOOL[t.key];
    if (key && t.count) sums[key] = (sums[key] || 0) + Number(t.count);
  });
  return Object.fromEntries(Object.entries(sums).map(([k, n]) => [k, n > 99 ? '99+' : String(n)]));
}

/** 只留下有数量的待办，带上所属工具的图标 */
function pendingTodos(todos) {
  return (todos || []).filter((t) => t.count).map((t) => ({ ...t, tool: TODO_TOOL[t.key] || 'inventory' }));
}

function greeting(hour) {
  if (hour < 6) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function dateText(now) {
  const week = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
  return `${now.getMonth() + 1}月${now.getDate()}日 星期${week}`;
}

module.exports = { forUser, localReceipts, verify, workFocus, groups, TOOLS, ROW_SIZE, allowedTools, resolveLayout, moveKey, indexAt, toolBadges, pendingTodos, greeting, dateText };
