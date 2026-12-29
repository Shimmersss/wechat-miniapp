/** 扫码收银与销售（框架文档 第五章）：收款与扣库存同一事务 */
const { http } = require('../../utils/request');

module.exports = {
  /** 通过 IMEI / 标签码查可售设备 */
  /** 代理订单锁定的设备须带 customerRequestId 才能查到 */
  lookup: (code, customerRequestId) => http.get('/sales/lookup', { code, ...(customerRequestId ? { customerRequestId } : {}) }),
  /** 1 至 100 个标签编号、IMEI 或序列号 → {list:[{position,state,unit?}]}，不返回输入串码。 */
  scan: codes => http.post('/sales/scan',{codes},{showError:false}),
  /** 当前销售单内匹配 1 至 100 个标识 → {list:[{position,state,itemId?}]}，仅可用于退款选机。 */
  match: (id,codes) => http.post(`/sales-orders/${id}/match`,{codes},{showError:false}),
  /** 库存多选 {unitIds} → 按选择顺序返回当前仍可售的设备、脱敏串码及报价版本，最多 100 台 */
  candidates: unitIds => http.post('/sales/candidates', { unitIds }, { showError: false }),
  /** {items:[{unitId,priceVersion,channel?,price?}]} → {total,items}；服务端校验状态、版本及成交改价权限 */
  quote: data => http.post('/sales/quote', data),
  /** {items,payMethod,customer?,phone?,remark?,receipts?,customerRequestId?} → 依选机顺序返回逐台原价和成交价、优惠、加价、合计与确认版本。 */
  checkout: data => http.post('/sales/checkout', data, { showError: false }),
  /** 上述核对内容加 {requestKey,paymentConfirmed:true,confirmed:true,reviewVersion,priceReason?} → {id,no,payMethod,amount,quantity}。 */
  create: data => http.post('/sales-orders', data, { showError: false }),
  /** 核对本账号未收到回执的操作 {kind,requestKey,orderId?,reason} → 已入账及销售单编号，或封存未入账的提交编号 */
  reconcile: data => http.post('/sales/reconcile', data, { showError: false }),
  /** 销售单编号 → 有序小票快照、退款笔数和 reviewVersion，不含顾客及员工资料。 */
  ticketPreview: id => http.get(`/sales-orders/${id}/ticket`, { view: 'work' }, { showError: false }),
  /** {width:58|80,dpi:203|300,refundCount,reviewVersion,confirmed:true,requestKey,reason} → 顾客联导出登记与打印快照。 */
  ticket: (id, data) => http.post(`/sales-orders/${id}/ticket`, data, { showError: false }),
  /** {operation:'ticket',requestKey} → 本人小票登记结果。过期或新增退款后只返回登记状态。 */
  checkTicket: data => http.post('/sales/tickets/reconcile', data, { showError: false }),
  /** { mode: orders|events|sold|archived|day, from?, to?, keyword?, sellerId?, method?, status?, receipt?, page?, pageSize? }
   * → { list, total, page, pageSize, counts, summary: { qty, returned, gross, refund, net } }
   * orders 按成交日含后续退款，events 各按实际收退款日，day 的 from 和 to 须为同一成交日。 */
  register: params => http.get('/sales/register', params, { showError: false }),
  /** {page,pageSize,status?,sellerId?,keyword?,from?,to?} → 分页销售单及全部匹配订单的台次、成交、退款和净收 */
  list: (params) => http.get('/sales-orders', params),
  /** {mode: day|sold|archived, day?, from?, to?, keyword?, page, pageSize} → 逐台成交快照及全部匹配设备汇总 */
  units: params => http.get('/sales/units', params),
  /** 销售单里出现过的销售员 → [{id,name}]，用于列表筛选 */
  sellers: () => http.get('/sales-orders/sellers', {}, { showError: false }),
  /** 销售单详情；agentSources:[{orderId,unitId,agentName,sharePrice,markup?,earnings?:[{kind,amount,status,settledAt}]}]，加价与收益仅代理审核/收益转账权限返回 */
  detail: (id) => http.get(`/sales-orders/${id}`),
  /** 销售单编号 → 逐台成交与可退余额、凭证索引、电话尾号和按行关联的退款流水。 */
  record: id => http.get(`/sales-orders/${id}/record`,{},{showError:false}),
  /** 销售单编号 → { phone }，主动查看时重新鉴权。 */
  contact: id => http.get(`/sales-orders/${id}/contact`,{},{showError:false}),
  /** {kind,items:[{itemId,amount?}]} → 本次逐台金额、净收变化、代理收益处理和确认版本。 */
  refundPreview: (id,data) => http.post(`/sales-orders/${id}/refund/preview`,data,{showError:false}),
  /** 补传收款凭证 {receipts:[{fileId}],reason} → 最新详情；凭证须为本人上传的内部图片，已关联本单的文件重试不重复记录 */
  addReceipts: (id, data) => http.post(`/sales-orders/${id}/receipts`, data, { loading: true }),
  /** 退款 { requestKey, reason, kind, items, reviewVersion, confirmed:true } → { id, refundId, amount, kind } */
  refund: (id, data) => http.post(`/sales-orders/${id}/refund`, data, { showError: false })
};
