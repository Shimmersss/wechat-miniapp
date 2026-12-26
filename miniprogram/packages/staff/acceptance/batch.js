const { spec } = require('../purchase/common');
const { amount,channels } = require('../inbound/pricing');
const { blankCodes,identity } = require('../inbound/identity');
const { fileRefs } = require('../inbound/draft');
const { initialValues,validateValues } = require('../../../utils/template');
const { isImei,normalizeSerial,noSerialReasonError,serialError } = require('../../../utils/validate');

let sequence=0;
const nextKey=()=>'check_'+(++sequence);
const copy=value=>JSON.parse(JSON.stringify(value));
const noShare={showInShop:false,sharePeer:false,shareAgent:false};
const receiptFields=[{key:'receipt',label:'收货凭证',type:'image',required:true,visibility:['internal']}];

function emptyRow(line,template,codes={}) {
  const fields=visibleFields(template);
  return {
    ...blankCodes(),imei1:codes.imei1||'',imei2:codes.imei2||'',serialNo:codes.serialNo||'',
    noSerial:!!(codes.noSerialReason || (!codes.serialNo && codes.imei1 && template.identifierMode==='serial_imei')),
    noSerialReason:codes.noSerialReason||'',identifierMode:template.identifierMode||'imei',
    key:nextKey(),modelId:line.modelId,modelName:line.modelName,lineId:line.id,templateVersion:template.version,
    attributes:{...initialValues(fields),...line.attributes,receipt:[]},result:'',condition:'used',retail:'',wholesale:'',
    agentBase:'',remark:'',observedModel:'',internalNote:'',peerDesc:'',customerDesc:'',publicImages:[],checksConfirmed:false
  };
}
function visibleFields(form) { return form.fields.filter(f=>!['supplier','receipt'].includes(f.key)); }
function identityProblem(row) {
  const codes=identity(row,row);
  if (row.identifierMode==='imei') {
    if (!isImei(codes.imei1) || codes.imei2 && !isImei(codes.imei2)) return '请输入正确的 IMEI1 和 IMEI2';
    if (codes.imei2===codes.imei1) return '主副卡的 IMEI 不能相同';
  } else {
    if (row.imei1 && (row.identifierMode!=='serial_imei'||!isImei(codes.imei1))) return '请核实设备分类与 IMEI';
    if (row.noSerial) {
      if (!codes.imei1) return noSerialReasonError(row.noSerialReason);
    } else if (serialError(row.serialNo)) return row.serialNo?serialError(row.serialNo):'请登记序列号，或选择没有序列号';
  }
  return '';
}
function validate(row,line,fields,isReview) {
  const error=isReview?'':identityProblem(row);
  if (error) return error;
  if (!['pass','fail'].includes(row.result)) return '请选择验收结果';
  if (!row.attributes.receipt?.length) return '请添加收货凭证';
  if (row.result==='fail') return row.remark.trim()?'':'请记录实机的具体异常';
  for (const [key,value] of Object.entries(line.attributes)) {
    if (row.attributes[key]!==value) return '实机'+(fields.find(f=>f.key===key)?.label||'规格')+'与采购单不符，请登记异常';
  }
  const message=validateValues(fields,row.attributes);
  if (message) return message;
  for (const field of channels) if (!amount(row[field.key])) return '请填写有效的'+field.label+'，最多两位小数';
  return row.checksConfirmed?'':'请确认已逐项核对实机';
}
function identifier(row) {
  return {lineId:row.lineId,templateVersion:row.templateVersion,...identity(row,row)};
}
function sanitize(row) {
  const attributes=Object.fromEntries(Object.entries(row.attributes).map(([key,value])=>[key,Array.isArray(value)?fileRefs(value):value]));
  return {...row,attributes,publicImages:fileRefs(row.publicImages)};
}
function payload(item,reinspect=false) {
  const row=sanitize(item);
  const {lineId,modelId,templateVersion,result,condition,retail,wholesale,agentBase,publicImages,attributes}=row;
  const common={lineId,modelId,templateVersion,result,receiptImages:attributes.receipt,...(reinspect?{}:identity(row,row))};
  if (result==='fail') return {...common,remark:row.remark.trim(),observedModel:row.observedModel.trim()};
  return {...common,condition,attributes,retail,wholesale,agentBase,publicImages,inspectionConfirmed:row.checksConfirmed,
    internalNote:row.internalNote.trim(),peerDesc:row.peerDesc.trim(),customerDesc:row.customerDesc.trim(),flags:{...noShare}};
}
function rowCard(row,index,check) {
  let message=check && !check.valid && !(check.canReject && row.result==='fail') ? check.message : '';
  const done=!!row.result && !message;
  const sn=normalizeSerial(row.serialNo), imei=String(row.imei1||'').trim();
  return {
    key:row.key,index,lineId:row.lineId,modelName:row.modelName,result:row.result,done,message,
    tail:sn?'SN 尾号 '+sn.slice(sn.length>5?-3:-2):imei?'IMEI 尾号 '+imei.slice(-4):'无串码',
    label:message?'待修正':row.result==='pass'?'通过':row.result==='fail'?'异常':'待检查',
    tone:message?'red':row.result==='pass'?'green':row.result==='fail'?'orange':'gray'
  };
}
function summarize(form,rows,current,checks=[]) {
  const cards=rows.map((row,i)=>rowCard(row,i,checks[i]));
  const lines=form.lines.map((line,i)=>{
    const staged=rows.filter(r=>r.lineId===line.id).length;
    const left=line.remaining-staged;
    return {id:line.id,modelName:line.modelName,number:i+1,staged,left,quantity:line.quantity,remaining:line.remaining,spec:spec(line.attributes)};
  });
  const selected=lines.find(l=>l.id===current) || lines.find(l=>l.left>0) || lines[0];
  const passed=cards.filter(c=>c.done&&c.result==='pass').length;
  const failed=cards.filter(c=>c.done&&c.result==='fail').length;
  return {cards,lines,active:selected?.id||'',selected,passed,failed,total:cards.length,
    todo:cards.length-passed-failed,partial:form.remaining>cards.length,
    remaining:form.remaining-cards.length,canAdd:selected?.left>0 && rows.length<100};
}
module.exports={ nextKey,copy,channels,emptyRow,visibleFields,receiptFields,identifier,identityProblem,validate,sanitize,payload,summarize };
