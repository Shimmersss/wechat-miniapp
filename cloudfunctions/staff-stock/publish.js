const { fail, rpc, hash }=require('./shared/gateway');
const { normalizeShopHome, signBlocks }=require('./shared/shop-home');
const { normalizePins,normalizeShopSort }=require('./shared/shop-sort');
const { publicView }=require('./shared/public-unit');
const { resolveThumbnails }=require('./files');
const { canSee }=require('./view');
const { integer, text }=require('./shared/stock-input');

function only(body,keys) {
  if (!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).some(k=>!keys.includes(k)))
    fail(400,'商城发布参数无效');
}
function requestKey(body) {
  const key=text(body.requestKey,'核对编号',100);
  if (!/^[a-zA-Z0-9_-]{10,100}$/.test(key)) fail(400,'核对编号无效');
  return key;
}
function parse(section,op,body,params) {
  if (op==='get' || op==='revision') {
    only(body,[]);
    return [op,op==='get' ? {} : {version:integer(params.version,'版本',0,2147483647)}];
  }
  if (op==='history') {
    only(body,['page','pageSize']);
    return [op,{page:integer(body.page??1,'页码',1,1000000),pageSize:integer(body.pageSize??10,'每页数量',1,20)}];
  }
  if (op==='reconcile') {
    only(body,['requestKey','operation']);
    if (body.operation!==section) fail(400,'核对操作无效');
    return [op,{requestKey:requestKey(body)}];
  }
  if (op==='selection') {
    only(body,['unitIds']);
    return [op,{unitIds:normalizePins(body.unitIds)}];
  }
  if (op==='pins') {
    only(body,['unitIds','version']);
    if (body.version===undefined) fail(409,'请更新小程序后重新核对商城排序');
    return [op,{unitIds:normalizePins(body.unitIds),version:integer(body.version,'版本',0,2147483646)}];
  }
  const publish=op==='save' && body.requestKey!==undefined;
  const combined=section==='sort' && (publish || op==='preview');
  only(body,['version','config',...(combined?['unitIds']:[]),...(publish?['requestKey','confirmed','reviewVersion']:[])]);
  if (!Number.isSafeInteger(body.version) || body.version<0 || body.version>=2147483647) fail(400,'设置版本无效');
  const config=section==='sort'?normalizeShopSort(body.config):normalizeShopHome(body.config);
  const data={config,version:body.version};
  if (combined) data.unitIds=normalizePins(body.unitIds);
  if (op==='preview') return [op,data];
  if (!publish) return [section==='sort'?'save':'legacy',data];
  if (body.confirmed!==true || typeof body.reviewVersion!=='string' || !/^[a-f0-9]{32}$/.test(body.reviewVersion))
    fail(400,'发布前请先核对');
  return ['publish',{...data,requestKey:requestKey(body),confirmed:true,reviewVersion:body.reviewVersion}];
}

// 商城预览和线上读取相同的公开字段。只签首图，不把模板、历史图片、库存成本或其他渠道价格送到编辑器。
async function sortCards(result,user) {
  const pins=result.pins || [];
  const groups=(result.channels || []).filter(g=>g.channel==='customer' || g.channel==='peer' && canSee(user,'wholesalePrice'));
  const rows=groups.flatMap(g=>g.before.concat(g.after));
  await resolveThumbnails(pins.concat(rows),user);
  result.pins=pins.map(row=>{
    const {unitId,name,status,storage,color,imeiMasked,serialMasked,customer,peer,lotId}=row;
    return {unitId,name,status,storage,color,imeiMasked,serialMasked,customer,peer,lotId,cover:row.thumb_url || row.poster_url || ''};
  });
  if (result.channels) result.channels=groups.map(group=>{
    function card(row) {
      const {id,name,storage,color,grade,condition,cover,price,lotCount,priceType}=publicView(row,group.channel);
      return {id,name,storage,color,grade,condition,cover,price,lotCount,priceType,pinPosition:row.pin_position};
    }
    return {channel:group.channel,total:group.total,before:group.before.map(card),after:group.after.map(card)};
  });
  return result;
}

async function run(section,op,ctx,user) {
  if (user.role!=='boss') fail(403,'仅老板账号可以设置商城');
  const [mode,d]=parse(section,op,ctx.data,ctx.params);
  if (mode==='publish') d.signature=hash(JSON.stringify([section,user.id,d]));
  const history=mode==='history' || mode==='revision' && section==='home';
  const result=history
    ? await rpc('api_storefront_history',{p_section:section,p_user:user,p_data:d})
    : await rpc(section==='sort'?'api_shop_sort':'api_storefront_home',{p_action:mode,p_user:user,p_data:d,p_request_id:ctx.requestId});
  if (section==='sort' && Array.isArray(result.pins)) return sortCards(result,user);
  if (section==='home' && result.config) {
    result.config={blocks:await signBlocks(result.config.blocks || [],{keepMissing:true})};
  }
  return result;
}
module.exports={run};
