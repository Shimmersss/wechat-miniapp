const { createPage } = require('../../../utils/page');
const { ROUTES, redirect } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { confirmSensitive } = require('../../../utils/confirm');
const { base, common, describe, device, shortTime } = require('./common');
const { state, returns } = require('./returns');
const { photos } = require('./photos');
const api = require('../../../api/index');

const titles = { create:'登记交接', return:'登记归还', recheck:'复检后完结' };
// 50 台的三段检查文本不能在 detail 和筛选清单中重复发送。长文按需展开单台。
const narrative = ['description','receipt','damage'];
function compact(item) {
  const copy = {...item};
  for (const key of narrative) {
    if (item[key]?.length > 120) {
      copy.expandable = true;
      copy[key] = Array.from(item[key]).slice(0,116).join('') + '…';
    }
  }
  return copy;
}
function record(row) {
  const items = row.items.map((item,index) => {
    const open = item.status==='active';
    const waiting = item.status==='returned_recheck';
    return {
      ...device(compact(item)),position:index+1,open,waiting,
      statusText:open?'未还':!waiting?'已完结':item.canFinalize?'可完结':'待复检',
      stamp:item.returnedAt?shortTime(item.returnedAt):'',passTime:item.passedAt?shortTime(item.passedAt):''
    };
  });
  const timeline = row.timeline.map(event=>({
    ...event, title:titles[event.action] || '交接记录', stamp:shortTime(event.time)
  }));
  return {...describe(row),items,timeline};
}

