const { rpc,fail } = require('./shared/gateway');
const { prepare,integer,text } = require('./input');

function checkFields(data,keys) {
  if (!data || Array.isArray(data) || Object.keys(data).some(k => !keys.includes(k))) fail(400,'补货提醒参数无效');
}

module.exports = function levels(action,ctx,user) {
  const data = ctx.data;
  if (action === 'models.levels') {
    checkFields(data,['page','pageSize','modelId','bucket','keyword']);
    const bucket = data.bucket ?? 'alerts';
    if (!['alerts','empty','watch','all'].includes(bucket)) fail(400,'补货筛选项无效');
    const pageSize = integer(data.pageSize ?? 20,'每页数量',1,40);
    const { d } = prepare('models.library',{ keyword:data.keyword, page:data.page, pageSize },{},user);
    const params = { page:d.page,pageSize,tokens:d.tokens,bucket };
    if (data.modelId !== undefined) params.modelId = text(data.modelId,'型号',60);
    return rpc('api_stock_levels',{ p_user:user, p_data:params });
  }
  if (user.role !== 'boss') fail(403,'仅老板可以设置补货提醒');
  checkFields(data,['version','minimum','reason']);
  if (typeof data.version !== 'string' || !/^[0-9a-f]{64}$/.test(data.version)) fail(400,'补货设置版本无效');
  const change = { minimum:integer(data.minimum,'最低可售数',0,9999),version:data.version,reason:text(data.reason,'操作原因',100) };
  return rpc('api_set_stock_level',{ p_model:text(ctx.params.id,'型号',60), p_user:user,p_data:change,p_request_id:ctx.requestId });
};
