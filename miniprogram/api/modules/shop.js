/**
 * 顾客端公开接口（框架文档 九.1 / 十一）
 * 服务端按访问身份（登录用户 + X-Channel 分享记录）决定返回零售价/同行价/代理分享价，
 * 绝不返回成本、供应商、内部备注、完整 IMEI。
 */
const { http } = require('../../utils/request');

const channel = require('../../utils/channel');
const events = require('../../utils/events');

const { snapshot, save } = require('../../utils/shop-snapshot');
let catalogRequest;
let catalogDirty = false;
events.on('business:changed', () => {
  catalogDirty = true;
  catalogRequest = null;
  save('catalog', null);
});
function categories({ fresh } = {}) {
  const request = () => http.get('/shop/categories', fresh || catalogDirty ? { fresh: true } : undefined, { optionalSession: true });
  if (channel.getHeaderValue()) return request();
  if (!fresh && !catalogDirty) {
    const saved = snapshot('catalog');
    if (saved) return Promise.resolve(saved);
  }
  if (!fresh && catalogRequest) return catalogRequest;
  const pending = request().then(value => {
    if (pending === catalogRequest) {
      catalogDirty = false;
      save('catalog', value);
    }
    return value;
  }).finally(() => { if (pending === catalogRequest) catalogRequest = null; });
  catalogRequest = pending;
  return pending;
}

module.exports = {
  /** 首页：当前在售现货数、品牌筛选项、老板设置的自定义内容 blocks（文字/图片，图片为签名地址 imageUrl） */
  home: ({ blocksOnly } = {}) => http.get('/shop/home', blocksOnly ? { blocksOnly } : undefined, { optionalSession: true }),
  /**
   * 商品列表 { keyword, brand, category, modelId, condition(used|new), grade, priceMin, priceMax, batteryMin, sort(price_asc|price_desc), page, pageSize } → { list, total }
   * 成色/电池/价格按当前渠道公开可见的取值由服务端筛选；价格为当前渠道价（零售/同行/分享快照）
   */
  units: params => http.get('/shop/units', params, { optionalSession: true }),
  /** 收藏分页 {page,pageSize} → 当前渠道可见的设备、收藏时间和相对收藏时的价格变化 */
  favorites: params => http.get('/shop/favorites', params, { requireSession: true, showError: false }),
  /** 设置本人收藏目标状态 → {unitId,active,favoriteCount}，不能传递价格或身份 */
  setFavorite: (id, active) => http.put(`/shop/favorites/${id}`, { active }, { requireSession: true, showError: false }),
  /** 对比 1～3 台普通商城设备 → 按输入顺序返回授权公开参数，失效项只保留 id 与 unavailable */
  compare: ids => http.get('/shop/compare', { ids: Array.isArray(ids) ? ids.join(',') : ids }, { optionalSession: true, showError: false }),
  /** 可见商品库存和价格的版本。分享请求只核对指定分享内的设备。 */
  availability: shareId => http.get('/shop/availability', {}, { optionalSession: true, showError: false, header: { 'X-Channel': shareId || '' } }),
  /** 单机详情（一机一档），price 字段已由服务端按身份计算 */
  unit: (id, shareId) => http.get(`/shop/units/${id}`, undefined, { optionalSession: true, ...(shareId !== undefined ? { header: { 'X-Channel': shareId } } : {}) }),
  /** 分类树：分类 → 品牌 → 系列 → 型号 */
  categories,
  /** 预约可选时段与北京时间日期范围 → {timeSlots,minDate,maxDate,notice}；提交仍需门店确认 */
  contactOptions: () => http.get('/shop/contact-options', undefined, { optionalSession: true }),
  /** {requestKey,unitId?,content,phone,name?} → 本人咨询快照；shareId固定本次来源，重试不更换 */
  consult: (data, shareId) => http.post('/shop/consults', data, {requireSession:true,loading:true,...(shareId !== undefined?{header:{'X-Channel':shareId}}:{})}),
  /** {requestKey,unitId?,content?,phone,name,date,timeSlot} → 本人预约；不锁库存/价格 */
  appointment: (data, shareId) => http.post('/shop/appointments', data, {requireSession:true,loading:true,...(shareId !== undefined?{header:{'X-Channel':shareId}}:{})}),
  /** 代理链接下单 {requestKey,unitId,name,phone,content?} + 代理分享 shareId → 本人订单（kind=order，含 agentOrder 锁定到期时间与分享价）；仅代理链接可下单，锁库期间门店确认成交 */
  order: (data, shareId) => http.post('/shop/orders', data, {requireSession:true,loading:true,header:{'X-Channel':shareId}}),
  /** {kind?,status?,page?,pageSize?} → 本人咨询/预约/下单分页，内部备注不返回 */
  requests: params => http.get('/shop/requests', params, { requireSession: true }),
  /** id → 本人记录/公开时间线；其他账号404 */
  request: id => http.get(`/shop/requests/${id}`, undefined, { requireSession: true }),
  /** {requestKey,version,reason} → {id,status,version}；结果未知时原样重试 */
  cancelRequest: (id,data) => http.patch(`/shop/requests/${id}/cancel`,data)
};
