const { createPage } = require('../../../utils/page');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { confirmSensitive } = require('../../../utils/confirm');
const api = require('../../../api/index');
const { access } = require('../purchase/common');
const { paged } = require('../paged');

const tabs = [
  { key:'alerts', label:'待补货' }, { key:'empty', label:'无现货' },
  { key:'watch', label:'已设置' }, { key:'all', label:'全部型号' }
];
const base = paged(2);
const valid = value => /^\d{1,4}$/.test(value) && Number(value) > 0;
const current = min => min > 0 ? min + ' 台' : '已关闭';

function display(row) {
  const state = !row.minimum ? 'off' : !row.available ? 'empty' : row.shortage ? 'low' : 'ok';
  const percent = row.minimum ? Math.min(100, Math.round(100*row.available/row.minimum)) : 0;
  return { ...row, state, percent };
}

createPage({
  ...base, requireStaff:true, permission:PERM.INVENTORY_VIEW,
  data: {
    ...base.data,tabs,canEdit:false,canCreate:false,editor:null,minimum:'',issue:'',review:false,explaining:false
  },
  onLoad(query) {
    const filter = tabs.some(tab => tab.key===query.bucket) ? query.bucket : 'alerts';
    this.setData({ filter, canCreate:access(this.data.user).canCreate });
  },
  fetchPage({ page,pageSize,keyword }) {
    return api.inventory.levels({ page,pageSize,keyword,bucket:this.data.filter });
  },
  display,
  describePage(data) {return {canEdit:data.canEdit};},
  onBucket(e) {
    const filter=e.currentTarget.dataset.key;
    if (filter!==this.data.filter && tabs.some(t => t.key===filter)) return this.refresh({filter});
  },
  onShowAll() { return this.refresh({filter:'all',search:'',keyword:'',counts:null}); },
  onExplain() { this.setData({explaining:!this.data.explaining}); },
  row(e) {
    if (this.idle() && !this.data.loading) return this.data.list.find(r => r.id===e.currentTarget.dataset.id);
  },
  onStock(e) {
    const row=this.row(e);
    if (row) this.$go(ROUTES.INVENTORY,{status:'in_stock',modelId:row.id,modelName:row.name});
  },
  onPurchase(e) {
    const row=this.row(e);
    if (this.data.canCreate && row?.uncovered>0) this.$go(ROUTES.PURCHASE_EDIT,{restockModel:row.id});
  },
  onEdit(e) {
    const editor=this.row(e);
    if (!editor || !this.data.canEdit || !editor.version) return;
    this.invalidate();
    this.changedUnderEditor=false;
    this.setData({editor,minimum:editor.minimum?String(editor.minimum):'',issue:'',review:false});
  },
  dirty() {
    const {editor,minimum}=this.data;
    return editor && minimum!==(editor.minimum?String(editor.minimum):'');
  },
  onInput(e) {
    if (!this.data.editor || this.data.saving || this.data.review) return;
    this.setData({minimum:e.detail.value,issue:''});
    this.$warnOnLeave(this.dirty()?'补货提醒尚未保存，确定离开？':'');
  },
  onStep(e) {
    const before=Number(this.data.minimum);
    const step=Number(e.currentTarget.dataset.by);
    if (![1,-1].includes(step)) return;
    this.onInput({detail:{value:String(Math.max(1,Math.min(9999,(before||0)+step)))}});
  },
  async onCancel() {
    if (!this.data.editor || this.data.saving) return;
    if (this.dirty() && !this.data.review) {
      const {confirmed}=await confirmSensitive({title:'放弃本次修改？',content:'继续沿用已保存的最低可售数。',confirmText:'放弃'});
      if (!confirmed || !this.__authOk || !this.__visible) return;
    }
    const reload=this.data.review;
    this.resetEditor();
    if (this.data.search.trim()!==this.data.keyword) return this.applySearch();
    if (reload || this.changedUnderEditor) return this.load(true);
  },
  resetEditor() {
    this.$warnOnLeave();
    this.setData({editor:null,saving:false,minimum:'',review:false,issue:''});
  },
  onSave() {return this.save(false);},
  onDisable() {return this.save(true);},
  async save(disable) {
    const {editor,minimum,canEdit,saving,review}=this.data;
    if (!editor || !canEdit || saving || review || !this.__authOk) return;
    if (!disable && !valid(minimum)) return this.setData({issue:'最低可售数应为 1 到 9999 的整数'});
    const target=disable?0:Number(minimum);
    if (target===editor.minimum) return this.setData({issue:'与当前设置相同，无需保存'});
    this.setData({saving:true,issue:''});
    let confirmed=false;
    try {
      const choice=await confirmSensitive({
        title:disable?'关闭补货提醒':'设置补货提醒',needReason:true,
        content:editor.name+'\n'+(disable?'关闭该型号的提醒。':'可售少于 '+target+' 台时提醒。')+'不会修改库存或创建采购单。'
      });
      if (!choice.confirmed || !this.__authOk || !this.__visible) return;
      confirmed=true;
      const result=await api.inventory.setLevel(editor.id,{version:editor.version,minimum:target,reason:choice.reason});
      if (!this.__authOk) return;
      if (result?.id!==editor.id || result.minimum!==target || !result.version) throw Error('回执不完整');
      this.resetEditor();
      if (!this.__visible) return;
      this.$toast(disable?'已关闭提醒':'提醒已保存');
      return this.data.search.trim()!==this.data.keyword ? this.applySearch() : this.load(true);
    } catch (error) {
      if (!this.__authOk) return;
      const uncertain=confirmed && ![400,403,404,422].includes(error.code);
      if (uncertain) this.intent=target;
      this.setData({review:uncertain,issue:uncertain ? (error.code===409?'设置已变化，请读取最新值':'暂未确认保存结果，请读取最新值') : error.message});
    } finally { if (this.__authOk) this.setData({saving:false}); }
  },
  async onReadLatest() {
    const { editor,review,saving }=this.data;
    if (saving || !editor || !review) return;
    this.setData({saving:true});
    try {
      const result=await api.inventory.levels({bucket:'all',modelId:editor.id,pageSize:1});
      if (!this.__authOk) return;
      const row=result.list.find(r=>r.id===editor.id);
      if (!row || !result.canEdit || !row.version) throw Error('型号或权限已变更，请返回列表刷新');
      if (row.minimum===this.intent) {
        this.resetEditor();
        this.$toast(row.minimum?'当前最低量 '+row.minimum+' 台':'该提醒已关闭');
        return this.load(true);
      }
      this.changedUnderEditor=true;
      this.setData({editor:display(row),review:false,
        list:this.data.list.map(r => r.id===row.id?display(row):r),
        issue:'当前设置为'+current(row.minimum)+'，请重新核对。'});
      this.$warnOnLeave(this.dirty()?'补货提醒尚未保存，确定离开？':'');
    } catch (error) {
      if (this.__authOk) this.setData({issue:error.message||'读取失败，请稍后重试'});
    } finally { if (this.__authOk) this.setData({saving:false}); }
  }
});
