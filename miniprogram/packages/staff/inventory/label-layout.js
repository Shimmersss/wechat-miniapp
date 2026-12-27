const {
  FIELDS,PREFIX_KEYS,FONT_OPTIONS,SIZE_OPTIONS,ALIGN_OPTIONS,ROW_TYPES,fromLegacy,validLayout
}=require('./label-template-config');
const {equal,resolver}=require('../config-merge');
const labels=(items,key='value')=>Object.fromEntries(items.map(item=>[item[key],item.label]));
const fieldNames=labels(FIELDS,'key');
const sizeNames=labels(SIZE_OPTIONS);
const fonts=labels(FONT_OPTIONS);
const names=labels(ROW_TYPES);
const positions=ALIGN_OPTIONS.map(item=>item.value);
const alignNames={left:'左',center:'中',right:'右'};
const prefixFields=PREFIX_KEYS.map(key=>({key,label:key==='warranty'?'店保期限':fieldNames[key]}));
const clone=data=>JSON.parse(JSON.stringify(data));

const presets=[
  {key:'retail',label:'零售',description:'零售价与保修',options:{price:'retail',priceLabel:'零售价'}},
  {key:'trade',label:'批发',description:'批发价与保修',options:{}},
  {key:'stock',label:'仓储',description:'机况与大条码',options:{showGrade:true,price:'none',showBattery:false,showSystem:false,showVersion:false}},
  {key:'simple',label:'展示',description:'不印价格和条码',options:{showBrand:true,showGrade:true,showBarcode:false,price:'none',showVersion:false,showSystem:false}}
];
function preset(key) {
  const choice=presets.find(row=>row.key===key);
  return choice?fromLegacy(choice.options):null;
}
const cellLabel=cell=>cell.fields.map(k=>k==='text' && cell.text?'“'+cell.text+'”':fieldNames[k]).join(' + ') || '未选内容';
const rowLabel=row=>{
  if (row.type==='divider') return '分隔线';
  if (row.type==='barcode') return row.showText?'条形码和号码':'只印条形码';
  return row.cells.map(cell=>alignNames[cell.align]+' · '+cellLabel(cell)+' ('+sizeNames[cell.size]+')').join(' / ');
};
function lineViews(config) {
  return config.rows.map((row,index)=>({
    index,type:row.type,title:names[row.type],
    summary:row.type==='text'?row.cells.map(cellLabel).join(' / '):rowLabel(row)
  }));
}
const describe=rows=>rows.map((row,i)=>(i+1)+'. '+rowLabel(row)).join('　') || '空白';
const shape=rows=>rows.map(row=>row.type==='text' ? row.cells.map(cell=>[cell.align,cell.fields]) : row.type);

// 旧版没有永久行编号。只在行、列和字段顺序都一致时逐格合并，其余情况要求确认整份排版。
function merge(base,local,remote,choices={}) {
  if (![base,local,remote].every(validLayout)) throw Error('草稿中的排版无法识别，请重新载入');
  const conflicts=[];
  const pick=resolver(conflicts,choices);
  const draft=clone(remote);
  draft.fontSize=pick('font','整体字号',base.fontSize,local.fontSize,remote.fontSize,v=>fonts[v]);
  prefixFields.forEach(({key,label})=>{
    draft.prefixes[key]=pick('prefix_'+key,label+'前缀',base.prefixes[key],local.prefixes[key],remote.prefixes[key],v=>v || '无前缀');
  });
  const order=shape(base.rows);
  if (equal(order,shape(local.rows)) && equal(order,shape(remote.rows))) {
    draft.rows=base.rows.map((row,i)=>{
      const left=local.rows[i], right=remote.rows[i], title='第 '+(i+1)+' 行';
      if (row.type!=='text') return pick('row_'+i,title,row,left,right,rowLabel);
      return {type:'text',cells:row.cells.map((cell,j)=>{
        const target=title+' · '+alignNames[cell.align]+'格';
        const value=(k,field,format)=>pick('cell_'+i+'_'+j+'_'+k,target+field,cell[k],left.cells[j][k],right.cells[j][k],format);
        return {...cell,size:value('size','字号',v=>sizeNames[v]),text:value('text','自定义文字',v=>v || '无文字')};
      })};
    });
  } else draft.rows=pick('rows','行顺序与内容',base.rows,local.rows,remote.rows,describe);
  return {draft,conflicts,unresolved:conflicts.filter(item=>!item.choice).length};
}
function compare(was,next) {
  const changes=[];
  if (was.fontSize!==next.fontSize) changes.push({label:'整体字号',from:fonts[was.fontSize],to:fonts[next.fontSize]});
  prefixFields.forEach(({key,label})=>{
    if (was.prefixes[key]!==next.prefixes[key]) changes.push({label:label+'前缀',from:was.prefixes[key] || '无',to:next.prefixes[key] || '无'});
  });
  for (let i=0;i<Math.max(was.rows.length,next.rows.length);i++) {
    const before=was.rows[i],after=next.rows[i];
    if (equal(before,after)) continue;
    changes.push({label:'第 '+(i+1)+' 行',from:before?rowLabel(before):'无',to:after?rowLabel(after):'已移除'});
  }
  return changes;
}

function focus(state,index,align) {
  const active=Math.min(state.rows.length-1,Math.max(0,index));
  const row=state.rows[active] || null;
  const cell=row?.cells?.find(item=>item.align===align) || row?.cells?.[0] || null;
  const columns=ALIGN_OPTIONS.map(option=>{
    const item=row?.cells?.find(c=>c.align===option.value);
    return {...option,summary:item?cellLabel(item):'添加内容',chosen:!!item && item.align===cell?.align};
  });
  const fields=FIELDS.map(field=>({...field,order:cell?cell.fields.indexOf(field.key)+1:0}));
  return {active,row,cell,columns,fields,custom:!!cell?.fields.includes('text')};
}

module.exports={merge,focus,compare,clone,preset,presets,prefixFields,positions,lineViews};
