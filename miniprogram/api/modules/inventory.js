/** 单机库存（框架文档 第五章）：成本等字段由服务端按角色裁剪 */
const { http } = require('../../utils/request');

// 档案写入携带 { view:'work', requestKey } 时只返回精简回执，页面自己提示并核对结果。
// 老调用沿用单机视图、原操作结果或开关，继续由服务端裁剪字段。
const writing = data => ({ loading: true, showError: data.view !== 'work' });

module.exports = {
  /** { operation, requestKey } → 原库存提交状态，已提交时返回 id 或批量结果，缺失时关闭原编号 */
  checkSubmission: data => http.post('/units/reconcile', data, { showError: false }),
  /** { bucket: alerts/empty/watch/all, keyword?, modelId?, page?, pageSize? } → 按型号汇总的现货、缺口与有权查看的采购余量 */
  levels: params => http.get('/models/levels', params, { showError:false }),
  /** 老板修改型号最低可售数。{ version, minimum, reason } → { id, minimum, version }。设为 0 关闭提醒。 */
  setLevel: (id, data) => http.put(`/models/${id}/level`, data, { showError:false }),
  /** 切换已售自有设备归档 {archived, cycle, reason} → {id, archived}，仅老板 */
  setSoldArchive: (id, data) => http.patch(`/units/${id}/sold-archive`, data, writing(data)),
  /** { status?, keyword?, imei?, modelId?, category?, lotId?, noSerial?, ageingOver?, minPrice?, maxPrice?, page?, pageSize? } → { list, total, counts, summary:{ inStock, retailTotal, costTotal? } }；summary 为全库在库（in_stock）汇总，不随筛选变化，costTotal 仅成本可见角色返回；keyword 支持型号、规格、可见串码及尾号；lotId 为按数量入库的同批，noSerial 只看无 IMEI 也无序列号的设备 */
  list: (params) => http.get('/units', params),
  /** 分页库存卡片，除 list 条件外支持 condition(used/new)、sharing(shop/peer/agent/agent_off/private)、sort(oldest/low/high)。返回脱敏串码、缩略图、渠道开关和可见金额 */
  cards: params => http.get('/units', { ...params, view: 'cards' }, { showError: false }),
  /** { withdrawn, cycle, reason } → { id, status }；仅老板可移出或恢复自有可售设备 */
  setWithdrawal: (id, data) => http.patch(`/units/${id}/withdrawal`, data, writing(data)),
  /** 单台档案；有借还权限且设备在未完结借还单中时带 loan{id,no,type} */
  detail: (id) => http.get(`/units/${id}`),
  /** { reason } → { id, deleted }；仅老板可作废未关联业务单据的独立入库设备 */
  remove: (id, data) => http.del(`/units/${id}`, data, writing(data)),
  /** 改价 { retail?, wholesale?, agentBase?, reason, priceVersion } → 最新员工单机视图；需改价与库存权限，写审计 */
  updatePrice: (id, data) => http.patch(`/units/${id}/price`, data, writing(data)),
  /** 在库自有设备公开实拍编辑 → { version, flags, files }，需库存和入库权限 */
  album: id => http.get(`/units/${id}/public-media`, {}, { showError: false }),
  /** { version, fileIds: string[0..9], reason } → { id, updated }，只更新实拍的顺序和引用 */
  saveAlbum: (id, data) => http.put(`/units/${id}/public-media`, data, { showError: false }),
  /** 在库自有设备编辑表单 → { editVersion, fields, values, condition?, cost?, peerDesc?, customerDesc?, internalNote? } */
  editForm: (id) => http.get(`/units/${id}/edit-form`),
  /** { editVersion, reason, cost?, condition?, attributes?, peerDesc?, customerDesc?, internalNote? } → { id }；只传改动项 */
  updateDetails: (id, data) => http.patch(`/units/${id}/details`, data, writing(data)),
  /** 单机分享开关 { showInShop?, sharePeer?, shareAgent?, expected:{ flags, priceVersion }, reason } → 最新渠道开关 */
  updateShareFlags: (id, data) => http.patch(`/units/${id}/share-flags`, data, { showError: false }),
  /** 按选择顺序核对 1 至 100 个 ID → { states: { 仍在库的设备ID: 当前转发开关 } } */
  checkShareAgent: unitIds => http.post('/units/share-flags/check', { unitIds }, { showError: false }),
  /** 批量开关代理转发 { unitIds: string[1..100], shareAgent: boolean, expected: boolean[], reason } → { updated, shareAgent }；整批事务，开启时须全部为在库可售，逐台写审计 */
  batchShareAgent: (data) => http.patch('/units/share-flags', data, { loading: true, showError: false }),
  /** { page?, pageSize?, view?: 'timeline' } → { list, total, page, pageSize, includesAudit }。按岗位关联原单，时间线仅对有审计权限的员工追加可见改动 */
  ledger: (id, params) => http.get(`/units/${id}/ledger`, params, { showError: false }),
  /** 单台标签数据 → { unitId, qrcodeText, name, ... }，批发价与完整 IMEI 按权限返回 */
  label: (id) => http.get(`/units/${id}/label`),
  /** 1 至 50 个设备编号 → { labels, config, day, version, reviewVersion }，预览不记导出 */
  previewLabels: (unitIds) => http.post('/units/labels/preview',{unitIds},{showError:false}),
  /** { unitIds, reviewVersion, dpi, reason, confirmed, requestKey } → 已审计的标签批次和有效期限 */
  exportLabels: (data) => http.post('/units/labels/export',data,{showError:false}),
  /** { requestKey, operation:'print' } → 核对原批次，内容未变且有效时可恢复本次生成 */
  checkLabels: (data) => http.post('/units/labels/reconcile',data,{showError:false}),
  /** 当前样式 → { config, version, updatedAt }，未保存过时 config 为 {} */
  labelTemplate: () => http.get('/label-template',{layout:2}),
  /** { config, version } → 规范化的样式、日期和发布核对版本 */
  previewLabelTemplate: (data) => http.post('/label-template/preview',data,{showError:false}),
  /** { config, version, reviewVersion, confirmed, requestKey } → 全店样式版本 */
  saveLabelTemplate: (data) => http.put('/label-template',data,{showError:false}),
  /** { requestKey, operation:'label' } → 核对已发布样式版本或封存未写入编号 */
  checkLabelTemplate: (data) => http.post('/label-template/reconcile',data,{showError:false}),
  /** { page, pageSize } → 标签样式发布记录分页 */
  labelHistory: params => http.get('/label-template/history',params),
  /** 版本号 → 可重新编辑的旧样式 */
  labelVersion: version => http.get(`/label-template/history/${version}`),
  /** 当前排序 → { config, version, updatedAt, brands, unitIds, pins }，置顶按勾选顺序 */
  shopSort: () => http.get('/shop-sort'),
  /** 置顶草稿设备编号 → { pins }，只读取当前可见渠道、状态、脱敏串码和图片 */
  shopPinSelection: (unitIds) => http.post('/shop-sort/selection',{unitIds},{showError:false}),
  /** { config, unitIds, version } → { reviewVersion, channels, pins, now }，返回各渠道线上与试排的前十台 */
  previewShopSort: (data) => http.post('/shop-sort/preview',data,{showError:false}),
  /** 发布 { config, unitIds, version, reviewVersion, confirmed, requestKey } → { operation, version } */
  saveShopSort: (data) => http.put('/shop-sort',data,{showError:false}),
  /** { requestKey, operation:'sort' } → 核对排序发布回执或封存未写入的编号 */
  checkShopSort: (data) => http.post('/shop-sort/reconcile',data,{showError:false}),
  /** { page, pageSize } → 当前排序发布记录分页 */
  shopSortHistory: (params) => http.get('/shop-sort/history',params),
  /** 历史版本号 → 规则与按当前库存更新过的置顶列表 */
  shopSortVersion: (version) => http.get(`/shop-sort/history/${version}`),
  /** 首页海报（仅老板） → { config: { blocks }, version, updatedAt, now }，图片地址临时签发 */
  shopHome: () => http.get('/shop-home'),
  /** 发布海报 { config, version, reviewVersion, confirmed, requestKey } → { operation, version }，图片仅提交 fileId */
  saveShopHome: (data) => http.put('/shop-home', data, { showError: false }),
  /** { config, version } → { config, now, active, reviewVersion }，仅预览，不发布 */
  previewShopHome: (data) => http.post('/shop-home/preview',data,{showError:false}),
  /** { requestKey, operation:'home' } → 已发布回执或确认未写入 */
  checkShopHome: (data) => http.post('/shop-home/reconcile',data,{showError:false}),
  /** { page, pageSize } → 只读发布记录分页 */
  shopHomeHistory: (params) => http.get('/shop-home/history',params),
  /** 版本号 → 可重新编辑的历史海报与临时图片地址 */
  shopHomeVersion: (version) => http.get(`/shop-home/history/${version}`),
  /** 复检用入库时模板快照 → { fields, values, hiddenKeys, templateVersion, inspectionVersion }；不返回原始模板/供应商 */
  recheckForm: (id) => http.get(`/units/${id}/recheck-form`),
  /** { result:'pass'|'fail', reason, inspectionVersion, attributes:仅改动字段 } → 最新员工单机视图；型号/串码/货源不可修改 */
  recheck: (id, data) => http.post(`/units/${id}/recheck`, data, writing(data)),
  /** { reason, restockToken } → { id, status }；已售自有设备按原流水重新入库 */
  restock: (id, data) => http.post(`/units/${id}/restock`, data, writing(data)),
  /** 盘点单或结果编号、异常项编号、是否已结盘 → { code }，单独校验完整串码权限 */
  stocktakeExtra: (id, target, report) => http.get(report ? `/stocktakes/${id}/extra` : `/stocktake-sessions/${id}/extra`, { target }, { showError: false }),
  /** 盘点单号或结果编号 → 仅返回当前状态和记录版本，供前台协作时核对进度 */
  stocktakeStamp: (id, report) => http.get(report ? `/stocktakes/${id}` : `/stocktake-sessions/${id}`, { view: 'stamp' }, { showError: false }),
  /** { statuses, modelId? | category? } → 各状态实数、应盘台数、清单版本 */
  previewStocktake: data => http.post('/stocktake-sessions/preview', data, { showError: false }),
  /** { operation, requestKey } → 当前员工原操作的 committed 回执，未写入则封存编号并返回 closed */
  checkStocktake: data => http.post('/stocktake-sessions/reconcile', data, { showError: false }),
  /** { status?: 'open'|'closed'|'cancelled', page?, pageSize? } → 盘点单分页（范围、开单人、应盘/已盘/异常数），默认进行中 */
  stocktakeSessions: (params) => http.get('/stocktake-sessions', params),
  /** { requestKey, statuses, modelId? | category?, note?, view:'work', scopeVersion } → { sessionId, expectedCount }，按最新快照开单 */
  startStocktake: (data) => http.post('/stocktake-sessions', data, { showError: false }),
  /** sessionId → { id, status, scope, note, operator, createdAt, expectedCount, scannedCount, extraCount, stocktakeId } */
  stocktakeSession: (id) => http.get(`/stocktake-sessions/${id}`),
  /** sessionId, { view:'work', state, keyword?, version?, page?, pageSize? } → 待盘、已盘、异常、变动、撤销清单与进度 */
  stocktakeUnits: (id, params) => http.get(`/stocktake-sessions/${id}/units`, params, { showError: false }),
  /** sessionId, { view:'work', codes, requestKey } → { list, expectedCount, scannedCount, extraCount }；重复扫码不重复计数 */
  scanStocktake: (id, data) => http.post(`/stocktake-sessions/${id}/scans`, data, { showError: false }),
  /** sessionId, { scanId, requestKey, reason } → { reversed, scanId }；仅撤销指定的扫码事件 */
  undoStocktake: (id, data) => http.post(`/stocktake-sessions/${id}/undo`, data, { showError: false }),
  /** sessionId → 结盘预览 { version, expectedCount, scannedCount, extraCount, changedCount, missingCount } */
  reviewStocktake: id => http.get(`/stocktake-sessions/${id}/review`, {}, { showError: false }),
  /** sessionId, { view:'work', requestKey, version } → { sessionId, reportId }；同一提交只结盘一次，不改库存 */
  closeStocktake: (id, data) => http.post(`/stocktake-sessions/${id}/close`, data, { showError: false }),
  /** sessionId, { view:'work', reason, revision, requestKey } → { sessionId, cancelled } */
  cancelStocktake: (id, data) => http.post(`/stocktake-sessions/${id}/cancel`, data, { showError: false }),
  /** { view:'work', bucket, mine?, keyword?, page?, pageSize? } → 盘点分页与各进度下的数量 */
  stocktakes: (params) => http.get('/stocktakes', params, { showError: false }),
  /** id → 盘点结果：missing（带 resolution）、changed（盘点期间离店）、extra（带 key 与 resolution）；原计数不随库存变化 */
  stocktakeDetail: (id) => http.get(`/stocktakes/${id}`),
  /** reportId, { state, version?, keyword?, page?, pageSize? } → 差异、已盘或状态变动的分页清单与结盘汇总 */
  stocktakeItems: (id, params) => http.get(`/stocktakes/${id}/items`, params, { showError: false }),
  /** reportId, { type, target, page?, pageSize? } → 单项处理历史与最新处理编号 */
  stocktakeHistory: (id, params) => http.get(`/stocktakes/${id}/resolutions`, params, { showError: false }),
  /** reportId, { view:'work', type, target, resolution, previous, note, requestKey } → 追加结论的编号，不改库存 */
  resolveStocktake: (id, data) => http.post(`/stocktakes/${id}/resolutions`, data, { showError: false })
};
