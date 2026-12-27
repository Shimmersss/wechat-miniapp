const { createPage }=require('../../../utils/page');
const { PERM }=require('../../../constants/roles');
const { can }=require('../../../utils/permission');
const { ROUTES }=require('../../../utils/router');
const events=require('../../../utils/events');
const { inventory }=require('../../../api/index');
const { initial,publishing,top }=require('../showcase/publish');
const { PIN_LIMIT,BRAND_LIMIT,VIEW_DAY_OPTIONS,mergeShopSort }=require('./config');
const layout=require('./layout');

const editor=publishing({
  section:'sort',title:'商城排序',read:inventory.shopSort,history:inventory.shopSortHistory,
  revision:inventory.shopSortVersion,preview:inventory.previewShopSort,write:inventory.saveShopSort
});
const tabs=[{key:'rules',text:'优先规则'},{key:'pins',text:'置顶设备'},{key:'brands',text:'品牌顺序'}];
const unitKey=/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const distinct=arr=>new Set(arr).size===arr.length;
function listing(brands,order,keyword) {
  const find=keyword.trim().normalize('NFKC').toLowerCase();
  return brands.filter(item=>!order.includes(item.value) && (!find ||
    [item.value,item.label].join(' ').normalize('NFKC').toLowerCase().includes(find)));
}

