/**
 * 业务状态枚举（框架文档 第四、五、六、七章）。
 * 每个枚举都带 label 与 tone（status-pill 颜色：green/orange/red/blue/gray/gold）。
 */

/** 单机（PhoneUnit）库存状态 */
const UNIT_STATUS = {
  in_transit: { label: '快递在途', tone: 'blue', sellable: false },
  pending_acceptance: { label: '到货待验收', tone: 'orange', sellable: false },
  accepting: { label: '验收中', tone: 'orange', sellable: false },
  abnormal: { label: '验收异常', tone: 'red', sellable: false },
  in_stock: { label: '在库可售', tone: 'green', sellable: true },
  locked: { label: '订单锁定', tone: 'orange', sellable: false },
  sold: { label: '已售', tone: 'gray', sellable: false },
  withdrawn: { label: '已移出', tone: 'gray', sellable: false },
  recheck: { label: '复检待入库', tone: 'orange', sellable: false },
  repairing: { label: '维修中', tone: 'blue', sellable: false },
  loaned_out: { label: '出借中', tone: 'orange', sellable: false },
  borrowed_in: { label: '借入在库', tone: 'gold', sellable: false }, // 可售需单独授权
  returned: { label: '已归还', tone: 'gray', sellable: false },
  voided: { label: '已删除', tone: 'gray', sellable: false }
};

/**
 * 允许的状态流转（UI 用来决定显示哪些操作按钮；服务端必须以同一张表做最终校验）
 * key: 当前状态 -> { 目标状态: 触发单据 }
 */
const UNIT_TRANSITIONS = {
  in_transit: { pending_acceptance: 'shipment_signed' },
  pending_acceptance: { accepting: 'acceptance_start' },
  accepting: { in_stock: 'acceptance_pass', abnormal: 'acceptance_fail' },
  abnormal: { returned: 'return_to_supplier', accepting: 'reinspect' },
  in_stock: { sold: 'sales_order', locked: 'agent_order', repairing: 'repair_order', loaned_out: 'loan_out' },
  locked: { sold: 'order_confirm', in_stock: 'lock_release' },
  sold: { recheck: 'refund', in_stock: 'restock' },
  recheck: { in_stock: 'recheck_pass' },
  repairing: { recheck: 'repair_done' },
  loaned_out: { recheck: 'loan_return' },
  borrowed_in: { returned: 'borrow_return', sold: 'sales_order' }
};

const PURCHASE_STATUS = {
  pending_ship: { label: '采购待发货', tone: 'gray' },
  in_transit: { label: '快递在途', tone: 'blue' },
  arrived: { label: '到货待验收', tone: 'orange' },
  accepting: { label: '验收中', tone: 'orange' },
  completed: { label: '验收完成', tone: 'green' },
  exception: { label: '验收异常', tone: 'red' },
  voided: { label: '已删除', tone: 'gray' }
};

const CARRIERS = [
  { value: 'SF', label: '顺丰速运' },
  { value: 'JD', label: '京东物流' },
  { value: 'OTHER', label: '其他' }
];

/** 维修看板列（框架文档 6.2） */
const REPAIR_STATUS = {
  pending_check: { label: '维修中', tone: 'gray' },
  checking: { label: '维修中', tone: 'blue' },
  pending_confirm: { label: '维修中', tone: 'orange' },
  repairing: { label: '维修中', tone: 'blue' },
  pending_pickup: { label: '维修中', tone: 'gold' },
  completed: { label: '已完成', tone: 'green' },
  cancelled: { label: '已取消', tone: 'gray' }
};
// 旧服务器仍使用完整状态值校验；前端看板自行合并所有未结束状态。
const REPAIR_FLOW = Object.keys(REPAIR_STATUS).filter(k=>k!=='cancelled');

const LOAN_TYPE = {
  loan_out: { label: '出借', tone: 'orange' },
  borrow_in: { label: '借入', tone: 'blue' }
};
const LOAN_STATUS = {
  active: { label: '进行中', tone: 'orange' },
  overdue: { label: '已逾期', tone: 'red' },
  returned_recheck: { label: '归还待复检', tone: 'blue' },
  closed: { label: '已完结', tone: 'green' },
  voided: { label: '已删除', tone: 'gray' }
};

const SALES_STATUS = {
  paid: { label: '已收款', tone: 'green' },
  refunding: { label: '退款中', tone: 'orange' },
  partially_refunded: { label: '部分退款', tone: 'orange' },
  refunded: { label: '已退款', tone: 'gray' }
};

