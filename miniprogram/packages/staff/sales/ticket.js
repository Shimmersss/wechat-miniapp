const {createPage}=require('../../../utils/page');
const {confirmSensitive}=require('../../../utils/confirm');
const {PERM}=require('../../../constants/roles');
const {ROUTES}=require('../../../utils/router');
const {sales}=require('../../../api/index');
const {base,operationPage}=require('../operation-page');
const {ticket,valid}=require('../../../utils/ticket-pending');
const {preview,previewPage,writeTicket,removeFile}=require('./ticket-pdf');

const operation=operationPage(ticket);
const top=()=>wx.pageScrollTo({scrollTop:0,duration:0});
const blank=()=>({summary:null,sheet:null,count:0,index:0,choices:[],retryFile:false,progress:0,notice:''});

createPage({
  ...operation,
  requireStaff:true,permission:[PERM.SALES_CREATE,PERM.REFUND],
  data:{
    ...base(),...blank(),id:'',width:58,dpi:203,widths:[58,80],densities:[203,300],loading:false,printing:false
  },
  onLoad({id}) {
    this.rev=0;
    this.setData({id:id||''});
  },
  onShow() {
    this.resume();
    this.clean();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt,true);
    if (this.unwritten) {this.unwritten=null;return this.afterAbsent();}
    if (this.idle()) return this.load();
  },
  onHide() {
    this.rev++;
    this.setData({sheet:null,loading:false,...(!this.data.printing?{busy:false}:{})});
  },
  onUnload() {
    this.rev++;
    this.disposed=true;
    this.clean();
    this.pages=this.plan=this.savedReceipt=null;
  },
  clean() {removeFile(this.path);this.path='';},
  async onPullDownRefresh() {
    try {if (this.ready()) await this.load();}
    finally {wx.stopPullDownRefresh();}
  },
  ready() {return this.idle() && !this.data.loading && !this.data.printing;},
  onLoadAgain() {
    if (!this.alive() || this.data.saving) return;
    if (!this.readPending()) return this.load();
  },
  async load(notice='') {
    if (!this.ready()) return;
    const revision=++this.rev;
    const {id,index,retryFile}=this.data;
    const prior=this.plan;
    this.plan=this.pages=null;
    this.setData({...blank(),loading:true,error:'',notice});
    try {
      if (!ticket.isId(id)) throw Error('销售单编号无效，请回原单核对');
      const result=await sales.ticketPreview(id);
      if (!this.alive() || this.rev!==revision) return;
      const changed=!!prior && prior.reviewVersion!==result.reviewVersion;
      this.setData({retryFile:retryFile && !changed,
        notice:notice || (changed?'退款情况已更新，请核对最新小票。':retryFile?'已登记，可继续生成原小票。':'')});
      this.plan=result;
      this.compose(changed?0:index);
    } catch (error) {
      if (this.alive() && this.rev===revision) this.setData({error:error.message||'小票加载失败'});
    } finally {if (this.alive() && this.rev===revision) this.setData({loading:false});}
  },
  compose(index=0) {
    const {width,dpi,brand}=this.data;
    const plan=this.plan;
    if (!plan || !this.alive()) return;
    const summary={qty:plan.items.length,amount:plan.netAmount,time:plan.soldAt,method:plan.payMethod,
      barcode:plan.barcode,refundCount:plan.refundCount,refund:plan.refundAmount,tail:plan.no.slice(-8)};
    try {
      this.pages=preview(plan,width,brand.name,dpi);
      const count=this.pages.length;
      const choices=this.pages.map((s,i)=>'第 '+(i+1)+' 页 · '+(!s.first?'汇总':s.first+' 至 '+s.last+' 台'));
      this.setData({summary,count,choices,error:''});
      this.select(Math.min(index,count-1));
    } catch (e) {
      this.pages=null;
      this.setData({summary,sheet:null,count:0,error:e.message||'小票排版失败'});
    }
  },
  select(index) {
    if (!this.pages?.[index] || !this.alive()) return;
    try {
      this.setData({index,sheet:this.data.privacy?null:previewPage(this.pages[index])});
    } catch (e) {
      this.setData({sheet:null,error:e.message||'当前页预览失败'});
    }
  },
  onPage(e) {
    if (!this.ready()) return;
    const index=Number(e.currentTarget.dataset.index??e.detail.value);
    if (!Number.isInteger(index) || !this.pages?.[index]) return;
    this.select(index);
    wx.pageScrollTo({selector:'#paper',duration:120});
  },
  onSetting(e) {
    if (!this.ready() || !this.plan) return;
    const {key,value}=e.currentTarget.dataset;
    const choice=Number(value);
    if (!(key==='width'?this.data.widths:key==='dpi'?this.data.densities:[]).includes(choice) ||
        this.data[key]===choice) return;
    const first=this.pages?.[this.data.index]?.first||1;
    this.setData({[key]:choice,notice:'',retryFile:false});
    this.submittedKey='';
    this.compose();
    const index=this.pages?.findIndex(p=>p.first<=first && p.last>=first);
    if (index>0) this.select(index);
  },
  onPrivacy() {
    if (!this.ready()) return;
    this.togglePrivacy();
    this.select(this.data.index);
  },
  onPrint() {
    if (!this.ready() || !this.data.sheet?.src || !this.plan || this.data.privacy) return;
    return this.confirmExport();
  },
  async confirmExport() {
    const rev=this.rev;
    const {id,width,dpi,count,retryFile}=this.data;
    const {reviewVersion,refundCount}=this.plan;
    this.setData({busy:true,error:''});
    const {confirmed,reason}=await confirmSensitive({
      title:'导出销售小票',confirmText:retryFile?'继续生成':'导出',needReason:true,
      content:'顾客联共 '+count+' 页，'+width+' 毫米，'+dpi+' DPI。含成交与退款金额。'+
        (retryFile?'将先核对原登记，不重复登记。':'本次导出会记录到操作日志。')
    });
    if (!this.alive() || this.rev!==rev) return;
    this.setData({busy:false});
    if (!confirmed || !this.ready() || this.data.privacy) return;
    if (retryFile) return this.recover();
    return this.persist('ticket',id,({requestKey})=>{
      this.submittedKey=requestKey;
      return sales.ticket(id,{requestKey,width,dpi,confirmed,reason,reviewVersion,refundCount});
    });
  },
  onResolve() {
    const row=this.data.pending;
    if (!row || this.data.saving || !this.alive()) return;
    if (row.id!==this.data.id) return this.$go(ROUTES.SALES_TICKET,{id:row.id});
    this.submittedKey=row.requestKey;
    return operation.onResolve.call(this);
  },
  afterAbsent() {return this.load('原导出未登记，核对后可重新导出。');},
  protect() {this.setData({sheet:null});},
  onWriteError(error) {
    if ([404,409].includes(Number(error.code)) && this.alive()) {
      this.submittedKey='';
      this.setData({saving:false,retryFile:false});
      return this.load('原单已变化，请重新核对。');
    }
  },
  async recover() {
    const rev=this.rev;
    this.setData({busy:true});
    try {
      const result=await sales.checkTicket({operation:'ticket',requestKey:this.submittedKey});
      if (!this.alive() || this.rev!==rev) return;
      if (result.operation!=='ticket' || !valid(result,this.data)) throw Error('未能确认原登记，请重新核对');
      return this.showReceipt(result);
    } catch (error) {
      if (this.alive() && rev===this.rev) this.setData({error:error.message||'原导出核对失败'});
    } finally {if (this.alive() && rev===this.rev && !this.data.printing) this.setData({busy:false});}
  },
  showReceipt(receipt,recovered=false) {
    this.savedReceipt=null;
    this.setData({pending:null,pendingIssue:'',busy:false,saving:false,error:'',width:receipt.width,dpi:receipt.dpi});
    if (receipt.outdated) {
      this.submittedKey='';
      this.setData({retryFile:false});
      return this.load('已登记。因退款更新或登记超过 15 分钟，需核对新预览后另行导出。');
    }
    this.plan=receipt.plan;
    this.compose(recovered?0:this.data.index);
    this.setData({retryFile:true,notice:'已登记，15 分钟内可继续生成原小票。'});
    if (recovered || this.data.privacy || !this.data.sheet) return;
    return this.generate();
  },
  async generate() {
    const rev=this.rev;
    const changed=()=>!this.alive() || this.rev!==rev || this.data.privacy;
    this.setData({printing:true,busy:true,progress:0});
    let path;
    try {
      path=await writeTicket(this.pages,{shouldStop:changed,onProgress:n=>{
        if (!changed()) this.setData({progress:n});
      }});
      if (changed()) return removeFile(path);
      // 长单绘制期间可能新增退款。打开文档前再次验权和核对销售快照。
      const latest=await sales.ticketPreview(this.data.id);
      if (changed()) return removeFile(path);
      if (latest.reviewVersion!==this.plan.reviewVersion) {
        removeFile(path);
        this.plan=latest;
        this.submittedKey='';
        this.compose();
        this.setData({retryFile:false,notice:'生成期间退款有更新，已停止打开旧小票。请核对新金额。'});
        top();
        return;
      }
      this.clean();
      this.path=path;
      await new Promise((resolve,reject)=>wx.openDocument({
        filePath:path,fileType:'pdf',showMenu:true,success:resolve,fail:reject
      }));
      if (this.__authOk && !this.disposed) this.setData({retryFile:false,notice:'已打开 PDF。再次导出将重新登记。'});
    } catch (e) {
      removeFile(path);
      this.path='';
      if (!changed()) {
        this.setData({error:e.message||'无法打开小票，请检查本机空间后重试'});
        top();
      }
    } finally {
      if (this.__authOk && !this.disposed) {
        this.setData({busy:false,printing:false});
        if (this.alive() && rev!==this.rev && !this.data.sheet) this.load();
      }
    }
  }
});
