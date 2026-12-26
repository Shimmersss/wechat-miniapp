const { fail, rpc } = require('./shared/gateway');
const { text } = require('./shared/stock-input');
const { prepare } = require('./shared/report-input');
const audit = require('./shared/audit-view');

const areas = ['team','sales','stock','service','supply','agent','contact','export','settings','other'];
const base = ['actorId','action','objectId','from','to','page','pageSize'];
const journal = ['view','area','requestId','keyword','anchor','cursor'];
function number(value) {
  const digits = text(value,'日志编号',19);
  if (!/^[1-9][0-9]{0,18}$/.test(digits) || (digits.length===19 && digits>'9223372036854775807')) fail(400,'日志编号无效');
  return digits;
}
function validate(input, keys) {
  if (Object.keys(input).some(k=>!keys.includes(k))) fail(400,'日志参数无效');
}
function parse(action, {data:input,params}) {
  if (action==='audit.filters' || action==='audit.detail') {
    validate(input,[]);
    return action==='audit.detail' ? ['detail',{id:number(params.id)}] : ['filters',{}];
  }
  const cards = input.view==='journal';
  validate(input,cards ? base.concat(journal) : base);
  const {d}=prepare('audit.list',input,{});
  if (d.from && d.to && d.from>d.to) fail(400,'起始日不能晚于结束日');
  if (!cards) return ['legacy',d];
  if (d.pageSize>50 || d.area && !areas.includes(d.area)) fail(400,'日志范围无效');
  for (const key of ['area','actorId','action','objectId','requestId','keyword','cursor','anchor']) {
    if (d[key]===undefined || d[key]==='') delete d[key];
    else if (typeof d[key]!=='string') fail(400,'日志筛选无效');
  }
  if (d.keyword) {
    d.keyword=text(d.keyword,'关键字',100).normalize('NFKC');
    d.actionTerms=Object.keys(audit.titles).filter(action=>audit.titles[action].includes(d.keyword));
  }
  if (d.requestId) d.requestId=text(d.requestId,'请求编号',100);
  if (d.anchor) d.anchor=number(d.anchor);
  if (d.cursor) d.cursor=number(d.cursor);
  if ((d.page>1)!==!!d.cursor || !!d.anchor!==!!d.cursor) fail(400,'请刷新后重新翻页');
  delete d.offset;
  return ['cards',d];
}

module.exports=async function journalView(action,ctx,user) {
  const [mode,data]=parse(action,ctx);
  const lookup=mode==='cards' && /^(SO|PO|LN|RO)[a-f\d-]{20,40}$/i.test(data.keyword);
  const result=await rpc(lookup?'api_audit_lookup':'api_audit_journal',{p_action:mode,p_data:data,p_user:user});
  if (mode==='filters') return { ...result,titles:audit.titles };
  if (mode==='detail') return audit.detail(result.rows[0],user);
  if (mode==='cards') return audit.cards(result,data);
  return audit.list(result,user,data);
};
