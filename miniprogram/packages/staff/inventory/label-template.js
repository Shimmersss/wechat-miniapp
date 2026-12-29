const {createPage}=require('../../../utils/page');
const {inventory}=require('../../../api/index');
const {PERM}=require('../../../constants/roles');
const {can}=require('../../../utils/permission');
const {ROUTES}=require('../../../utils/router');
const events=require('../../../utils/events');
const {initial,publishing,top}=require('../showcase/publish');
const {
  SIZE_OPTIONS,ALIGN_OPTIONS,FONT_OPTIONS,ROW_TYPES,LIMITS,FIELD_KEYS,PREFIX_KEYS,mergeLabelTemplate,prepareForSave,validLayout
}=require('./label-template-config');
const {options,inspect,draw,priceSummary}=require('./label-view');
const {merge,focus,compare,clone,preset,presets,prefixFields,positions,lineViews}=require('./label-layout');

const editor=publishing({
  section:'label',title:'标签样式',read:inventory.labelTemplate,history:inventory.labelHistory,
  revision:inventory.labelVersion,preview:inventory.previewLabelTemplate,write:inventory.saveLabelTemplate
});
const tabs=[
  {key:'cell',label:'行内容'},{key:'rows',label:'行顺序'},{key:'style',label:'字号前缀'},{key:'preset',label:'常用样式'}
];
const blank=align=>({align,fields:[],text:'',size:'m'});
const matches=(items,value)=>items.some(item=>item.value===value);
const sorted=cells=>cells.sort((a,b)=>positions.indexOf(a.align)-positions.indexOf(b.align));
const key=e=>e.currentTarget.dataset.key;

