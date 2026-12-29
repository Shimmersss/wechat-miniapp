/** 经营统计与对账（框架文档 8.2 统一口径） */
const { http } = require('../../utils/request');

module.exports = {
  /** { range?: day|week|month 或 from + to, dimension?: model|store|staff } → 同次快照的
   * { from,to,asOf,overview,comparison,visits,breakdown,grain,trend,daily }，周/月汇总另附日明细。 */
  insights: params => http.get('/stats/insights', params, { showError: false }),
  /** 同一时段的经营概览、访问、销售趋势、访问趋势与维度拆分 */
  bundle: params => http.get('/stats/bundle', params),
  /** { range: 'day'|'week'|'month', from, to } */
  overview: (params) => http.get('/stats/overview', params),
  /** 按型号 / 员工 / 门店维度 { dimension, range } */
  breakdown: (params) => http.get('/stats/breakdown', params, { showError: false }),
  /** {range?,from?,to?} → 北京时间按日补零的销售净额/退款/利润趋势 */
  trend: params => http.get('/stats/trend', params),
  /** {range?,from?,to?} → 按日UV/PV补零趋势，服务器接收时间为准 */
  visitTrend: params => http.get('/stats/visit-trend', params),
  visits: (params) => http.get('/stats/visits', params),
  ageing: (params) => http.get('/stats/ageing', params),
  /**
   * 代理收益对账 {range?,from?,to?} → {list:[{agentId,agentName,soldQty,salesAmount,earned,returnedQty,reversed,net,settled,pending}],summary,from,to,definition}
   * 成交收益按收款、冲回按退货、已转账按标记时间统计；pending 为当前累计待转账。需代理审核或收益转账权限
   */
  agentEarnings: (params) => http.get('/stats/agent-earnings', params, { showError: false }),
  /** {requestKey,range?/from?/to?,reason} → {id,filename,expiresAt,rows}；生成15分钟内可取的固定快照，需导出权限和原因 */
  exportReport: (data) => http.post('/stats/export', data, { showError: false }),
  /** { page?,pageSize? } → 本人有效期内的导出记录 { list:[{id,createdAt,expiresAt,from,to,rows}],total,page,pageSize,asOf } */
  exports: params => http.get('/stats/exports', params, { showError: false }),
  /** id → {id,filename,expiresAt,rows,csv?或url?}；仅创建人且当前仍有权限可取，权限变化会裁剪成本/毛利列 */
  exportContent: id => http.get('/stats/exports/'+id, {}, { showError: false })
};
