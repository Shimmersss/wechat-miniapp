const {createPage}=require('../../../utils/page');
const {inventory}=require('../../../api/index');
const {PERM}=require('../../../constants/roles');
const {can}=require('../../../utils/permission');
const {ROUTES}=require('../../../utils/router');
const {confirmSensitive}=require('../../../utils/confirm');
const events=require('../../../utils/events');
const {print,validPrint}=require('../../../utils/label-pending');
const {base,operationPage}=require('../operation-page');
const {writeLabelsPdf,BATCH_LIMIT}=require('./label-pdf');
const {mergeLabelTemplate}=require('./label-template-config');
const {options,inspect,draw,priceSummary}=require('./label-view');

const operation=operationPage(print);
const remove=path=>{
  if (!path) return;
  try { wx.getFileSystemManager().unlink({filePath:path,fail:()=>{}}); } catch (_) {}
};
const empty=()=>({sheet:null,report:null,version:0,prices:'',index:0,expanded:false,retryFile:false});
const top=()=>wx.pageScrollTo({scrollTop:0,duration:160});

createPage({
  ...operation,
  requireStaff:true,permission:PERM.LABEL_PRINT,
  data:{
    ...base(),...empty(),allowed:false,canEdit:false,loading:false,dpi:203,densities:[203,300],
    progress:0,printing:false,count:0,limit:BATCH_LIMIT,notice:''
  },
  onLoad(query) {
    this.rev=0;
    const allowed=can(this.data.user,PERM.INVENTORY_VIEW);
    this.setData({allowed,canEdit:this.data.user?.role==='boss'});
    if (!allowed) return;
    const stack=getCurrentPages();
    const fromList=query.batch==='1' && stack[stack.length-2]?.labelSelection?.();
    this.ids=(fromList || (query.id?[query.id]:[])).slice(0,BATCH_LIMIT);
    this.offPick=events.on('label:units-selected',ids=>{
      const stack=getCurrentPages();
      if (stack[stack.length-2]!==this || !this.waiting || !this.__authOk || !Array.isArray(ids)) return;
      this.additions=ids;
    });
    this.offStyle=events.on('label-template:changed',()=>{this.changed=true;});
  },
  onShow() {
    if (!this.data.allowed) return;
    this.resume();
    this.waiting=false;
    if (this.paper) { remove(this.paper);this.paper=''; }
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt,true);
    if (this.unwritten) { this.unwritten=null;return this.afterAbsent(); }
    if (this.data.pending || this.data.pendingIssue) return;
    if (!this.idle()) {
      if (this.plan && this.data.printing) this.select(this.data.index);
      return;
    }
    const added=this.additions || [];
    const changed=this.changed;
    this.additions=null;
    this.changed=false;
    if (added.length) {
      this.ids=[...new Set([...this.ids,...added])].slice(0,BATCH_LIMIT);
      return this.refresh(this.data.count);
    }
    if (changed || !this.plan) return this.refresh(this.data.index,changed?'已重新读取全店标签样式':'');
    this.select(this.data.index);
  },
  onHide() {
    this.rev++;
    this.setData({sheet:null,loading:false,...(!this.data.printing?{busy:false}:{})});
  },
  onUnload() {
    this.rev++;
    this.disposed=true;
    this.offPick?.();
    this.offStyle?.();
    remove(this.paper);
    this.plan=null;
    this.savedReceipt=null;
  },
  async onPullDownRefresh() {
    try { if (this.ready()) await this.refresh(this.data.index); }
    finally { wx.stopPullDownRefresh(); }
  },
  ready() {return this.data.allowed && this.idle() && !this.data.loading;},
  inventoryExclusions() {return this.ids.slice();},
  onAdd() {
    if (!this.ready() || this.ids.length>=BATCH_LIMIT) return;
    this.waiting=true;
    this.$go(ROUTES.INVENTORY,{pick:'label'});
  },
  onEditTemplate() {
    if (!this.ready() || !this.data.canEdit) return;
    const unitId=this.ids[this.data.index];
    this.$go(ROUTES.LABEL_TEMPLATE,unitId?{unitId}:{});
  },
  async refresh(index=0,notice='',expanded=false) {
    const rev=++this.rev;
    this.plan=null;
    this.submittedKey='';
    this.setData({...empty(),expanded,notice,count:this.ids.length,loading:!!this.ids.length,error:''});
    if (!this.ids.length) return;
    try {
      const plan=await inventory.previewLabels(this.ids);
      if (!this.alive() || rev!==this.rev) return;
      if (plan.labels?.length!==this.ids.length || plan.labels.some((item,i)=>item.unitId!==this.ids[i]))
        throw Error('预览顺序与所选设备不一致，请重新读取');
      this.present(plan,index);
    } catch (error) {
      if (this.alive() && rev===this.rev) this.setData({error:error.message || '标签预览失败'});
    } finally { if (this.alive() && rev===this.rev) this.setData({loading:false}); }
  },
  onRetry() {
    if (this.data.pendingIssue) this.readPending();
    if (this.ready()) return this.refresh(this.data.index);
  },
  present(plan,index) {
    this.plan=plan;
    const config=mergeLabelTemplate(plan.config);
    const report=inspect(plan.labels,config,this.data.brand.name,options(this,plan));
    this.setData({report,version:plan.version,count:plan.labels.length,prices:priceSummary(config)});
    this.select(Math.min(index,plan.labels.length-1));
  },
  select(index) {
    if (!Number.isInteger(index) || !this.plan?.labels[index]) return;
    this.setData({index,sheet:draw(this.plan,index,this)});
  },
  onSelect(e) {
    if (!this.ready()) return;
    this.select(Number(e.currentTarget.dataset.index));
    if (e.currentTarget.dataset.jump) top();
  },
  onPrivacy() {
    if (!this.ready()) return;
    this.togglePrivacy();
    this.select(this.data.index);
  },
  onDpi(e) {
    const dpi=Number(e.currentTarget.dataset.dpi);
    if (!this.ready() || !this.plan || ![203,300].includes(dpi) || dpi===this.data.dpi) return;
    this.setData({dpi,retryFile:false,notice:'',error:''});
    this.present(this.plan,this.data.index);
  },
  onExpand() { if (this.ready()) this.setData({expanded:!this.data.expanded}); },
  onPosition(e) {
    if (!this.ready() || !this.plan) return;
    const from=Number(e.currentTarget.dataset.index),to=Number(e.detail.value);
    if (to===from || !this.ids[from] || !this.ids[to]) return;
    this.ids.splice(to,0,this.ids.splice(from,1)[0]);
    return this.refresh(to,'已移至第 '+(to+1)+' 张，请核对输出顺序',true);
  },
  onRemove(e) {
    const index=Number(e.currentTarget.dataset.index);
    if (!this.ready() || !this.ids[index]) return;
    this.ids.splice(index,1);
    return this.refresh(Math.max(0,this.data.index-(index<this.data.index?1:0)),'',true);
  },
  onClear() {
    if (!this.ready()) return;
    this.ids=[];
    this.refresh();
    this.onAdd();
  },
  async onPrint() {
    const {sheet,report,dpi,privacy,prices,count,retryFile}=this.data;
    if (!this.ready() || !sheet?.src || !report || privacy || report.errors) return;
    const rev=this.rev;
    const {reviewVersion}=this.plan;
    const note=(report.warnings?report.warnings+' 张有文字截短。':'')+
      (report.imeis?report.imeis+' 张含完整 IMEI。':'')+'请妥善保管 PDF。';
    this.setData({busy:true,error:''});
    const {confirmed,reason}=await confirmSensitive({
      title:'导出设备标签',needReason:true,confirmText:retryFile?'继续生成':'导出',
      content:(retryFile?'核对原登记后继续生成，不会重复登记。':'将按顺序导出 ')+count+' 张，'+dpi+' DPI，'+prices+'。'+note
    });
    if (!this.alive() || rev!==this.rev) return;
    this.setData({busy:false});
    if (!confirmed || !this.ready() || this.data.privacy) return;
    if (retryFile) return this.recoverFile();
    return this.persist('print','',({requestKey})=>{
      this.submittedKey=requestKey;
      return inventory.exportLabels({unitIds:this.ids,reviewVersion,dpi,requestKey,confirmed,reason});
    });
  },
  onResolve() {
    if (this.data.pending && !this.data.saving) this.submittedKey=this.data.pending.requestKey;
    return operation.onResolve.call(this);
  },
  afterAbsent() {
    return this.refresh(this.data.index,'原导出未登记，核对后可重新导出');
  },
  onWriteError(error) {
    if ([409,404].includes(Number(error.code)) && this.alive())
      return this.refresh(this.data.index,'标签内容有变化，已停止导出。请重新核对');
  },
  async recoverFile() {
    const rev=this.rev;
    this.setData({busy:true});
    try {
      const result=await inventory.checkLabels({operation:'print',requestKey:this.submittedKey});
      if (!this.alive() || rev!==this.rev) return;
      if (result.state!=='committed' || result.operation!=='print' || !validPrint(result))
        throw Error('未能核对原导出，请稍后重试');
      return this.showReceipt(result);
    } catch(error) {
      if (this.alive() && rev===this.rev) this.setData({error:error.message});
    } finally { if (this.alive() && rev===this.rev && !this.data.printing) this.setData({busy:false}); }
  },
  showReceipt(receipt,recovered=false) {
    this.savedReceipt=null;
    this.ids=receipt.unitIds;
    this.setData({pending:null,pendingIssue:'',error:'',busy:false,saving:false,dpi:receipt.dpi});
    if (receipt.outdated) return this.refresh(0,'原导出已登记，内容已变化或超过 15 分钟。请核对新预览后再导出');
    const index=recovered?0:this.data.index;
    this.present(receipt.plan,index);
    this.setData({retryFile:true,notice:'已登记导出。15 分钟内可按原内容继续生成 PDF'});
    if (recovered || this.data.privacy || this.data.report.errors) return;
    return this.generate(receipt);
  },
  async generate(receipt) {
    const {labels,config,day}=receipt.plan;
    const rev=this.rev;
    const stop=()=>!this.alive() || this.data.privacy || rev!==this.rev;
    this.setData({printing:true,busy:true,progress:0});
    let filePath;
    try {
      filePath=await writeLabelsPdf(labels,this.data.brand.name,mergeLabelTemplate(config),{
        fileName:'设备标签-'+Date.now(),dpi:receipt.dpi,today:day,shouldStop:stop,
        onProgress:n=>{if (!stop() && (n%3===0 || n===labels.length)) this.setData({progress:n});}
      });
      if (stop()) { remove(filePath);return; }
      this.paper=filePath;
      await new Promise((resolve,reject)=>wx.openDocument({filePath,fileType:'pdf',showMenu:true,success:resolve,fail:reject}));
      if (this.__authOk && !this.disposed) this.setData({retryFile:false,notice:'已打开 '+labels.length+' 页 PDF。再次导出将重新登记'});
    } catch(error) {
      remove(filePath);
      this.paper='';
      if (!stop()) this.setData({error:error.message || 'PDF 打开失败，请检查本机存储空间后重试'});
    } finally {
      if (this.__authOk && !this.disposed) this.setData({printing:false,busy:false});
    }
  }
});
