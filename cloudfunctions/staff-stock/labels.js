const { fail,hash,rpc }=require('./shared/gateway');
const { text,integer }=require('./shared/stock-input');
const { normalizeLabelTemplate }=require('./shared/label-template');

const uuid=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function only(body,keys) {
  if (!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).some(k=>!keys.includes(k))) fail(400,'标签参数无效');
}
function requestKey(body) {
  const key=text(body.requestKey,'核对编号',100);
  if (!/^[a-zA-Z0-9_-]{10,100}$/.test(key)) fail(400,'核对编号无效');
  return key;
}
function devices(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length>50 || ids.some(id=>typeof id!=='string' || !uuid.test(id)))
    fail(400,'请选择 1 至 50 台不同的设备');
  const lower=ids.map(id=>id.toLowerCase());
  if (new Set(lower).size!==ids.length) fail(400,'请选择不同的设备');
  return lower;
}
function parse(kind,mode,body,params) {
  if (mode==='reconcile') {
    only(body,['requestKey','operation']);
    if (body.operation!==kind) fail(400,'标签核对类型无效');
    return {requestKey:requestKey(body)};
  }
  if (mode==='revision') {
    only(body,[]);
    return {version:integer(params.version,'样式版本',1,2147483647)};
  }
  if (mode==='history') {
    only(body,['page','pageSize']);
    return {page:integer(body.page??1,'页码',1,1000000),pageSize:integer(body.pageSize??10,'每页数量',1,20)};
  }
  const print=kind==='print';
  const write=mode==='publish' || mode==='export';
  only(body,[...(print?['unitIds']:['config','version']),
    ...(write?['requestKey','confirmed','reviewVersion']:[]),...(mode==='export'?['dpi','reason']:[])]);
  let data;
  if (print) data={unitIds:devices(body.unitIds)};
  else {
    if (!Number.isSafeInteger(body.version) || body.version<0 || body.version>=2147483647) fail(400,'标签版本无效');
    data={config:normalizeLabelTemplate(body.config),version:body.version};
  }
  if (!write) return data;
  if (body.confirmed!==true || typeof body.reviewVersion!=='string' || !/^[a-f0-9]{32}$/.test(body.reviewVersion))
    fail(400,'请先核对标签内容');
  if (print) {
    if (![203,300].includes(body.dpi)) fail(400,'请选择 203 或 300 DPI');
    data.dpi=body.dpi;
    data.reason=text(body.reason,'导出原因',200);
  }
  return {...data,requestKey:requestKey(body),confirmed:true,reviewVersion:body.reviewVersion};
}

function handles(action,data) {
  return action.startsWith('labels.') || action.startsWith('studio.') ||
    (action==='units.labels.export' || action==='labelTemplate.save') &&
    ['requestKey','reviewVersion','confirmed'].some(key=>data?.[key]!==undefined);
}
async function run(action,ctx,user) {
  const print=action.startsWith('labels.') || action==='units.labels.export';
  const kind=print?'print':'label';
  if (!print && user.role!=='boss') fail(403,'仅老板账号可管理标签样式');
  const mode=action==='labelTemplate.save'?'publish':action.split('.').pop();
  const d=parse(kind,mode,ctx.data,ctx.params);
  if (mode==='publish' || mode==='export') d.signature=hash(JSON.stringify([kind,user.id,d]));
  return rpc(print?'api_label_print':'api_label_studio',{p_action:mode,p_data:d,p_user:user,p_request_id:ctx.requestId});
}
module.exports={handles,run};
