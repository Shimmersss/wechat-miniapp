const { scan } = require('../../../utils/scan');
const api = require('../../../api/index');
const { codeOf } = require('./common');
const { references } = require('./photos');

const blank = () => ({condition:'',damage:'',photos:[]});
const state = () => ({
  phase:'', selected:[], choices:[], cursor:0, target:null, photos:[], receipt:blank(), code:'', summary:[],
  damaged:0, shared:[], progress:0, stale:false, handover:'', checkedCount:0,
  conclusions:['外观及功能正常','有使用痕迹，功能正常','外观异常','功能异常'],
  methods:['店内当面归还','上门交接','快递签收']
});
function checkItem({condition,damage,photos}) {
  if (!condition.trim()) return '请记录这台设备的外观和功能情况';
  if (['外观异常','功能异常'].includes(condition.trim()) && !damage.trim()) return '请说明异常或损坏部位';
  if (!photos.length) return '每台设备至少需要一张交接照片';
  return '';
}

const returns = {
  protect() {
    if (this.data.phase && !this.data.pending) wx.enableAlertBeforeUnload?.({message:'归还检查尚未提交，离开后不保留本次录入。'});
    else wx.disableAlertBeforeUnload?.();
  },
  selectPhase(patch) {
    this.setData({error:'',...patch});
    this.protect();
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  onStartReturn(e) {
    if (!this.ready() || !this.data.detail.openCount) return;
    const active = this.data.detail.items.filter(x => x.status === 'active');
    this.drafts = new Map();
    const id = e?.currentTarget?.dataset?.id || (active.length===1 ? active[0].unitId : '');
    const selected = id && active.some(x=>x.unitId===id) ? [id] : [];
    this.selectPhase({...state(),phase:'choose',tab:'items', ...this.selection(selected)});
    if (selected.length) this.inspect(0);
  },
  selection(selected) {
    const choices = this.data.detail.items.filter(item => item.status==='active').map(item=>({
      ...item, picked:selected.includes(item.unitId), checked:this.drafts.has(item.unitId) && !checkItem(this.drafts.get(item.unitId))
    }));
    return {selected,choices};
  },
  editable() {
    return this.idle() && !this.data.loading && !this.data.stale && this.data.phase;
  },
  onToggleReturn(e) {
    if (this.editable()!=='choose') return;
    const {id} = e.currentTarget.dataset;
    const ids = this.data.selected;
    this.setData({...this.selection(ids.includes(id)?ids.filter(x=>x!==id):ids.concat(id)),error:''});
  },
  onAll() {
    if (this.editable()!=='choose') return;
    const all = this.data.choices.map(x=>x.unitId);
    this.setData({...this.selection(all.length===this.data.selected.length?[]:all),error:''});
  },
  onCode(e) { if (this.editable()==='choose') this.setData({code:e.detail.value,error:''}); },
  onMatch() { return this.matchCodes(this.data.code); },
  async onScan() {
    if (this.editable()!=='choose') return;
    this.setData({scanning:true});
    try {
      const raw = await scan();
      if (!this.alive()) return;
      this.setData({scanning:false});
      return this.matchCodes(raw);
    } catch (e) {
      if (this.alive() && !String(e.errMsg).includes('cancel')) this.$toast('未能扫码，请手动输入');
    } finally { if (!this.disposed && this.__authOk) this.setData({scanning:false}); }
  },
  async matchCodes(raw) {
    if (this.editable()!=='choose') return;
    const codes = raw.split(/[\r\n,，;；]+/).map(codeOf).filter(Boolean);
    if (!codes.length) return this.$toast('请输入完整串码或标签');
    const {id,selected} = this.data;
    this.setData({busy:true,error:''});
    try {
      const {list} = await api.loan.verify({type:'return',id,codes});
      if (!this.alive()) return;
      if (list.some(x=>selected.includes(x.unitId))) throw Error('这台设备已选中，请勿重复扫码');
      this.setData({code:'',...this.selection(selected.concat(list.map(x=>x.unitId)))});
      this.$toast('已核对 ' + list.length + ' 台','success');
    } catch (error) {
      if (this.alive()) this.setData({error:error.message || '匹配失败'});
    } finally { if (!this.disposed && this.__authOk) this.setData({busy:false}); }
  },
  stash() {
    if (this.data.phase === 'inspect' && this.data.target) {
      this.drafts.set(this.data.target.unitId,{...this.data.receipt,photos:this.data.photos});
    }
  },
  inspect(cursor) {
    const {selected,choices} = this.data;
    const target = choices.find(x=>x.unitId===selected[cursor]);
    if (!target) return;
    const row = this.drafts.get(target.unitId) || blank();
    const description = this.descriptions?.get(target.unitId)?.description || target.description;
    this.selectPhase({phase:'inspect',cursor,target:{...target,description},photos:row.photos,receipt:{condition:row.condition,damage:row.damage},
      progress:Math.round((cursor+1)/selected.length*100),checkedCount:selected.filter(id=>!checkItem(this.drafts.get(id)||blank())).length});
  },
  onInspect(e) {
    if (!this.editable() || !this.data.selected.length) return;
    this.stash();
    this.inspect(Number(e?.currentTarget?.dataset?.index || 0));
  },
  onReturnValue(e) {
    if (this.editable()!=='inspect') return;
    const {key,value} = e.currentTarget.dataset;
    this.setData({['receipt.'+key]:value || e.detail.value,error:''});
  },
  onMethod(e) {
    if (this.editable()!=='review') return;
    this.setData({handover:e.currentTarget.dataset.value || e.detail.value,error:''});
  },
  onUseShared() {
    if (this.editable()!=='inspect' || !this.data.shared.length) return;
    const old = this.data.photos;
    const ids = new Set(old.map(p=>p.fileId));
    const photos = old.concat(this.data.shared.filter(x=>!ids.has(x.fileId)));
    if (photos.length>9) return this.$toast('单台最多 9 张，请先移除多余照片');
    this.setData({photos,error:''});
  },
  async onSetShared() {
    if (this.editable()!=='inspect' || !this.data.photos.length) return;
    const confirmed = await this.confirmCurrent({
      title:'设为同批交接凭证',content:'请确认照片可用于本批多台设备。其他设备仍需逐台核对，并手动选择使用这组照片。',
      confirmText:'设为共用'
    });
    if (!confirmed || this.editable()!=='inspect') return;
    this.setData({shared:this.data.photos.slice()});
    this.$toast('已设为同批凭证');
  },
  onReturnBack() {
    if (!this.editable()) return;
    if (this.data.phase==='review') return this.inspect(this.data.selected.length-1);
    this.stash();
    if (this.data.cursor>0) return this.inspect(this.data.cursor-1);
    this.selectPhase({phase:'choose',...this.selection(this.data.selected),photos:[],target:null});
  },
  onNextReturn() {
    if (this.editable()!=='inspect') return;
    const {target,selected,cursor,choices} = this.data;
    this.stash();
    const issue = checkItem(this.drafts.get(target.unitId));
    if (issue) { this.setData({error:issue}); return this.$toast(issue); }
    if (cursor+1 < selected.length) return this.inspect(cursor+1);
    const missing = selected.findIndex(id=>checkItem(this.drafts.get(id)||blank()));
    if (missing!==-1) return this.inspect(missing);
    const summary = selected.map(unitId=>{
      const row = this.drafts.get(unitId);
      const item = choices.find(x=>x.unitId===unitId);
      return {...item,conditionText:row.condition.trim(),damageText:row.damage.trim(),photoCount:row.photos.length};
    });
    this.selectPhase({phase:'review',summary,damaged:summary.filter(x=>x.damageText).length,photos:[],target:null});
  },
  onSubmitReturn() {
    if (this.editable()!=='review') return;
    const {id,detail,selected,handover} = this.data;
    if (!handover.trim()) return this.setData({error:'请选择交接方式或填写本次归还说明'});
    const items = selected.map(unitId=>{
      const x = this.drafts.get(unitId);
      return {unitId,condition:x.condition.trim(),damage:x.damage.trim(),photos:references(x.photos)};
    });
    return this.persist('return',id,request=>api.loan.markReturned(id,{...request,version:detail.version,reason:handover.trim(),items}));
  },
  async onCancelReturn() {
    if (!this.idle()) return;
    if (this.data.selected.length && !await this.confirmCurrent({
      title:'退出本次归还',content:'尚未提交的检查结论和照片选择将丢失。',confirmText:'退出'
    })) return;
    this.resetReturn();
    return this.load();
  },
  resetReturn() {
    this.drafts = new Map();
    this.selectPhase(state());
  },
  async onRebase() {
    if (!this.idle() || !this.data.stale) return;
    this.stash();
    const ids = this.data.selected;
    const updated = await this.load();
    if (!updated || !this.alive()) return;
    const open = new Set(updated.items.filter(x=>x.status==='active').map(x=>x.unitId));
    const kept = ids.filter(id=>open.has(id));
    if (!kept.length) {
      this.resetReturn();
      return this.$toast('已刷新，请核实同事的处理记录');
    }
    const notice = kept.length===ids.length ? '已更新借还单，请核对本次归还' : '已排除同事处理的设备，请核对剩余清单';
    this.selectPhase({phase:'choose',stale:false,summary:[],target:null,photos:[],...this.selection(kept)});
    this.$toast(notice);
  }
};

module.exports = { returns, state, checkItem };
