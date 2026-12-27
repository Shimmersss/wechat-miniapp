/**
 * 顾客端公开接口（框架文档 九.1 / 十一）
 * 服务端按访问身份（登录用户 + X-Channel 分享记录）决定返回零售价/同行价/代理分享价，
 * 绝不返回成本、供应商、内部备注、完整 IMEI。
 */
const { http } = require('../../utils/request');
const submit = (path, data, shareId) => http.post(path, data, {
  requireSession: true, showError: false,
  ...(shareId !== undefined ? { header: { 'X-Channel': shareId } } : {})
});

module.exports = {
  /** 首页：当前在售现货数、品牌筛选项、老板设置的自定义内容 blocks（文字/图片，图片为签名地址 imageUrl） */
  home: ({ blocksOnly } = {}) => http.get('/shop/home', blocksOnly ? { blocksOnly } : undefined, { optionalSession: true }),
  /**
   * 商品列表 { keyword, brand, category, modelId, condition(used|new), grade, storage, color, priceMin, priceMax, batteryMin, sort(price_asc|price_desc), page, pageSize, view?:'cards' } → { list, total }
   * 成色/电池/价格按当前渠道公开可见的取值由服务端筛选；价格为当前渠道价（零售/同行/分享快照）
   */
  units: params => http.get('/shop/units', params, { optionalSession: true }),
  /** 1 至 24 台设备 ID → {list,stamp}，按当前用户与分享来源重新核对在售范围并签发公开封面 */
  covers: (ids, shareId) => http.get('/shop/covers', { ids: Array.isArray(ids) ? ids.join(',') : ids },
    { optionalSession: true, showError: false, header: { 'X-Channel': shareId || '' } }),
  /** 当前筛选条件 → {total,minPrice,maxPrice,clear,values,priceCounts,batteryCounts,hasBattery}，各选项保留其余条件独立计数 */
  facets: params => http.get('/shop/facets', params, { optionalSession: true, showError: false }),
  /** 收藏分页 {page,pageSize,view?:'saved',mode?,keyword?,sort?} → 同渠道可见设备、首次收藏价、差额与分组计数 */
  favorites: params => http.get('/shop/favorites', params, { requireSession: true, showError: false }),
  /** 设置本人收藏目标状态 → {unitId,active,favoriteCount}，不能传递价格或身份 */
  setFavorite: (id, active) => http.put(`/shop/favorites/${id}`, { active }, { requireSession: true, showError: false }),
  /** 对比 1～3 台普通商城设备，referenceId 可指定参照 → 原序公开参数与相对差额，失效项只保留 id 与 unavailable */
  compare: (ids, referenceId) => http.get('/shop/compare',
    { ids: Array.isArray(ids) ? ids.join(',') : ids, view: 'board', referenceId }, { optionalSession: true, showError: false }),
  /** 可见商品库存和价格的版本。分享请求只核对指定分享内的设备。 */
  availability: shareId => http.get('/shop/availability', {}, { optionalSession: true, showError: false, header: { 'X-Channel': shareId || '' } }),
  /** 单机详情。view=contact 只取咨询所需的卡片与价格快照。服务端按身份计算 price，contactVersion 用于咨询预约及代理下单时核对 */
  unit: (id, shareId, options = {}) => http.get(`/shop/units/${id}`, options.view ? { view: options.view } : undefined, { optionalSession: true, showError: options.showError !== false, ...(shareId !== undefined ? { header: { 'X-Channel': shareId } } : {}) }),
  /** 当前渠道的分类、品牌、系列、型号、各新旧状态的款数与起价。withStamp 同时返回变化版本。 */
  categories: ({ withStamp } = {}) => http.get('/shop/categories', { withStamp }, { optionalSession: true, showError: false }),
  /** 预约可选时段与北京时间日期范围 → {timeSlots,minDate,maxDate,notice,lockMinutes}；提交仍需门店确认 */
  contactOptions: () => http.get('/shop/contact-options', undefined, { optionalSession: true, showError: false }),
  /** {requestKey,unitId?,contactVersion?,content,phone,name?} → 本人咨询快照。shareId 固定本次来源 */
  consult: (data, shareId) => submit('/shop/consults', data, shareId),
  /** {requestKey,unitId?,contactVersion?,content?,phone,name,date,timeSlot} → 本人预约，不锁库存或价格 */
  appointment: (data, shareId) => submit('/shop/appointments', data, shareId),
  /** {requestKey,unitId,contactVersion,name,phone,content?} + 代理分享编号 → 订单及锁定快照 */
  order: (data, shareId) => submit('/shop/orders', data, shareId),
  /** 只核对本人提交编号，已提交返回 {state:'committed',id,kind}，未收到的编号封存后返回 closed */
  reconcileContact: requestKey => http.post('/shop/requests/reconcile', { requestKey }, { showError: false, requireSession: true }),
  /** {kind?,status?,keyword?,focus?,date?,view?:'cards',page?,pageSize?} → 本人分页，卡片含范围汇总。sold、refund 只查本人意向范围的成交、退款 */
  requests: params => http.get('/shop/requests', params, { requireSession: true, showError: false }),
  /** id → 本人记录、公开时间线和关联成交、退款进度，其他账号 404 */
  request: id => http.get(`/shop/requests/${id}`, undefined, { requireSession: true, showError: false }),
  /** {requestKey,version,reason} → {id,status,version}。结果未知时原样重试 */
  cancelRequest: (id, data) => http.patch(`/shop/requests/${id}/cancel`, data, { showError: false })
};