createPage({
  requireStaff:true,permission:PERM.LOAN_MANAGE,
  data:{
    ...base(),...state(),id:'',detail:null,tab:'items',loading:true,phone:'',evidence:null,filtered:[],scope:'',
    scopeTabs:[]
  },
  ...common,...returns,...photos,
  onLoad(query = {}) {
    this.requestNo = 0;
    this.setData({id:query.id || ''});
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt);
    if (this.unwritten) {
      this.unwritten = null;
      return this.afterAbsent();
    }
    if (!this.data.phase && !this.data.saving && !this.data.evidence) return this.load();
  },
  onHide() {
    this.requestNo++;
    clearTimeout(this.revealTimer);
    if (this.__authOk) this.setData({phone:'',evidence:null,loading:false});
  },
  onUnload() { this.disposed = true; this.requestNo++; this.drafts?.clear(); this.descriptions?.clear(); clearTimeout(this.revealTimer); },
  onPullDownRefresh() {
    const enabled = !this.data.phase && !this.data.saving && !this.data.evidence;
    return Promise.resolve(enabled && this.load()).finally(()=>wx.stopPullDownRefresh());
  },
  ready() {
    return this.idle() && !!this.data.detail && !this.data.loading && !this.data.phase && !this.data.evidence;
  },
  listing(detail,scope) {
    const scopeTabs = [
      {key:'',label:'全部',count:detail.count},
      {key:'active',label:'未还',count:detail.openCount},
      {key:'returned_recheck',label:'待复检',count:detail.inspectCount},
      {key:'ready',label:'可完结',count:detail.readyCount},
      {key:'closed',label:'已完结',count:detail.closedCount}
    ].filter(x=>!x.key || x.count);
    if (!scopeTabs.some(t=>t.key===scope)) scope = '';
    const filtered = detail.items.filter(x=>!scope || (x.canFinalize ? 'ready' : x.status) === scope);
    return {scopeTabs,filtered,scope};
  },
  async load() {
    const seq = ++this.requestNo;
    this.setData({loading:true,error:'',phone:''});
    try {
      if (!this.data.id) throw Error('缺少借还单编号');
      const row = await api.loan.detail(this.data.id);
      if (!this.alive() || seq!==this.requestNo) return;
      this.descriptions = new Map(row.items.map(x=>[x.unitId,{
        description:x.description || '',receipt:x.receipt || '',damage:x.damage || ''
      }]));
      const detail = record(row);
      this.setData({detail,...this.listing(detail,this.data.scope),loading:false});
      return detail;
    } catch (error) {
      if (this.alive() && seq===this.requestNo) this.setData({error:error.message || '暂时无法读取借还单',
        ...(this.data.phase ? {} : {detail:null,filtered:[]}),loading:false});
    }
  },
  onRetry() { if (!this.data.saving && !this.data.phase) return this.load(); },
  onExpand(e) {
    if (!this.ready()) return;
    const index = Number(e.currentTarget.dataset.index);
    const row = this.data.filtered[index];
    if (!row?.expandable) return;
    const item = this.data.detail.items[row.position - 1];
    this.setData({['filtered['+index+']']:row.expanded ? item :
      {...item,...this.descriptions.get(row.unitId),expanded:true}});
  },
  onFilter(e) {
    if (this.ready()) this.setData({tab:'items',...this.listing(this.data.detail,e.currentTarget.dataset.key)});
  },
  onTab(e) { if (this.ready()) this.setData({tab:e.currentTarget.dataset.key}); },
  onCopy() {
    if (this.ready()) wx.setClipboardData({data:this.data.detail.no});
  },
  async onContact(e) {
    if (!this.ready()) return;
    const call = !!e.currentTarget.dataset.call;
    clearTimeout(this.revealTimer);
    if (!call && this.data.phone) return this.setData({phone:''});
    this.setData({busy:true,phone:''});
    const seq = this.requestNo;
    try {
      const {phone} = await api.loan.contact(this.data.id);
      if (seq!==this.requestNo || !this.alive()) return;
      if (call) return wx.makePhoneCall({phoneNumber:phone,fail:err=>{
        if (!String(err.errMsg).includes('cancel')) this.$toast('未能拨出，可查看号码后手动拨打');
      }});
      this.setData({phone});
      this.revealTimer = setTimeout(()=>{ if (this.alive()) this.setData({phone:''}); },30000);
    } catch (error) { if (this.alive()) this.$toast(error.message || '无法读取联系电话'); }
    finally { if (this.__authOk && !this.disposed) this.setData({busy:false}); }
  },
  async onEvidence(e) {
    if (!this.ready()) return;
    const {event,unit} = e.currentTarget.dataset;
    this.setData({evidence:{eventId:event,unitId:unit || '',list:[],page:0,total:0}});
    return this.onMoreEvidence();
  },
  async onMoreEvidence() {
    const prev = this.data.evidence;
    if (!prev || prev.loading) return;
    const seq = this.requestNo;
    this.setData({'evidence.loading':true,'evidence.issue':''});
    try {
      const page = prev.page+1;
      const result = await api.loan.evidence(this.data.id,{
        eventId:prev.eventId,...(prev.unitId?{unitId:prev.unitId}:{}),page,pageSize:18
      });
      if (!this.alive() || seq!==this.requestNo || !this.data.evidence) return;
      this.setData({evidence:{...prev,page,loading:false,total:result.total,list:prev.list.concat(result.list)}});
    } catch (error) {
      if (this.alive() && seq===this.requestNo && this.data.evidence)
        this.setData({'evidence.loading':false,'evidence.issue':error.message || '读取凭证失败'});
    }
  },
  onCloseEvidence() { this.requestNo++; this.setData({evidence:null}); },
  onPreview(e) {
    const urls = this.data.evidence?.list.map(x=>x.url);
    const current = urls?.[Number(e.currentTarget.dataset.index)];
    if (current) wx.previewImage({urls,current});
  },
  onUnit(e) {
    if (!this.ready() || !this.data.detail.canViewInventory) return;
    const {id,recheck} = e.currentTarget.dataset;
    const item = this.data.detail.items.find(x=>x.unitId===id);
    if (item) this.$go(ROUTES.INVENTORY_DETAIL,{id,recheck:recheck&&item.canRecheck?'1':undefined});
  },
  async confirmCurrent(options) {
    if (!this.idle()) return;
    const seq = this.requestNo;
    this.setData({busy:true});
    try {
      const result = await confirmSensitive(options);
      if (this.alive() && seq===this.requestNo && result.confirmed) return result;
    } finally { if (this.__authOk && !this.disposed) this.setData({busy:false}); }
  },
  async onFinish(e) {
    if (!this.ready()) return;
    const {id,detail} = this.data;
    const one = e.currentTarget.dataset.id;
    const unitIds = detail.items.filter(x=>x.canFinalize && (!one || x.unitId===one)).map(x=>x.unitId);
    if (!unitIds.length) return;
    const confirmed = await this.confirmCurrent({title:'完结复检通过的设备',needReason:true,confirmText:'完结',
      content:'本次完结 ' + unitIds.length + ' 台已通过归还复检的设备。其余设备继续保留在原单。'});
    if (!confirmed || !this.ready()) return;
    return this.persist('recheck',id,request=>api.loan.recheck(id,{...request,version:detail.version,unitIds,reason:confirmed.reason}));
  },
  async onVoid() {
    if (!this.ready() || !this.data.detail.canVoid || this.data.user.role!=='boss') return;
    const {id,detail} = this.data;
    const effect = detail.outgoing ? (detail.openCount ? '未还的 ' + detail.openCount + ' 台恢复自有可售库存，分享保持关闭。' : '') +
      (detail.recheckCount?'已还设备保留当前库存状态，仍需按要求复检。':'') :
      '仅本单登记且没有其他业务关联的借入设备将作废并释放串码。';
    const confirmed = await this.confirmCurrent({title:'作废借还单',needReason:true,confirmText:'作废',
      content:detail.counterparty+'的'+detail.direction+'单将从列表移除。'+effect+'保留流水和审计记录。'});
    if (!confirmed || !this.ready()) return;
    return this.persist('void',id,request=>api.loan.remove(id,{...request,version:detail.version,reason:confirmed.reason}));
  },
  onWriteError(error) {
    if ([404,409].includes(Number(error.code))) {
      if (this.data.phase) this.setData({stale:true});
      else this.load();
    }
  },
  afterAbsent() {
    if (!this.data.phase) return this.load();
    this.setData({stale:true});
    return this.onRebase();
  },
  afterReceipt(receipt) {
    this.resetReturn();
    if (receipt.deleted) {
      const pages = getCurrentPages();
      if ('/'+pages[pages.length-2]?.route===ROUTES.LOANS) return wx.navigateBack({delta:1});
      return redirect(ROUTES.LOANS);
    }
    if (receipt.id!==this.data.id) return redirect(ROUTES.LOAN_DETAIL,{id:receipt.id});
    this.setData({tab:'items',scope:''});
    return this.load();
  }
});
