const {imagePdf}=require('../print-pdf');
const {code128,placeBarcode,paintBarcode,barcodeOverlay,dotSize}=require('../thermal-barcode');
const {encodeTicket}=require('./ticket-code');
const {money}=require('../../../utils/format');

// 以毫米为单位排版。位图为每毫米 12 像素，条码按打印机点阵另绘为矢量。
const PX=12,MAX_HEIGHT=220,FOOT=10;
const font=(size,bold)=>(bold?'bold ':'')+Math.round(size*PX)+
  'px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Heiti SC", sans-serif';
const amount=value=>'¥'+money(value,2);
const clean=value=>String(value??'').replace(/\s+/g,' ').trim();

function layoutTicket(ctx,ticket,width,brandName,dpi=203) {
  if (![58,80].includes(width) || !ticket?.items?.length || !ticket.no) throw Error('小票内容或纸宽无效');
  dotSize(dpi);
  const left=width===58?5:4;
  const right=width-left;
  const printable=right-left;
  const mid=width/2;
  const max=MAX_HEIGHT-FOOT;
  const pages=[];
  const encoded=ticket.barcode && encodeTicket(ticket.no);
  const measures=new Map();
  function measure(value,size,bold=false) {
    const face=font(size,bold);
    const key=face+'|'+value;
    if (measures.has(key)) return measures.get(key);
    ctx.font=face;
    const length=ctx.measureText(value).width/PX;
    measures.set(key,length);
    return length;
  }
  // 字体实际以整数像素交给 Canvas。每次缩小后重新测量，避免舍入导致右侧金额压住标题。
  function fit(value,size,limit,bold) {
    let px=Math.round(size*PX);
    while (px>1 && measure(value,px/PX,bold)>limit) px--;
    return px/PX;
  }
  function wrap(text,size,bold=false) {
    const lines=[];
    let line='';
    const tokens=clean(text).match(/[A-Za-z0-9.]+(?:新|%|元)?|./gu)||[];
    const append=token=>{
      if (line && measure(line+token,size,bold)>printable-.45) {
        if (line.trim()) lines.push(line.trim());
        line='';
      }
      if (token!==' ' || line) line+=token;
    };
    for (const token of tokens) {
      if (measure(token,size,bold)>printable-.45) Array.from(token).forEach(append);
      else append(token);
    }
    if (line.trim()) lines.push(line.trim());
    return lines;
  }
  const op=(text,size,bold=false,x=left,align='left')=>({text,size,bold,x,align});
  const row=(size,ops)=>({height:size+1.35,ops});
  const textRows=(value,size,bold=false,center=false)=>wrap(value,size,bold).map(line=>
    row(size,[op(line,size,bold,center?mid:left,center?'center':'left')]));
  const rule=()=>({height:3.9,ops:[{rule:true,x:left,length:printable}]});
  function pair(label,value,size=3.05,bold=false) {
    const title=op(label,3,bold);
    const px=fit(value,size,printable-.45,bold);
    const total=op(value,px,bold,right,'right');
    if (measure(label,3,bold)+measure(value,px,bold)+2>printable) return [row(3,[title]),row(px,[total])];
    return [row(Math.max(3,px),[title,total])];
  }
  const height=rows=>rows.reduce((sum,r)=>sum+r.height,0);
  const titleRows=textRows(Array.from(clean(brandName)).slice(0,50).join(''),4.2,true,true);
  const numberSize=fit(ticket.no,2.65,printable-.4,false);
  const numberRows=textRows(ticket.no,Math.max(2.1,numberSize),false,true);
  const metadata=textRows(ticket.soldAt+'  '+ticket.payMethod,2.75,false,true);
  let page,y;
  function append(rows) {
    for (const r of rows) {
      for (const piece of r.ops) page.ops.push({...piece,y:y+(piece.rule?1.55:piece.size)});
      y+=r.height;
    }
  }
  function start() {
    page={ops:[],width,first:0,last:0};
    pages.push(page);
    y=4;
    append(titleRows);
    append(textRows(pages.length===1?'销售小票':'销售小票（续）',3.05,true,true));
    y+=1.5;
    if (encoded) {
      page.barcode=placeBarcode(code128(encoded),y,9,dpi,width,left);
      y+=10.1;
    }
    append(numberRows);
    append(metadata);
    append([rule()]);
  }
  function finish() {
    page.height=Math.ceil(y+FOOT);
    if (page.height>MAX_HEIGHT) throw Error('小票内容超出画布，请重新核对排版');
    page.footer=y+5;
  }
  function next() {finish();start();}
  const totals=[
    ...pair('成交 '+ticket.items.length+' 台',amount(ticket.amount)),
    ...pair('累计退款',amount(ticket.refundAmount)),
    ...pair('净实收',amount(ticket.netAmount),4.45,true),rule()
  ];
  start();
  const capacity=max-y;
  ticket.items.forEach((item,index)=>{
    const n=index+1;
    const heading=n+'. '+clean(item.name);
    const spec=clean(item.spec);
    // 长单在空间充裕时将短规格并排，保留完整台次且不减小字号。
    const beside=ticket.items.length>5 && spec && measure(heading,3.25,true)+measure(spec,2.75)+3<printable;
    const description=beside?[row(3.25,[op(heading,3.25,true),op(spec,2.75,false,right,'right')])]
      :[...textRows(heading,3.25,true),...textRows(spec,2.75)];
    // 同一台先退差价再退货时，两类退款不能合并成一条退货记录。
    const adjustment=item.adjustment??(item.returned?0:item.refunded);
    const returned=item.returnAmount??item.refunded;
    const prices=[
      ...pair('成交价',amount(item.price),3.25,true),
      ...(adjustment>0?pair('退差价',amount(adjustment)):[]),
      ...(item.returned?pair('退货退款',amount(returned)):[]),rule()
    ];
    const needed=height(description)+height(prices)+(n===ticket.items.length?height(totals):0);
    if (page.first && y+Math.min(needed,capacity)>max) next();
    function mark() {
      if (!page.first) page.first=n;
      page.last=n;
    }
    function continuation() {
      next();
      mark();
      append(textRows('第 '+n+' 台（续）',2.75,true));
    }
    mark();
    for (const r of description) {
      if (y+r.height>max) continuation();
      append([r]);
    }
    if (y+height(prices)>max) continuation();
    append(prices);
  });
  if (y+height(totals)>max) next();
  append(totals);
  finish();
  pages.forEach((sheet,i)=>{
    sheet.ops.push({...op('顾客联    '+(i+1)+' / '+pages.length,2.6,false,mid,'center'),y:sheet.footer});
  });
  return pages;
}

