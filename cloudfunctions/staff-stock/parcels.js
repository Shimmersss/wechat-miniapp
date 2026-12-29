const {rpc,fail} = require('./shared/gateway');
const {text} = require('./input');
const {CARRIERS} = require('./shared/status');

function fields(value, allowed) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).some(key=>!allowed.includes(key)))
    fail(400,'签收资料格式无效');
}

function parcel(value, index, save) {
  fields(value, save ? ['carrier','trackingNo','note','receiptFileId'] : ['carrier','trackingNo']);
  const trackingNo=text(value.trackingNo,'运单号',40).normalize('NFKC').toUpperCase();
  if (!/^[A-Z0-9]{8,40}$/.test(trackingNo)) fail(400,'第 '+(index+1)+' 件的运单号格式不正确');
  const item={trackingNo};
  if (value.carrier!==undefined) {
    if (!CARRIERS.some(x=>x.value===value.carrier)) fail(400,'承运商不在可选范围内');
    item.carrier=value.carrier;
  }
  if (value.note!==undefined) item.note=text(value.note,'签收备注',500,true);
  if (value.receiptFileId!==undefined) {
    const id=text(value.receiptFileId,'凭证',36);
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) fail(400,'签收凭证无效');
    item.receiptFileId=id.toLowerCase();
  }
  return item;
}

module.exports = function parcels(mode,ctx,user) {
  const data=ctx.data, save=mode==='receive', body={};
  const check=mode==='reconcile';
  fields(data,check?['requestKey','kind']:save?['requestKey','items','reason','reviewVersion']:['items']);
  if (mode!=='preview') {
    body.requestKey=text(data.requestKey,'提交编号',80);
    if (!/^[a-zA-Z0-9_-]{10,80}$/.test(body.requestKey)) fail(400,'签收编号无效');
  }
  if (!check) {
    if (!Array.isArray(data.items) || !data.items.length || data.items.length>50) fail(400,'每次可核对 1～50 件包裹');
    body.items=data.items.map((row,i)=>parcel(row,i,save));
  }
  if (save) {
    body.reason=text(data.reason,'签收说明',200);
    body.reviewVersion=text(data.reviewVersion,'核对版本',64);
    if (!/^[0-9a-f]{64}$/.test(body.reviewVersion)) fail(400,'请先核对运单');
    const photos=body.items.map(item=>item.receiptFileId).filter(Boolean);
    if (new Set(photos).size!==photos.length) fail(400,'请为每件包裹使用不同的签收凭证');
  }
  return rpc('api_shipment_batch',{p_action:mode,p_data:body,p_user:user,p_request_id:ctx.requestId});
};
