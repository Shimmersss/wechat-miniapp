/** 采购、快递与验收（框架文档 第四章） */
const { http } = require('../../utils/request');

module.exports = {
  /** { view?: cards, bucket?, status?, sort?, keyword?, supplierId?, page?, pageSize? } → { list, total, page, pageSize, summary, counts? } */
  list: (params) => http.get('/purchase-orders', params),
  /** { view?: overview } → 采购单、版本、运单签收和逐行验收进度 */
  detail: (id, params) => http.get(`/purchase-orders/${id}`, params),
  /** 采购单草稿 → 后端核算的商品明细、运费、总额与件数 */
  preview: data => http.post('/purchase-orders/preview', data, { loading: true }),
  /** { kind, requestKey } → 原操作的回执或已结束状态，无回执时阻止后到的相同提交 */
  reconcile: data => http.post('/purchase-orders/reconcile', data, { loading: true, showError: false }),
  /** { requestKey?, supplierId, supplierVersion?, expectedAt, freight?, remark?, shipment?, lines:[{modelId,quantity,unitCost,attributes?:{storage,ram,color,version}}] } → 采购单；总额由服务端计算 */
  create: (data) => http.post('/purchase-orders', data, { loading: true, showError: false }),
  /** { version, ...采购单草稿 } → 已更新的待发货单 */
  update: (id, data) => http.put(`/purchase-orders/${id}`, data, { loading: true, showError: false }),
  /** 绑定运单 { requestKey?, version, carrier:'SF'|'JD'|'OTHER', trackingNo } → { id, poId?, kind? } */
  addShipment: (id, data) => http.post(`/purchase-orders/${id}/shipments`, data, { loading: true, showError: false }),
  /** { items:[{trackingNo,carrier?}] } → 按输入位置返回候选采购单、冲突状态与全部可签时的 reviewVersion */
  previewParcels: data => http.post('/shipments/preview', data, { showError:false }),
  /** { requestKey, reviewVersion, reason, items:[{trackingNo,carrier?,note?,receiptFileId?}] } → { signed, proofs, orders } */
  receiveBatch: data => http.post('/shipments/receive-batch', data, { showError:false }),
  /** 实际收货后人工登记签收 { requestKey?, version, reason, note?, receiptFileId? } → { received, purchaseStatus?, poId?, shipmentId? }，写审计 */
  receiveShipment: (shipmentId, data) => http.post(`/shipments/${shipmentId}/receive`, data, { loading: true, showError: false }),
  /** { version, items: [{ lineId, templateVersion?, imei1?, imei2?, serialNo?, noSerialReason? }] } → 逐台串码检查结果 */
  verify: (id, data) => http.post(`/purchase-orders/${id}/verify`, data, { showError: false }),
  /** { kind?: all | pass | todo | issues | returned, keyword?, page?, pageSize? } → 逐台记录、数量与单据版本 */
  receipts: (id, params) => http.get(`/purchase-orders/${id}/receipts`, params),
  /** 验收项 ID → 异常处理历史、获准查阅的初验和入库照片 */
  evidence: id => http.get(`/acceptances/${id}/evidence`),
  /** 验收单：带出采购明细与待验收项 */
  acceptanceForm: (id, params) => http.get(`/purchase-orders/${id}/acceptance`, params),
  /**
   * 提交验收 { requestKey, declaredCount, partialConfirmed?, partialReason?, items: [{ lineId, modelId, templateVersion, attributes, imei1, imei2?, retail, wholesale, agentBase, condition?, receiptImages, result:'pass'|'fail', remark? }] }
   * 成本/供应商由采购单确定；requestKey 原样重试可返回同一结果。
   * 数量不符、IMEI 重复、型号不符由服务端阻止并返回错误明细
   */
  submitAcceptance: (id, data) => http.post(`/purchase-orders/${id}/acceptance`, data, { loading: true, showError: false }),
  /** { requestKey?, version, action:'return'|'dispute'|'reinspect', reason, unit?（复验通过时的单台模板参数与三价） } → { resolved, unitId?, purchaseStatus } */
  resolveAcceptance: (id, data) => http.post(`/acceptances/${id}/resolve`, data, { loading: true, showError: false }),
  /** { requestKey?, version, reason } → { id, deleted, poId? }；仅老板可删除采购单，保留审计记录 */
  remove: (id, data) => http.del(`/purchase-orders/${id}`, data, { loading: true, showError: false })
};