function drawPage(canvas,page,preview=false) {
  canvas.width=page.width*PX;
  canvas.height=page.height*PX;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#fff';
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.fillStyle='#000';
  ctx.textBaseline='alphabetic';
  if (preview && page.barcode) paintBarcode(ctx,page.barcode,PX);
  for (const op of page.ops) {
    if (op.rule) ctx.fillRect(op.x*PX,Math.round(op.y*PX),op.length*PX,3);
    else {
      ctx.font=font(op.size,op.bold);
      ctx.textAlign=op.align;
      ctx.fillText(op.text,op.x*PX,op.y*PX);
    }
  }
}
function paper(width) {
  if (!wx.createOffscreenCanvas) throw Error('请更新微信后预览和导出小票');
  return wx.createOffscreenCanvas({type:'2d',width:width*PX,height:1});
}
function preview(ticket,width,brandName,dpi) {
  const canvas=paper(width);
  return layoutTicket(canvas.getContext('2d'),ticket,width,brandName,dpi);
}
function previewPage(page) {
  const canvas=paper(page.width);
  drawPage(canvas,page,true);
  let src=canvas.toDataURL('image/png');
  if (src?.length>750000) src=canvas.toDataURL('image/jpeg',.86);
  if (!/^data:image\/(png|jpeg);base64,.+/.test(src||'') || src.length>850000)
    throw Error('无法生成当前页预览，请切换纸宽重试');
  const label=!page.first?'汇总':page.first===page.last?'第 '+page.first+' 台':'第 '+page.first+' 至 '+page.last+' 台';
  return {src,label,height:page.height,width:page.width,ratio:(100*page.height/page.width).toFixed(3)};
}
function jpegPage(canvas,page,decode) {
  drawPage(canvas,page);
  const encoded=canvas.toDataURL('image/jpeg',.96).match(/^data:image\/jpeg;base64,(.+)$/)?.[1];
  if (!encoded) throw Error('小票图像导出失败');
  return {width:page.width,height:page.height,pixels:{width:canvas.width,height:canvas.height},
    jpeg:new Uint8Array(decode(encoded)),overlay:barcodeOverlay(page.barcode,page.height)};
}

function renderTicket(canvas,ticket,width,brandName,decode,dpi=203) {
  const pages=layoutTicket(canvas.getContext('2d'),ticket,width,brandName,dpi);
  return imagePdf(pages.map(page=>jpegPage(canvas,page,decode)));
}

function removeFile(path) {
  if (!path) return;
  try {wx.getFileSystemManager().unlink({filePath:path,fail:()=>{}});} catch (_) {}
}

let serial=0;
async function writeTicket(pages,{shouldStop,onProgress}={}) {
  const canvas=paper(pages[0].width);
  const images=[];
  for (let i=0;i<pages.length;i++) {
    if (i) await new Promise(resolve=>setTimeout(resolve,0));
    if (shouldStop?.()) throw Error('小票生成已暂停');
    images.push(jpegPage(canvas,pages[i],value=>wx.base64ToArrayBuffer(value)));
    onProgress?.(i+1,pages.length);
  }
  if (shouldStop?.()) throw Error('小票生成已暂停');
  const filePath=wx.env.USER_DATA_PATH+'/销售小票-'+Date.now()+'-'+(++serial)+'-'+pages[0].width+'mm.pdf';
  try {
    const data=imagePdf(images).buffer;
    await new Promise((resolve,reject)=>wx.getFileSystemManager().writeFile({filePath,data,success:resolve,fail:reject}));
    return filePath;
  } catch (error) {
    removeFile(filePath);
    throw Error(error.message||'无法保存小票，请检查本机空间');
  }
}
module.exports={layoutTicket,drawPage,renderTicket,preview,previewPage,writeTicket,removeFile};
