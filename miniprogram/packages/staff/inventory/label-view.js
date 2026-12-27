const {layoutLabel, renderLabelPreview}=require('./label-pdf');
const {mergeLabelTemplate}=require('./label-template-config');
const {UNIT_STATUS}=require('../../../constants/status');

const plain=label=>({
  name:label.name, storage:label.storage || '', color:label.color || '',
  imeiMasked:label.imeiMasked || '',serialMasked:label.serialMasked || '',
  identifierMode:label.identifierMode || '',status:UNIT_STATUS[label.status]?.label || ''
});
function options(page,plan) {
  return {dpi:page.data.dpi,privacy:page.data.privacy,today:plan.day};
}
function inspect(labels,config,name,opts={}) {
  let ctx;
  if (wx.createOffscreenCanvas) ctx=wx.createOffscreenCanvas({type:'2d',width:720,height:480}).getContext('2d');
  const rows=labels.map((label,i)=>{
    const info={};
    const row={...plain(label),index:i,source:'',warning:'',error:'',reduced:false};
    try {
      if (!ctx) throw Error('请更新微信后预览标签');
      layoutLabel(ctx,label,config,name,{...opts,measureOnly:true,info});
      row.source=info.source;
      row.reduced=!!info.reduced.length;
      if (info.warnings.length) row.warning='第 '+[...new Set(info.warnings.map(item=>item.index+1))].join('、')+' 行的文字已截短';
    } catch (error) { row.error=error.message || '无法生成标签，请检查样式'; }
    return row;
  });
  const blocked=rows.filter(row=>row.error);
  const warnings=rows.filter(row=>row.warning);
  const imeis=rows.filter(row=>row.source==='IMEI').length;
  const devices=rows.filter(row=>row.source==='设备编号').length;
  const positions=rows.map((item,i)=>`第 ${i+1} 张 · ${item.name}`);
  return {rows,positions,errors:blocked.length,warnings:warnings.length,imeis,devices,
    reduced:rows.filter(row=>row.reduced).length,issue:blocked[0]?.index ?? warnings[0]?.index ?? -1};
}

function picture(label,config,name,opts) {
  const info={};
  const src=renderLabelPreview(label,config,name,{...opts,info});
  const warning=info.warnings.length ? '第 '+[...new Set(info.warnings.map(w=>w.index+1))].join('、')+' 行的文字已截短' : '';
  return {src,info,warning};
}

function draw(plan,index,page,config) {
  const label=plan?.labels[index];
  if (!label) return null;
  try {
    return {...plain(label),...picture(label,config || mergeLabelTemplate(plan.config),page.data.brand.name,options(page,plan))};
  } catch(error) {
    return {...plain(label),error:error.message || '无法预览标签，请检查样式'};
  }
}
function priceSummary(config) {
  const fields=config.rows.flatMap(row=>row.cells?.flatMap(cell=>cell.fields) || []);
  return ['retail','wholesale'].filter(key=>fields.includes(key))
    .map(key=>key==='retail'?'零售价':'批发价').join('、') || '不印价格';
}
module.exports={plain,options,inspect,draw,priceSummary};