/** 代理订单（框架文档 7.3）：锁定中 → 门店确认成交 / 取消或到期释放；退货体现在收益冲回 */
const AGENT_ORDER_STATUS = {
  locked: { label: '锁定中', tone: 'orange' },
  sold: { label: '已成交', tone: 'green' },
  released: { label: '已释放', tone: 'gray' }
};

const AGENT_STATUS = {
  pending: { label: '待审核', tone: 'orange' },
  active: { label: '已通过', tone: 'green' },
  rejected: { label: '未通过', tone: 'red' },
  disabled: { label: '已停用', tone: 'gray' }
};

/** 代理收益记账（框架文档 十三.1：按单记账，公司线下转账后由财务标记） */
const SETTLEMENT_STATUS = {
  pending: { label: '待转账', tone: 'orange' },
  settled: { label: '已转账', tone: 'green' },
  reversed: { label: '已冲回', tone: 'red' }
};

/** 访问渠道（分享链接 ch 参数） */
const CHANNEL = {
  natural: { label: '自然访问' },
  customer: { label: '顾客分享' },
  peer: { label: '同行' },
  agent: { label: '代理' }
};

/** 四套价格（框架文档 3.2） */
const PRICE_TYPE = {
  cost: { label: '单台成本价' },
  wholesale: { label: '单台批发价' },
  retail: { label: '单台零售价' },
  agent: { label: '代理分享价' }
};

const DEVICE_CATEGORY = [
  { value: 'phone', label: '手机' },
  { value: 'tablet', label: '平板' },
  { value: 'audio', label: '耳机耳麦' },
  { value: 'accessory', label: '配件' },
  { value: 'other', label: '其他设备' }
];

const CONDITION_TYPE = [
  { value: 'used', label: '二手机' },
  { value: 'new', label: '新机' }
];

/** 非手机分类的新旧文案；值不变 */
const CONDITION_TYPE_DEVICE = [
  { value: 'used', label: '二手' },
  { value: 'new', label: '全新' }
];

/**
 * 分类的串码方式（categories.identifier_mode）：
 * imei 手机，IMEI1 必填；serial 非手机，推荐填序列号，没有时说明原因；
 * serial_imei 非手机，另可选填 IMEI（蜂窝版平板）。
 */
const IDENTIFIER_MODES = [
  { value: 'imei', label: '手机（IMEI）' },
  { value: 'serial', label: '序列号' },
  { value: 'serial_imei', label: '序列号 + 选填 IMEI' }
];

/** 没有序列号时的快捷原因；选“其他”需手写 */
const NO_SERIAL_REASONS = ['配件无序列号', '标签磨损无法辨认', '散件无包装', '其他'];

/** 按数量入库上限，与批量入库一致 */
const QUANTITY_LIMIT = 100;

/** 顾客端搜索的成色选项，与默认手机模板“成色”下拉一致；按模板公开取值精确匹配。“未激活”已拆到独立的激活状态字段 */
// 自定义成色按原字符串展示，不加入固定顾客筛选选项。
const GRADE_OPTIONS = ['准新', '99新', '98新', '97新', '95新', '9成新', '8成新'];

/** 盘点只能选实物在店内的状态；在途、已售、出借中、已归还的设备不应出现在应盘清单 */
const STOCKTAKE_SCOPE = ['pending_acceptance', 'accepting', 'abnormal', 'in_stock', 'locked', 'recheck', 'repairing', 'borrowed_in'];
const STOCKTAKE_DEFAULT_SCOPE = ['in_stock', 'locked', 'recheck', 'repairing', 'borrowed_in'];
/** 盘点差异处理：只记录结论，不改库存状态 */
const STOCKTAKE_RESOLUTION = {
  pending: { label: '待查', tone: 'orange' },
  found: { label: '已找到', tone: 'green' },
  lost: { label: '确认丢失', tone: 'red' },
  handled: { label: '已处理', tone: 'green' }
};

module.exports = {
  UNIT_STATUS,
  UNIT_TRANSITIONS,
  PURCHASE_STATUS,
  CARRIERS,
  REPAIR_STATUS,
  REPAIR_FLOW,
  LOAN_TYPE,
  LOAN_STATUS,
  SALES_STATUS,
  AGENT_ORDER_STATUS,
  AGENT_STATUS,
  SETTLEMENT_STATUS,
  CHANNEL,
  PRICE_TYPE,
  DEVICE_CATEGORY,
  CONDITION_TYPE,
  CONDITION_TYPE_DEVICE,
  IDENTIFIER_MODES,
  NO_SERIAL_REASONS,
  QUANTITY_LIMIT,
  GRADE_OPTIONS,
  STOCKTAKE_SCOPE,
  STOCKTAKE_DEFAULT_SCOPE,
  STOCKTAKE_RESOLUTION
};