createPage({
  ...editor,
  requireStaff:true,permission:PERM.LABEL_PRINT,
  data:{
    ...initial(),tabs,tab:'cell',index:0,active:-1,count:0,dpi:203,densities:[203,300],sheet:null,
    rows:[],row:null,cell:null,styles:FONT_OPTIONS,sizes:SIZE_OPTIONS,aligns:ALIGN_OPTIONS,
    types:ROW_TYPES,limits:LIMITS,presets,prefixFields,side:'next',fields:[],columns:[],
    sampleError:'',samplesLoading:false,canPick:false
  },
  attachEditor(query) {
    this.sampleRev=0;
    this.setData({canPick:can(this.data.user,PERM.INVENTORY_VIEW)});
    if (query.unitId) this.sampleIds=[query.unitId];
    this.offSamples=events.on('label:units-selected',ids=>{
      const stack=getCurrentPages();
      if (this.picking && this.__authOk && stack[stack.length-2]===this && Array.isArray(ids) && ids.length) {
        this.sampleIds=ids.slice();
        this.samples=null;
      }
    });
  },
  hideEditor() {
    this.sampleRev++;
    this.setData({sheet:null,samplesLoading:false});
  },
  detachEditor() {
    this.sampleRev++;
    this.samples=null;
    this.offSamples?.();
  },
  async onShow() {
    this.picking=false;
    await editor.onShow.call(this);
    if (!this.editable() || !this.data.ready) return;
    if (!this.samples && this.data.canPick && !this.data.sampleError) return this.loadSamples();
    this.paint();
  },
  async refresh(rebase=false) {
    await editor.refresh.call(this,rebase);
    if (this.editable() && this.data.ready && this.data.screen==='work' && this.data.canPick) return this.loadSamples();
  },
  onSample() {
    if (!this.editable() || !this.data.canPick || this.data.screen!=='work') return;
    this.picking=true;
    this.$go(ROUTES.INVENTORY,{pick:'label'});
  },
  async loadSamples() {
    if (!this.data.canPick || !this.alive()) return;
    const rev=++this.sampleRev;
    const valid=()=>this.alive() && rev===this.sampleRev;
    this.setData({samplesLoading:true,sampleError:'',sheet:null,count:0,index:0});
    this.samples=null;
    try {
      const ids=this.sampleIds || (await inventory.cards({page:1,pageSize:3,status:'in_stock'})).list.map(row=>row.id);
      if (!valid()) return;
      if (!ids.length) return this.setData({sampleError:'还没有在库设备，可以从库存选取其他样本'});
      const plan=await inventory.previewLabels(ids);
      if (!valid()) return;
      this.samples=plan;
      this.setData({count:plan.labels.length});
      this.paint();
    } catch (error) {
      if (valid()) this.setData({sampleError:error.message || '样本读取失败'});
    } finally { if (valid()) this.setData({samplesLoading:false}); }
  },
  raw(config) {return config;},
  toState(row) {return mergeLabelTemplate(row.config);},
  revive(state) {
    if (!validLayout(state)) throw Error('这个草稿无法识别，请重新编辑');
    return clone(state);
  },
  merge,
  updateEditor(state,options={}) {
    const active=options.reset?0:options.index ?? this.data.active;
    const align=options.reset?'':options.align ?? this.data.cell?.align;
    const rows=lineViews(state);
    this.setData({
      rows,...focus(state,active,align),hasBarcode:rows.some(r=>r.type==='barcode'),
      prefixes:state.prefixes,fontSize:state.fontSize,prices:priceSummary(state),
      tab:options.tab || (options.reset || !rows.length?'rows':this.data.tab),side:'next',
      rowNames:rows.map(r=>(r.index+1)+' · '+r.summary)
    });
    this.paint();
  },
  paint() {
    if (!this.data.ready || !this.state || !this.alive()) return;
    const {screen,index,side}=this.data;
    const config=screen==='review'?(side==='next'?this.reviewConfig:this.baseline):this.state;
    this.setData({sheet:draw(this.samples,index,this,config)});
  },
  onTab(e) {
    if (!this.editable() || !tabs.some(tab=>tab.key===key(e))) return;
    this.closeInput();
    this.setData({tab:key(e)});
  },
  onDpi(e) {
    const dpi=Number(e.currentTarget.dataset.dpi);
    if (!this.editable() || ![203,300].includes(dpi)) return;
    this.setData({dpi});
    this.paint();
  },
  onPrivacy() {
    if (!this.editable()) return;
    this.togglePrivacy();
    this.paint();
  },
  onSelect(e) {
    if (!this.editable()) return;
    const {row,index}=e.currentTarget.dataset;
    if (row!==undefined) return this.selectRow(Number(row));
    if (!this.samples?.labels[index]) return;
    this.setData({index:Number(index)});
    this.paint();
  },
  onPickRow(e) {this.selectRow(Number(e.detail.value));},
  selectRow(index) {
    if (this.data.screen!=='work' || !this.editable() || !this.state.rows[index]) return;
    this.closeInput();
    this.setData({...focus(this.state,index),tab:'cell'});
    top();
  },
  onAdd(e) {
    if (!this.editable()) return;
    const type=key(e);
    if (!matches(ROW_TYPES,type) || this.data.rows.length>=LIMITS.rows) return;
    if (type==='barcode' && this.data.hasBarcode) return this.$toast('每张标签最多一条条码');
    const row=type==='barcode'?{type,showText:true}:type==='text'?{type,cells:[blank('left')]}:{type};
    const rows=this.state.rows.concat(row);
    this.change({...this.state,rows},{index:rows.length-1,tab:'cell'});
    top();
  },
  onMove(e) {
    if (!this.editable()) return;
    const from=Number(e.currentTarget.dataset.index);
    const to=from+Number(e.currentTarget.dataset.delta);
    const rows=this.state.rows.slice();
    if (!rows[from] || !rows[to]) return;
    [rows[from],rows[to]]=[rows[to],rows[from]];
    this.change({...this.state,rows},{index:to});
  },
  onDelete(e) {
    if (!this.editable()) return;
    const index=Number(e.currentTarget.dataset.index);
    if (!this.state.rows[index]) return;
    const rows=this.state.rows.filter((_,i)=>i!==index);
    this.change({...this.state,rows},{index});
  },
  mutate(operation,extra={}) {
    if (!this.editable()) return;
    const next=clone(this.state);
    const row=next.rows[this.data.active];
    if (!row) return;
    const cells=row.cells || [];
    const cell=cells.find(c=>c.align===this.data.cell?.align);
    operation(row,cell);
    return this.change(next,extra);
  },
  onBarcode(e) {
    if (this.data.row?.type==='barcode') this.mutate(row=>{row.showText=e.detail.value;});
  },
  onColumn(e) {
    if (!this.editable() || !this.data.cell) return;
    const align=key(e);
    if (!positions.includes(align)) return;
    this.closeInput();
    if (this.data.row.cells.some(c=>c.align===align)) return this.setData(focus(this.state,this.data.active,align));
    this.mutate(row=>{row.cells=sorted([...row.cells,blank(align)]);},{align});
  },
  onPosition(e) {
    const align=key(e);
    if (!positions.includes(align) || !this.data.cell) return;
    this.mutate((row,cell)=>{
      const other=row.cells.find(c=>c.align===align);
      if (other) other.align=cell.align;
      cell.align=align;
      sorted(row.cells);
    },{align});
  },
  onDropCell() {
    if (this.data.row?.cells?.length>1) this.mutate((row,cell)=>{row.cells=row.cells.filter(c=>c!==cell);});
  },
  onSize(e) {
    if (matches(SIZE_OPTIONS,key(e)) && this.data.cell) this.mutate((_,cell)=>{cell.size=key(e);});
  },
  onField(e) {
    const field=key(e);
    if (!FIELD_KEYS.includes(field) || !this.data.cell) return;
    this.mutate((_,cell)=>{
      if (cell.fields.includes(field)) cell.fields=cell.fields.filter(k=>k!==field);
      else if (cell.fields.length<LIMITS.fields) cell.fields.push(field);
      else this.$toast('一格最多放 4 项');
      if (field==='text' && !cell.fields.includes('text')) cell.text='';
    });
  },
  onText(e) {
    if (this.data.custom) this.mutate((_,cell)=>{cell.text=e.detail.value.slice(0,LIMITS.text);},{key:'text'});
  },
  onFont(e) {
    if (this.editable() && matches(FONT_OPTIONS,key(e))) this.change({...this.state,fontSize:key(e)});
  },
  onPrefix(e) {
    const k=key(e);
    if (!this.editable() || !PREFIX_KEYS.includes(k)) return;
    this.change({...this.state,prefixes:{...this.state.prefixes,[k]:e.detail.value.slice(0,LIMITS.prefix)}},{key:'prefix_'+k});
  },
  onPreset(e) {
    const config=preset(key(e));
    if (config && this.change(config,{reset:true})) {
      this.setData({notice:'已套用样式，可继续调整或撤销。发布前全店仍使用原样式。'});
      top();
    }
  },
  onSide(e) {
    if (!this.editable() || !['next','prev'].includes(key(e))) return;
    this.setData({side:key(e)});
    this.paint();
  },
  payload(state) {
    const {config,error}=prepareForSave(state);
    if (error) throw Error(error);
    return {config};
  },
  onPreview() {
    if (this.data.samplesLoading) return;
    return editor.onPreview.call(this);
  },
  previewState(plan) {
    const config=plan.config;
    const count=this.samples?.labels.length || 0;
    let warnings=0;
    if (count) {
      this.samples={...this.samples,day:plan.day};
      const report=inspect(this.samples.labels,config,this.data.brand.name,options(this,this.samples));
      if (report.errors) {
        const bad=report.rows[report.issue];
        this.setData({index:report.issue,sheet:draw(this.samples,report.issue,this,config)});
        top();
        throw Error('第 '+(report.issue+1)+' 张样本未通过检查。'+bad.error);
      }
      warnings=report.warnings;
    }
    const changes=compare(this.baseline,config);
    if (!changes.length) throw Error('去掉空白后没有变化，无需发布');
    this.reviewConfig=config;
    this.setData({side:'next',sheet:draw(this.samples,this.data.index,this,config)});
    const prices=priceSummary(config);
    const barcode=config.rows.some(row=>row.type==='barcode');
    const extra=prices.includes('批发价')?'含批发价，未获授权的账号无法导出。':'';
    const sampleAlert=count?(warnings?warnings+' 张样本有截短文字。':''):'没有设备样本，尚未检查实际排版。';
    const prompt='将更新全店的 60 × 40 毫米标签。'+prices+'，'+(barcode?'含条码。':'无条码。')+extra+sampleAlert;
    return {changes,count,prices,barcode,warnings,prompt,extra};
  }
});
