/**
 * 分享（框架文档 7.1）：服务端生成分享记录，绑定渠道、分享人、价格版本与有效期。
 * 前端只拿 shareId 拼路径，不在链接里放价格。
 */
const { http } = require('../../utils/request');

module.exports = {
  /** 员工选机 {channel,keyword?,page?,pageSize?,ids?:逗号分隔的编号} → 授权渠道现货、对应价格和版本 */
  candidates: params => http.get('/share/candidates', params, { showError: false }),
  /** {channel?,scope?,keyword?,page?,pageSize?} → 本人分享状态、访问与意向笔数，不含顾客资料 */
  history: params => http.get('/share/links', params, { requireSession: true, showError: false }),
  /** { unitId?:string, unitIds?:string[], versions?:number[], channel: 'customer'|'peer'|'agent' } → { shareId, path, title, price, imageUrl, expireAt } */
  createLink: (data) => http.post('/share/links', data, { requireSession: true, showError: false }),
  /** shareId, thumbnails?, unitId? → 核验整组后按需返回指定设备或合集缩略图，unitCount 是完整台数 */
  resolve: (shareId, thumbnails = false, unitId) => http.get(`/shop/shares/${shareId}`, thumbnails ? { thumbnails: true } : { unitId }, { optionalSession: true, showError: false }),
  /** {reason} → {revoked:true}，仅分享创建者可撤销 */
  revoke: (shareId, data) => http.patch(`/share/links/${shareId}/revoke`, data, { showError: false }),
  /** 海报数据 → {units,expireAt,qrcode:{mime,base64}|null,qrcodeStatus,message?}；缺外部凭据时不返回假小程序码 */
  poster: (shareId) => http.get(`/share/links/${shareId}/poster`, undefined, { showError: false }),
  /** 分享文案 */
  copywriting: (shareId) => http.get(`/share/links/${shareId}/copywriting`, undefined, { showError: false })
};
