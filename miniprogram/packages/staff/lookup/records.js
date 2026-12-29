const { unitCode, serialValue } = require('../../../utils/scan');
const { readTicket } = require('../sales/ticket-code');
const { storeTime } = require('../../../utils/format');
const { UNIT_STATUS, PURCHASE_STATUS, LOAN_STATUS, REPAIR_STATUS, SALES_STATUS, CARRIERS } = require('../../../constants/status');

const states = {
  unit:UNIT_STATUS, sale:SALES_STATUS, purchase:PURCHASE_STATUS, loan:LOAN_STATUS, repair:REPAIR_STATUS,
  shipment:{ signed:{label:'已签收',tone:'green'}, in_transit:{label:'在途',tone:'blue'} }
};
const valid = id => typeof id === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

// 只认完整条码。数字超长、含网址或多行时一律不截取。显式小票与设备标签互不回退。
function parse(input, tail = false) {
  const raw = typeof input === 'string' ? input.trim() : '';
  const code = raw.normalize ? raw.normalize('NFKC') : raw;
  if (tail) {
    if (!/^[a-z0-9]{6,10}$/i.test(code)) throw Error('请输入单号末尾 6 至 10 位字母或数字');
    return { mode:'tail',value:code };
  }
  if (!code || code.length > 128 || /[\n\r]/.test(code)) throw Error('请一次输入一个完整编号');
  if (/^9[78]\d{40}$/.test(code)) {
    const id = readTicket(code);
    if (id) return { mode:'ticket',value:'SO'+id.replace(/-/g,'') };
    const value = unitCode(code);
    if (valid(value)) return { mode:'label',value };
    throw Error('条码无效，请重新扫描');
  }
  const value = serialValue(unitCode(code));
  if (!/^(?=.*[A-Z0-9])[A-Z0-9-]{4,40}$/.test(value)) throw Error('只支持单个编号，请核对格式后重试');
  return { mode:'exact',value };
}

function card(row,sections) {
  const section = sections.find(s=>s.kind===row.kind);
  if (!section || !valid(row.id) || row.kind==='shipment' && !valid(row.purchaseId))
    throw Error('记录内容已变化，请重新查询');
  const state = states[row.kind][row.status];
  const title = row.name || section.text;
  const item = {
    key:row.kind+'-'+row.id, kind:row.kind, id:row.id, title, icon:section.icon, text:section.text,
    number:(row.kind==='unit' ? row.id.slice(-10) : row.number || '').toUpperCase(),
    status:state?.label || '', tone:state?.tone || 'gray', at:storeTime(row.at,'YYYY-MM-DD HH:mm'),
    timeLabel:'开单', caption:'', detail:'查看原单'
  };
  if (row.kind==='unit') {
    item.timeLabel='登记';
    item.detail='查看档案';
    item.caption=[row.storage,row.color].filter(Boolean).join(' · ');
    item.imeiMasked=row.imeiMasked || '';
    item.serialMasked=row.serialMasked || '';
    if (row.archived) item.status='已归档';
  } else if (row.kind==='shipment') {
    item.purchaseId=row.purchaseId;
    item.timeLabel='绑定';
    item.title=CARRIERS.find(c=>c.value===row.carrier)?.label || '其他快递';
    item.detail='查看运单';
    item.caption='采购单尾号 '+item.number;
    item.number='';
  } else if (row.kind==='repair') {
    item.caption=row.source==='external'?'客户送修':'本店库存';
  } else if (row.kind==='loan') {
    item.title=(row.source==='loan_out'?'出借':'借入')+' · '+row.quantity+' 台';
    item.caption=row.due?'约定归还 '+row.due:'';
  } else {
    if (row.quantity>1) item.title+=' 等 '+row.quantity+' 台';
    if (row.kind==='sale' && row.status==='refunded') item.status='已退货';
  }
  return item;
}
function target(item,sections) {
  const section = sections.find(s=>s.kind===item.kind);
  if (!section || !valid(item.id)) return null;
  if (item.kind==='shipment') return valid(item.purchaseId)
    ? { route:section.route,query:{ id:item.purchaseId,tab:'shipments',shipmentId:item.id } } : null;
  return { route:section.route,query:{id:item.id} };
}

module.exports = { parse, card, target };
