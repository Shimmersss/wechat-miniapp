const { fail, rpc } = require('./shared/gateway');
const { integer } = require('./shared/stock-input');

const fields = ['mode','kind','value','page','pageSize'];
const kinds = ['all','unit','sale','purchase','shipment','loan','repair'];
const formats = {
  exact: /^(?=.*[a-z0-9])[a-z0-9-]{4,40}$/i,
  label: /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,
  ticket: /^so[a-f0-9]{32}$/i,
  tail: /^[a-z0-9]{6,10}$/i
};

// 只提交一个完整标识或单号尾号，不从自由文本截取可疑数字，也不在报错中回显。
module.exports = function lookup(data, user) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(k => !fields.includes(k)))
    fail(400,'查单参数无效');
  const { mode = 'exact', kind = 'all' } = data;
  if (typeof mode !== 'string' || !Object.hasOwn(formats,mode) || !kinds.includes(kind) ||
      typeof data.value !== 'string' || data.value.length > 128) fail(400,'查单格式无效');
  const value = data.value.normalize('NFKC').trim();
  if (!formats[mode].test(value)) fail(400,mode === 'tail' ? '请输入单号末尾 6 至 10 位' : '请提供一个完整编号');
  const page = integer(data.page ?? 1,'页码',1,1000000);
  const pageSize = integer(data.pageSize ?? 10,'每页数量',1,20);
  return rpc('api_staff_lookup',{ p_user:user,p_query:{ mode,kind,value,page,pageSize } });
};