createPage({
  requireStaff:true,permission:PERM.SHARE,
  ...editor,canPreviewLive:true,
  data:{
    ...initial(),dayOptions:Array.from({length:90},(_,i)=>(i+1)+' 天'),customDays:false,tab:'rules',tabs,presets:layout.presets,cycles:VIEW_DAY_OPTIONS,pinLimit:PIN_LIMIT,brandLimit:BRAND_LIMIT,
    fields:[],labels:[],pins:[],hints:[],effect:[],enabled:0,presetKey:'',inactive:0,brandAt:-1,pinAt:-1,
    available:[],keyword:'',canPick:false,group:null,side:'next',amount:0,broken:{},needsPinInfo:false
  },
  attachEditor() {
    this.devices=new Map();
    this.brands=[];
    this.setData({canPick:can(this.data.user,PERM.INVENTORY_VIEW)});
    this.offPins=events.on('pin:units-selected',ids=>{
      const stack=getCurrentPages();
      if (stack[stack.length-2]===this && this.__authOk && this.picking && Array.isArray(ids)) this.incoming=ids.slice();
    });
  },
  detachEditor() { this.offPins?.(); },
  resumeEditor() {
    if (!this.picking) return;
    this.picking=false;
    const ids=this.incoming;
    this.incoming=null;
    if (!ids?.length || this.data.screen!=='work') return;
    const unitIds=[...new Set([...this.state.unitIds,...ids])];
    if (unitIds.length>PIN_LIMIT || !unitIds.every(id=>unitKey.test(id))) return this.$toast('选中的设备有变化，请重新选择');
    if (this.change({...this.state,unitIds})) return this.onReloadPins();
  },
  raw(state) { return {config:state.config,unitIds:state.unitIds}; },
  toState(row) {
    this.remember(row.pins);
    return {config:mergeShopSort(row.config),unitIds:row.unitIds || []};
  },
  serverExtras(row) {
    this.brands=(row.brands || []).map(b=>({value:b.value,label:b.label || b.value}));
  },
  remember(pins) {
    for (const pin of pins || []) this.devices.set(pin.unitId,pin);
  },
  async revive(state) {
    if (!Array.isArray(state.unitIds) || state.unitIds.length>PIN_LIMIT || !distinct(state.unitIds) ||
      !state.unitIds.every(id=>unitKey.test(id)) || !Array.isArray(state.config?.rules) ||
      !Array.isArray(state.config?.brandOrder) || !distinct(state.config.brandOrder)) throw Error('无法读取本机排序草稿');
    if (state.unitIds.length) this.remember((await inventory.shopPinSelection(state.unitIds)).pins);
    return {config:mergeShopSort(state.config),unitIds:state.unitIds};
  },
  merge(base,local,remote,choices) { return layout.merge(base,local,remote,choices,this); },
  payload:layout.validate,
  updateEditor(state,options) {
    const details=layout.summarize(state,this.devices,this.brands);
    const keyword=options.reset?'':this.data.keyword;
    const available=listing(this.brands,state.config.brandOrder,keyword);
    this.setData({...details,keyword,available,customDays:!VIEW_DAY_OPTIONS.includes(details.viewDays),needsPinInfo:details.pins.some(r=>r.loading),
      group:null,side:'next',...(options.reset?{broken:{}}:{})});
  },
  onTab(e) {
    const tab=e.currentTarget.dataset.key;
    if (this.editable() && tabs.some(t=>t.key===tab)) this.setData({tab});
  },
  configure(patch) {
    if (this.editable()) return this.change({...this.state,config:{...this.state.config,...patch}});
  },
  onPreset(e) {
    const rules=layout.preset(e.currentTarget.dataset.key);
    if (rules && this.configure({rules})) this.$toast('已调整规则，置顶和品牌列表不变');
  },
  onRule(e) {
    if (!this.editable()) return;
    const {key,dir}=e.currentTarget.dataset;
    const rules=this.state.config.rules.map(rule=>rule.key===key?
      dir?{...rule,dir,enabled:true}:{...rule,enabled:e.detail.value}:rule);
    this.configure({rules});
  },
  onPrimary(e) {
    if (!this.editable()) return;
    const {key}=e.currentTarget.dataset;
    const rules=this.state.config.rules;
    const selected=rules.find(r=>r.key===key);
    if (selected) this.configure({rules:[{...selected,enabled:true},...rules.filter(r=>r.key!==key)]});
  },
  onCycle(e) {
    const viewDays=Number(e.currentTarget.dataset.value);
    if (VIEW_DAY_OPTIONS.includes(viewDays)) this.configure({viewDays});
  },
  onChooseDays(e) {
    const viewDays=Number(e.detail.value)+1;
    if (Number.isInteger(viewDays) && viewDays>0 && viewDays<=90) this.configure({viewDays});
  },
  onMove(e) {
    if (!this.editable()) return;
    const {type,index}=e.currentTarget.dataset;
    const {unitIds,config}=this.state;
    const move=list=>layout.move(list,Number(index),Number(e.detail.value));
    if (type==='pins') this.change({config,unitIds:move(unitIds)});
    if (type==='brands') this.configure({brandOrder:move(config.brandOrder)});
    if (type==='rules') this.configure({rules:move(config.rules)});
  },
  onAddPins() {
    if (!this.editable() || !this.data.canPick) return;
    if (this.state.unitIds.length>=PIN_LIMIT) return this.$toast('最多置顶 20 台设备');
    if (getCurrentPages().length>=10) return this.$toast('页面层级已满，请先返回工作台再打开');
    this.picking=true;
    this.$go(ROUTES.INVENTORY,{pick:'pin'});
  },
  inventoryExclusions() { return this.state?.unitIds.slice() || []; },
  onReloadPins() {
    return this.guard(async rev=>{
      const result=await inventory.shopPinSelection(this.state.unitIds);
      if (!this.valid(rev)) return;
      this.remember(result.pins);
      this.setData({broken:{}});
      this.present(this.state);
    });
  },
  onRemovePin(e) {
    const {id}=e.currentTarget.dataset;
    if (this.editable()) this.change({...this.state,unitIds:this.state.unitIds.filter(k=>k!==id)});
  },
  onClearInactive() {
    if (!this.editable()) return;
    const unitIds=this.data.pins.filter(row=>row.live || row.loading).map(r=>r.unitId);
    if (this.change({...this.state,unitIds})) this.setData({notice:'已移除当前两个渠道都不展示的设备，可撤销。'});
  },
  onBrandInput(e) {
    if (!this.editable()) return;
    const keyword=e.detail.value;
    this.setData({keyword,available:listing(this.brands,this.state.config.brandOrder,keyword)});
  },
  onBrandClear() { this.onBrandInput({detail:{value:''}}); },
  onBrand(e) {
    if (!this.editable()) return;
    const {value}=e.currentTarget.dataset;
    const list=this.state.config.brandOrder;
    if (list.includes(value)) return this.configure({brandOrder:list.filter(v=>v!==value)});
    if (list.length>=BRAND_LIMIT) return this.$toast('最多指定 30 个品牌');
    if (this.brands.some(b=>b.value===value)) this.configure({brandOrder:list.concat(value)});
  },
  previewState(result) {
    this.remember(result.pins);
    const review=layout.review(result,this.state,this.baseline,this);
    this.setData({group:review.groups[0],side:'next',broken:{}});
    return review;
  },
  onAudience(e) {
    const group=this.data.review?.groups.find(r=>r.channel===e.currentTarget.dataset.key);
    if (group) { this.setData({group}); top(); }
  },
  onSide(e) {
    const side=e.currentTarget.dataset.key;
    if (side==='prev' || side==='next') this.setData({side});
  },
  onImageError(e) {
    const {id}=e.currentTarget.dataset;
    if (unitKey.test(id)) this.setData({broken:{...this.data.broken,[id]:true}});
  }
});
