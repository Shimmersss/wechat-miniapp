/** 单机库存（框架文档 第五章）：成本等字段由服务端按角色裁剪 */
const { http } = require('../../utils/request');

module.exports = {
  /** 切换已售自有设备归档 {archived, cycle, reason} → {id, archived}，仅老板 */
  setSoldArchive: (id, data) => http.patch(`/units/${id}/sold-archive`, data, { loading: true }),
  /** { status?, keyword?, imei?, modelId?, category?, lotId?, noSerial?, ageingOver?, minPrice?, maxPrice?, page?, pageSize? } → { list, total, counts, summary:{ inStock, retailTotal, costTotal? } }；summary 为全库在库（in_stock）汇总，不随筛选变化，costTotal 仅成本可见角色返回；keyword 支持型号、规格、可见串码及尾号；lotId 为按数量入库的同批，noSerial 只看无 IMEI 也无序列号的设备 */
  list: (params) => http.get('/units', params),
  /** 分页库存卡片，除 list 条件外支持 condition(used/new)、sharing(shop/peer/agent/agent_off/private)、sort(oldest/low/high)。返回脱敏串码、缩略图、渠道开关和可见金额 */
  cards: params => http.get('/units', { ...params, view: 'cards' }, { showError: false }),
  /** { withdrawn, cycle, reason } → { id, status }；仅老板可移出或恢复自有可售设备 */
  setWithdrawal: (id, data) => http.patch(`/units/${id}/withdrawal`, data, { loading: true }),
  /** 单台档案；有借还权限且设备在未完结借还单中时带 loan{id,no,type} */
  detail: (id) => http.get(`/units/${id}`),
  /** { reason } → { id, deleted }；仅老板可作废未关联业务单据的独立入库设备 */
  remove: (id, data) => http.del(`/units/${id}`, data, { loading: true }),
  /** 改价 { retail?, wholesale?, agentBase?, reason, priceVersion } → 最新员工单机视图；需改价与库存权限，写审计 */
  updatePrice: (id, data) => http.patch(`/units/${id}/price`, data, { loading: true }),
  /** 在库自有设备公开实拍编辑 → { version, flags, files }，需库存和入库权限 */
  album: id => http.get(`/units/${id}/public-media`, {}, { showError: false }),
  /** { version, fileIds: string[0..9], reason } → { id, updated }，只更新实拍的顺序和引用 */
  saveAlbum: (id, data) => http.put(`/units/${id}/public-media`, data, { showError: false }),
  /** 在库自有设备编辑表单 → { editVersion, fields, values, condition?, cost?, peerDesc?, customerDesc?, internalNote? } */
  editForm: (id) => http.get(`/units/${id}/edit-form`),
  /** { editVersion, reason, cost?, condition?, attributes?, peerDesc?, customerDesc?, internalNote? } → { id }；只传改动项 */
  updateDetails: (id, data) => http.patch(`/units/${id}/details`, data, { loading: true }),
  /** 单机分享开关 { showInShop?, sharePeer?, shareAgent?, expected:{ flags, priceVersion }, reason } → 最新渠道开关 */
  updateShareFlags: (id, data) => http.patch(`/units/${id}/share-flags`, data, { showError: false }),
  /** 按选择顺序核对 1 至 100 个 ID → { states: { 仍在库的设备ID: 当前转发开关 } } */
  checkShareAgent: unitIds => http.post('/units/share-flags/check', { unitIds }, { showError: false }),
  /** 批量开关代理转发 { unitIds: string[1..100], shareAgent: boolean, expected: boolean[], reason } → { updated, shareAgent }；整批事务，开启时须全部为在库可售，逐台写审计 */
  batchShareAgent: (data) => http.patch('/units/share-flags', data, { loading: true, showError: false }),
  /** { page?, pageSize?, view?: 'timeline' } → { list, total, page, pageSize, includesAudit }。按岗位关联原单，时间线仅对有审计权限的员工追加可见改动 */
  ledger: (id, params) => http.get(`/units/${id}/ledger`, params, { showError: false }),
  /** 标签数据（打印用） */
  /** 单台标签数据 → { unitId, qrcodeText, name, storage, ram, grade, color, battery, warrantyUntil, shopWarranty, condition, activation, networkLock, repairStatus, system, version, retail, wholesale?, imei1?, imeiMasked, serialMasked }；批发价与完整 IMEI 按权限返回 */
  label: (id) => http.get(`/units/${id}/label`),
  /** 按勾选顺序读出 1～50 台设备的授权标签并逐台记审计 → { labels } */
  exportLabels: (unitIds, reason) => http.post('/units/labels/export', { unitIds, reason }, { showError: false }),
  /** 全店标签样式 → { config, version }；未保存过时 config 为 {}、version 为 0 */
  labelTemplate: () => http.get('/label-template', { layout: 2 }),
  /** 保存标签样式（仅老板） { config, version } → { config, version } */
  saveLabelTemplate: (data) => http.put('/label-template', data, { loading: true }),
  /** 商城综合排序设置（仅老板） → { config, version, brands: [{ value, label }], pins: [{ unitId, name, storage, color, status, imeiMasked }] } */
  shopSort: () => http.get('/shop-sort'),
  /** 保存排序规则 { config: { rules, brandOrder, viewDays }, version } → { config, version } */
  saveShopSort: (data) => http.put('/shop-sort', data),
  /** 替换置顶设备列表（按先后，最多 20 台） { unitIds } → { pinned } */
  saveShopPins: (unitIds) => http.put('/shop-sort/pins', { unitIds }),
  /** 顾客端首页自定义内容（仅老板） → { config: { blocks }, version }；图片块附带签名地址 imageUrl（图片已删除时为空） */
  shopHome: () => http.get('/shop-home'),
  /** 保存首页内容 { config: { blocks }, version } → { config, version }；图片块只提交 fileId */
  saveShopHome: (data) => http.put('/shop-home', data, { loading: true }),
  /** 复检用入库时模板快照 → { fields, values, hiddenKeys, templateVersion, inspectionVersion }；不返回原始模板/供应商 */
  recheckForm: (id) => http.get(`/units/${id}/recheck-form`),
  /** { result:'pass'|'fail', reason, inspectionVersion, attributes:仅改动字段 } → 最新员工单机视图；型号/串码/货源不可修改 */
  recheck: (id, data) => http.post(`/units/${id}/recheck`, data, { loading: true }),
  /** { reason, restockToken } → { id, status }；已售自有设备按原流水重新入库 */
  restock: (id, data) => http.post(`/units/${id}/restock`, data, { loading: true }),
  /** { status?: 'open'|'closed'|'cancelled', page?, pageSize? } → 盘点单分页（范围、开单人、应盘/已盘/异常数），默认进行中 */
  stocktakeSessions: (params) => http.get('/stocktake-sessions', params),
  /** { requestKey, statuses?, modelId? | category?, note? } → 盘点单；开单时按范围快照应盘清单，只能选店内状态 */
  startStocktake: (data) => http.post('/stocktake-sessions', data, { loading: true }),
  /** sessionId → { id, status, scope, note, operator, createdAt, expectedCount, scannedCount, extraCount, stocktakeId } */
  stocktakeSession: (id) => http.get(`/stocktake-sessions/${id}`),
  /** sessionId, { state: 'pending'|'scanned'|'extra', page?, pageSize? } → 待盘/已盘设备（员工单机视图 + scannedAt/scanner）或异常编号 */
  stocktakeUnits: (id, params) => http.get(`/stocktake-sessions/${id}/units`, params),
  /** sessionId, { code } → { result:'matched'|'duplicate'|'out_of_scope'|'unknown', message, code, unit, expectedCount, scannedCount, extraCount }；重复扫码不重复计数 */
  scanStocktake: (id, data) => http.post(`/stocktake-sessions/${id}/scans`, data),
  /** sessionId → 盘点结果详情（同 stocktakeDetail）；重复提交返回同一结果，不改库存 */
  closeStocktake: (id) => http.post(`/stocktake-sessions/${id}/close`, {}, { loading: true }),
  /** sessionId, { reason } → 已作废的盘点单 */
  cancelStocktake: (id, data) => http.post(`/stocktake-sessions/${id}/cancel`, data, { loading: true }),
  /** { page?, pageSize? } → 已结束盘点分页（范围、时间、操作人、缺失/异常/期间变动数、openCount 未处理差异数） */
  stocktakes: (params) => http.get('/stocktakes', params),
  /** id → 盘点结果：missing（带 resolution）、changed（盘点期间离店）、extra（带 key 与 resolution）；原计数不随库存变化 */
  stocktakeDetail: (id) => http.get(`/stocktakes/${id}`),
  /** id, { type:'unit'|'extra', target: unitId|extra.key, resolution: unit→pending/found/lost，extra→pending/handled, note } → 最新盘点结果；只追加处理记录，不改库存 */
  resolveStocktake: (id, data) => http.post(`/stocktakes/${id}/resolutions`, data, { loading: true })
};
