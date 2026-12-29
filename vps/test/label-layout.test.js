const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mergeLabelTemplate,prepareForSave,fromLegacy}=require('../../miniprogram/packages/staff/inventory/label-template-config');
const {merge,focus,preset,compare}=require('../../miniprogram/packages/staff/inventory/label-layout');
const {code128,layoutLabel,cellText,labelBarcode,makePdf}=require('../../miniprogram/packages/staff/inventory/label-pdf');
const {decodeDeviceLabel}=require('../../miniprogram/utils/device-label-code');

const config=mergeLabelTemplate({});
const label={name:'设备',wholesale:0,retail:15000.03,warrantyUntil:'2028-02-29',shopWarranty:180,battery:0,imei1:'9'.repeat(15)};
const today='2028-02-29';
const context=()=>({
  text:[],fillRect(){},
  measureText(text) {return {width:Array.from(text).length*Number(this.font.match(/(\d+)px/)[1])*.8};},
  fillText(text,x,y,max) {this.text.push({text,x,y,max});}
});

test('打印页两个分辨率在开启及关闭抗锯齿时保留相同打印列，整条 Code 128 与源编码一致',()=>{
  for (const dpi of [203,300]) {
    for (let i=0;i<48;i++) {
      const id=randomUUID(),row=i?{...label,imei1:'',unitId:id,qrcodeText:id}:label;
      const value=labelBarcode(row).value;
      assert.equal(decodeDeviceLabel(value),i?id:label.imei1);
      const {bars,modules}=code128(value);
      const info={};
      const barcode=layoutLabel(context(),row,config,'',{today,dpi,info});
      assert.equal(info.dots,barcode.dots);
      assert.ok(info.barcodeHeight>=5 && info.barcodeHeight<=9);
      assert.equal(info.source,i?'设备编号':'IMEI');
      assert.equal(info.boxes.every(box=>box.top>0 && box.height>0 && box.top+box.height<100),true);
      const left=Math.round(barcode.x*dpi/25.4);
      assert.ok(left>=barcode.dots*10);
      assert.ok(left+(modules+10)*barcode.dots<=Math.ceil(60*dpi/25.4));
      const file=Buffer.from(makePdf([{jpeg:Uint8Array.of(255,216),barcode}])).toString('latin1');
      assert.match(file,/PrintScaling \/None/);
      assert.match(file,/MediaBox \[0 0 170\.079 113\.386\]/);
      const matches=[...file.matchAll(/([\d.]+) [\d.]+ ([\d.]+) [\d.]+ re/g)];
      assert.equal(matches.length,bars.length);
      matches.forEach(([,x,w],n)=>{
        const start=Number(x)*dpi/72, stop=start+Number(w)*dpi/72;
        const [at,width]=bars[n];
        assert.equal(Math.floor(start),left+at*barcode.dots);
        assert.equal(Math.ceil(stop),left+(at+width)*barcode.dots);
        assert.equal(Math.round(start),Math.floor(start));
        assert.equal(Math.round(stop),Math.ceil(stop));
      });
    }
  }
  assert.throws(()=>layoutLabel(context(),label,config,'',{dpi:0}),/203/);
  assert.throws(()=>labelBarcode({qrcodeText:randomUUID(),unitId:randomUUID()}),/编号/);
});

test('价格、号码、官保和剩余天数完整显示，普通长文本缩小或提示截短，遮挡不改变版面',()=>{
  const text=(key,date=today)=>cellText(label,{fields:[key]},config,'',date);
  assert.equal(text('battery'),'电池:0%');
  assert.equal(text('wholesale'),'批发价: ¥0');
  assert.equal(text('retail'),'零售价: ¥15000.03');
  assert.equal(text('warranty'),'官保:2028-02-29');
  assert.equal(text('warranty','2028-03-01'),'店保:180天');
  assert.equal(text('officialWarrantyDays'),'官保:0天');
  assert.equal(text('officialWarrantyDays','2028-01-31'),'官保:29天');
  const long={...label,name:'长型号'.repeat(30)};
  const info={},masked={},exposed=context(),hidden=context();
  layoutLabel(exposed,long,config,'',{today,info});
  layoutLabel(hidden,long,config,'',{today,info:masked,privacy:true});
  assert.deepEqual(info,masked);
  assert.ok(info.reduced.includes(0));
  assert.deepEqual(info.warnings,[{index:0,align:'left'}]);
  assert.match(exposed.text.map(r=>r.text).join(''),/…/);
  assert.doesNotMatch(hidden.text.map(row=>row.text).join(""),/¥|999999/);
  assert.throws(()=>layoutLabel(context(),{...label,wholesale:undefined},config,''),/无权/);
  const impossible=fromLegacy({});
  impossible.rows[4].cells[0].fields.push('text');
  impossible.rows[4].cells[0].text='长'.repeat(16);
  assert.throws(()=>layoutLabel(context(),{...label,wholesale:999999.99},impossible,''),/第 5 行/);
  const full=fromLegacy({});
  full.rows=Array(9).fill(full.rows[4]).concat(full.rows[3]);
  assert.throws(()=>layoutLabel(context(),label,full,''),/太多/);
  assert.throws(()=>layoutLabel(context(),{...label,unitId:'id',qrcodeText:'id',imei1:'',imeiMasked:'*'.repeat(100)},config,''),/号码/);
});

test('标签样式编辑与并发合并，顺序有变化时不得将不同设备字段的设置套错位置',()=>{
  const base=fromLegacy({}), left=structuredClone(base), right=structuredClone(base);
  left.fontSize='small';
  left.rows[0].cells[0].size='xl';
  right.prefixes.warranty='';
  right.rows[0].cells[1].size='xs';
  const {draft,unresolved}=merge(base,left,right);
  assert.equal(unresolved,0);
  assert.equal(draft.fontSize,'small');
  assert.equal(draft.prefixes.warranty,'');
  assert.equal(draft.rows[0].cells[0].size,'xl');
  assert.equal(draft.rows[0].cells[1].size,'xs');
  assert.equal(focus(draft,-1,'right').cell.size,'xs');
  assert.equal(compare(base,draft).length,3);
  right.rows.reverse();
  assert.equal(merge(base,left,right).unresolved,1);
  assert.deepEqual(merge(base,left,right,{rows:'remote'}).draft.rows,right.rows);
  for (const name of ['retail','trade','stock','simple']) {
    const p=preset(name);
    assert.deepEqual(prepareForSave(p).config,p);
    layoutLabel(context(),label,p,'',{today});
  }
  assert.match(prepareForSave({...base,rows:[{type:'divider'}]}).error,/至少/);
});
