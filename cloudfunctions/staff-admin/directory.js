const { fail, hash, rpc } = require('./shared/gateway');
const { integer, text } = require('./shared/stock-input');
const { prepare, rules } = require('./shared/staff-input');
const { isPhone } = require('./shared/validate');

const operations = {
  role:['roleKey','version','permissions','visibleFields'],
  create:['name','phone','roleKey','userId'],
  edit:['staffId','version','name','phone','roleKey','handoff'],
  bind:['staffId','version','userId'],
  unbind:['staffId','version','handoff'],
  disable:['staffId','version','handoff'],
  enable:['staffId','version'],
  logout:['staffId','version']
};
const receipts = ['reason','requestKey','reviewVersion','confirmed'];
const idPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const check = (value,choices,label) => {
  if (!choices.includes(value)) fail(400,label+'无效');
  return value;
};
function id(value,label) {
  if (typeof value !== 'string' || !idPattern.test(value.trim())) fail(400,label+'无效');
  return value.trim().toLowerCase();
}
function allowed(input,keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k=>!keys.includes(k)))
    fail(400,'员工参数无效');
}
function key(input) {
  const v = text(input,'核对编号',100);
  if (!/^[a-zA-Z0-9_-]{10,100}$/.test(v)) fail(400,'核对编号无效');
  return v;
}
function change(input,user,action) {
  const operation = check(input.operation,Object.keys(operations),'员工操作');
  if (operation === 'role' && user.role !== 'boss') fail(403,'仅老板可调整角色权限');
  if (action === 'reconcile') {
    allowed(input,['operation','requestKey']);
    return { operation,requestKey:key(input.requestKey) };
  }
  const fields = operations[operation];
  allowed(input,['operation',...fields,...(action === 'apply' ? receipts : [])]);
  const data = { operation };
  if (fields.includes('staffId')) data.staffId = id(input.staffId,'员工编号');
  if (fields.includes('version')) data.version = integer(input.version,'版本',1,2147483647);
  if (fields.includes('roleKey')) data.roleKey = check(input.roleKey,rules.roles,'角色');
  if (fields.includes('name')) data.name = text(input.name,'员工姓名',50);
  if (input.phone !== undefined) {
    const value = text(input.phone,'手机号',11,operation === 'edit');
    if (value && !isPhone(value)) fail(400,'请填写 11 位手机号');
    data.phone = value;
  }
  if (operation === 'bind' || input.userId !== undefined) data.userId = id(input.userId,'微信绑定编号');
  if (input.handoff !== undefined) {
    data.handoff = ['keep','unassign'].includes(input.handoff) ? input.handoff : id(input.handoff,'接手员工');
  }
  if (operation === 'role') {
    const { d } = prepare('roles.update',{
      permissions:input.permissions, visibleFields:input.visibleFields, version:data.version, reason:'核对岗位'
    },{ key:data.roleKey });
    data.permissions = d.permissions;
    data.visibleFields = d.visibleFields;
  }
  if (action === 'apply') {
    if (input.confirmed !== true || !/^[0-9a-f]{32}$/.test(input.reviewVersion)) fail(400,'请先核对变更并确认');
    data.reason = text(input.reason,'操作说明',500);
    data.requestKey = key(input.requestKey);
    data.confirmed = true;
    data.reviewVersion = input.reviewVersion;
    data.signature = hash(JSON.stringify([user.id,data]));
  }
  return data;
}
async function directory(action,ctx,user) {
  const input = ctx.data;
  const args = { p_user:user,p_rules:rules };
  if (['apply','preview','reconcile'].includes(action)) {
    args.p_data = change(input,user,action);
    if (action === 'preview') return rpc('api_staff_impact',args);
    return rpc('api_staff_change',{ ...args,p_action:action,p_request_id:ctx.requestId });
  }
  let data = {}, staffId = null;
  if (action === 'directory') {
    allowed(input,['keyword','roleKey','bucket','page','pageSize']);
    data = {
      page:integer(input.page ?? 1,'页码',1,1000000), pageSize:integer(input.pageSize ?? 20,'每页数量',1,50),
      keyword:text(input.keyword,'搜索',64,true).normalize('NFKC').replace(/\s+/g,' '),
      roleKey:input.roleKey ? check(input.roleKey,rules.roles,'角色') : '',
      bucket:check(input.bucket || 'active',['active','bound','unbound','all','disabled'],'状态')
    };
  } else if (action !== 'matrix') staffId = id(ctx.params.id,'员工编号');
  return rpc('api_staff_directory',{ ...args,p_action:action,p_data:data,p_id:staffId });
}
module.exports = { directory };
