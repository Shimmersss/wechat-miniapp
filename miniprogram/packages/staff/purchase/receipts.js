const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { storeTime } = require('../../../utils/format');
const { confirmSensitive } = require('../../../utils/confirm');
const { scan,unitCode } = require('../../../utils/scan');
const { can } = require('../../../utils/permission');
const { PERM } = require('../../../constants/roles');

const filters=[
  {key:'all',label:'全部'},{key:'todo',label:'待处理'},{key:'pass',label:'已入库'},
  {key:'returned',label:'已退货'},{key:'issues',label:'全部异常'}
];
const resolutions={
  none:{label:'待处理',tone:'red'},dispute:{label:'争议中',tone:'orange'},
  returned:{label:'已退货',tone:'gray'},reinspected:{label:'复验入库',tone:'green'}
};
const decisions={dispute:'登记争议',return:'确认退货',reinspect:'复验入库'};
const state = {
  filters,kind:'all',history:[],counts:null,historyPage:0,historyTotal:null,historyMore:false,
  historyError:'',historyLoading:false,keyword:'',search:'',selected:null,evidence:null,fetching:false,
  full:false,decision:'',note:''
};
function display(item,detail) {
  const line=detail.lines.find(l=>l.id===item.lineId);
  const meta=item.result==='pass'?{label:'通过',tone:'green'}:resolutions[item.resolution];
  return {...item,meta,date:storeTime(item.createdAt),spec:line?.spec,number:line?.number,
    canReveal:!!(item.imei1||item.serialNo),batchMark:item.batchId.slice(0,8)};
}
const methods={
  invalidateHistory() {
    this.historyRev=(this.historyRev||0)+1;
    clearTimeout(this.historyTimer);
  },
  onFilter(e) {
    if (!this.idle() || !filters.some(x=>x.key===e.currentTarget.dataset.key)) return;
    this.setData({kind:e.currentTarget.dataset.key});
    return this.loadHistory();
  },
  onKeyword(e) {
    if (!this.idle()) return;
    this.invalidateHistory();
    this.setData({search:e.detail.value,historyLoading:false});
    this.historyTimer=setTimeout(()=>this.onSearch(),300);
  },
  onSearch() {
    if (!this.idle() || this.data.tab!=='journal') return;
    this.setData({keyword:this.data.search.trim(),counts:null});
    return this.loadHistory();
  },
  onClear() { this.setData({search:''}); return this.onSearch(); },
  async onScan() {
    if (!this.idle() || this.scanning) return;
    this.scanning=true;
    try {
      const raw=await scan();
      if (!this.__visible || !this.idle()) return;
      const value=unitCode(raw);
      if (!value || value.length>80) return this.$toast('请扫描设备串码');
      this.setData({search:value});
      return this.onSearch();
    } catch(error) {
      if (!String(error.errMsg||'').includes('cancel')) this.$toast('扫码失败，请输入串码');
    } finally { this.scanning=false; }
  },
  onHistoryRetry() { if (this.idle()) return this.loadHistory(!this.data.history.length); },
  async loadHistory(reset=true) {
    const {id,detail,tab,kind,historyPage,keyword}=this.data;
    if (!detail || !this.__authOk || tab!=='journal') return;
    this.invalidateHistory();
    const revision=this.historyRev;
    const page=reset?1:historyPage+1;
    this.setData({historyLoading:true,historyError:'',...(reset?{history:[],historyTotal:null,historyMore:false}:{})});
    try {
      const result=await api.purchase.receipts(id,{kind,keyword:keyword||undefined,page,pageSize:20});
      if (!this.__authOk || revision!==this.historyRev) return;
      if (result.version!==detail.version) {
        this.setData({history:[],historyMore:false,stale:true,historyError:'收货进度已变化，请刷新采购单'});
        return;
      }
      const list=result.list.map(x=>display(x,detail));
      const history=reset?list:this.data.history.concat(list);
      this.setData({history,counts:result.counts,historyTotal:result.total,historyPage:page,historyMore:history.length<result.total});
    } catch(error) {
      if (this.__authOk && revision===this.historyRev) this.setData({historyError:error.message});
    } finally {
      if (this.__authOk && revision===this.historyRev) this.setData({historyLoading:false});
    }
  },
  onRecord(e) {
    if (!this.idle()) return;
    const item=this.data.history.find(x=>x.id===e.currentTarget.dataset.id);
    if (!item) return;
    this.setData({selected:item,sheet:'record',full:false,evidence:null,issue:'',decision:'',note:''});
    return this.fetchEvidence();
  },
  async fetchEvidence() {
    const selected=this.data.selected;
    if (!selected || this.data.saving) return;
    this.setData({fetching:true,issue:''});
    const rev=this.evidenceRev=(this.evidenceRev||0)+1;
    try {
      const res=await api.purchase.evidence(selected.id);
      if (rev!==this.evidenceRev || !this.__authOk) return;
      if (res.version!==this.data.detail.version) return this.changed();
      const history=res.history.map(x=>({...x,label:decisions[x.action],date:storeTime(x.at)}));
      this.setData({evidence:{history,initial:res.initial,inbound:res.inbound}});
    } catch(error) {
      if (this.__authOk && rev===this.evidenceRev) this.setData({issue:error.message});
    } finally { if (this.__authOk && rev===this.evidenceRev) this.setData({fetching:false}); }
  },
  onReveal() { if (this.data.selected?.canReveal) this.setData({full:!this.data.full}); },
  onUnit() {
    const row=this.data.selected;
    if (row?.unitId && can(this.data.user,PERM.INVENTORY_VIEW)) {
      this.close();
      this.$go(ROUTES.INVENTORY_DETAIL,{id:row.unitId});
    }
  },
  onReinspect() {
    const {selected,canAccept,id,evidence}=this.data;
    if (this.data.saving || !selected?.pending || !evidence || !canAccept || this.hasPending()) return;
    this.close();
    this.$go(ROUTES.ACCEPTANCE,{poId:id,exceptionId:selected.id});
  },
  onDecision(e) {
    const action=e.currentTarget.dataset.value;
    if (!['return','dispute',''].includes(action) || this.data.saving) return;
    if (action && this.hasWork()) return;
    if (!action && this.data.note) return this.onClose();
    this.setData({decision:action,note:'',issue:'',conflict:false});
  },
  async onResolve() {
    const {selected,decision,detail,note,evidence}=this.data;
    if (!this.data.canAccept || this.parcelLocked() || this.data.conflict || !selected?.pending || !evidence || !['return','dispute'].includes(decision)) return;
    if (decision==='dispute' && selected.resolution==='dispute') return;
    this.setData({saving:true,issue:''});
    try {
      const sendingBack=decision==='return';
      const {confirmed,reason}=await confirmSensitive({
        title:sendingBack?'登记异常设备退货':'登记验收争议',confirmText:sendingBack?'已退货':'登记',needReason:true,
        content:sendingBack?'仅在已实际退回“'+selected.modelName+'”后确认。保留验收记录并释放串码，本台不生成库存。':
          '“'+selected.modelName+'”继续占用串码，后续可复验或登记退货。'
      });
      if (!confirmed || !this.__authOk || !this.__visible) return;
      await this.writeWork(decision,requestKey=>api.purchase.resolveAcceptance(selected.id,{
        requestKey,action:decision,version:detail.version,reason:note.trim()||reason
      }));
    } catch(error) { this.failure(error); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  }
};
module.exports={state,methods};
