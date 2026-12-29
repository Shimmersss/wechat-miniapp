const api=require('../../../api/index');
const network=require('../../../utils/network');
const {readTicket}=require('../sales/ticket-code');
const {scan}=require('../../../utils/scan');
const {confirmSensitive}=require('../../../utils/confirm');
const {ROUTES}=require('../../../utils/router');
const {line,revalidate,availability,previousTotal,codesFrom,merge}=require('./cart');
const {shortNo}=require('../../../utils/agent-order');
const {KIND_LABELS}=require('../../../constants/customer-requests');
const {slotText}=require('../../../utils/customer-request');

const choose={
  onPick() {
    if (this.data.cart.length>=100) return this.$toast('每单最多 100 台');
    if (this.idle() && this.data.canPick) this.$go(ROUTES.INVENTORY,{pick:'pos'});
  },
  inventoryExclusions() {return this.data.cart.map(unit=>unit.id);},
  async loadReferral(id) {
    if (!this.idle() || this.data.referral || this.data.cart.length) return;
    this.setData({loading:true,error:'',referralFailed:''});
    try {
      const referral=await api.customerRequest.detail(id);
      if (!this.active()) return;
      if (referral.id!==id || !referral.canStartSale || !(referral.unitId || referral.pickAtCounter))
        throw new Error('意向暂时不能开单，请回顾客跟进核对');
      const agent=referral.kind==='order';
      const unit=referral.unitId?await api.sales.lookup(referral.unitId,agent?id:undefined):null;
      if (!this.active()) return;
      if (unit && unit.id!==referral.unitId) throw new Error('意向设备不一致，请返回重新核对');
      const source={kind:referral.kind,unitId:unit?.id||'',pickAtCounter:!unit,label:KIND_LABELS[referral.kind],
        appointment:referral.date?[referral.date,slotText(referral.timeSlot)].join(' · '):'',
        message:!unit && referral.content?referral.content.trim():'',
        shortNo:shortNo(id),phoneTail:referral.phone?.slice(-4)||''};
      this.setData({customerRequestId:id,referral:source,customer:referral.name||'',phone:referral.phone||'',
        cart:unit?[line(unit,agent?{channel:'agent'}:{})]:[]});
      this.protectOrder();
      if (unit) await this.requote();
    } catch (e) {
      if (this.active()) this.setData({error:e.message,referralFailed:id});
    } finally {if (this.active()) this.setData({loading:false});}
  },
  onReloadReferral() {return this.loadReferral(this.data.referralFailed);},
  async addUnits(source) {
    if (!this.idle()) return;
    const ids=[...new Set(source.map(id=>String(id).trim().toLowerCase()).filter(Boolean))];
    if (!ids.length) return this.setData({error:'当前选择已经失效，请重新选择设备'});
    if (ids.length>100) return this.setData({error:'每单最多选 100 台设备'});
    // 选机页已把清单交出。未读到库存前，只在当前收银页内存保存编号，不进本机存储。
    this.waitingSelection=ids;
    this.setData({retryCount:ids.length,error:'',warning:'',scanReport:null});
    this.protectOrder();
    return this.readSelection();
  },
  async readSelection() {
    const ids=this.waitingSelection;
    if (!ids || !this.idle(true) || this.data.offline || this.__needsVerification) return;
    const epoch=network.epoch();
    this.setData({loading:true,error:''});
    try {
      const {list}=await api.sales.candidates(ids);
      if (!this.active() || this.waitingSelection!==ids || network.changed(epoch)) return;
      const found=new Map(list.map(item=>[item.id,item]));
      this.waitingSelection=null;
      return await this.receive(ids.map((id,i)=>({position:i+1,unit:found.get(id),
        state:found.has(id)?'matched':'unavailable'})));
    } catch (e) {
      if (this.active()) this.setData({error:e.message||'暂时无法读取库存'});
    } finally {if (this.active()) this.setData({loading:false});}
  },
  onRetrySelection() {
    if (this.__visible && !this.readPending()) return this.readSelection();
  },
  async onDiscardSelection() {
    if (!this.idle(true) || !this.waitingSelection) return;
    const stamp=this.viewSeq;
    this.setData({saving:true});
    try {
      const {confirmed}=await confirmSensitive({title:'放弃本次选机？',confirmText:'放弃',
        content:'将清除待读取的 '+this.data.retryCount+' 台。已加入收银单的设备不受影响。'});
      if (!confirmed || !this.current(stamp)) return;
      this.waitingSelection=null;
      this.setData({retryCount:0,error:''});
      this.protectOrder();
      if (!this.data.cart.length && !this.data.referral) this.loadRecent();
    } finally {if (this.active()) this.setData({saving:false});}
  },
  onManual() {
    if (!this.idle()) return;
    if (this.data.cart.length===100) return this.$toast('每单最多 100 台');
    this.setData({panel:'manual',manualError:'',code:''});
  },
  onCodes(e) {if (this.idle()) this.setData({code:e.detail.value,manualError:''});},
  onPaste() {
    if (!this.idle() || this.data.panel!=='manual') return;
    const generation=this.viewSeq;
    wx.getClipboardData({
      success:({data})=>{
        if (!this.idle() || this.data.panel!=='manual' || this.viewSeq!==generation) return;
        if (data.length>6500) return this.setData({manualError:'输入太长，请分批粘贴'});
        this.setData({code:data,manualError:''});
      },
      fail:()=>{if (this.active()) this.$toast('请在输入框内长按粘贴');}
    });
  },
  async onScan() {
    if (!this.idle()) return;
    if (this.data.cart.length===100) return this.$toast('每单最多 100 台');
    this.setData({scanning:true});
    try {
      const value=await scan();
      if (!this.active()) return;
      this.setData({scanning:false});
      // 相机可能先于 onShow 或断线后的身份核验结束。暂存一次，只在核验通过后消费。
      this.cameraResult={value};
      return this.consumeScan();
    } catch (e) {
      if (this.active() && !/cancel/i.test(e.errMsg||'')) {
        this.setData({panel:'manual',manualError:'扫码未完成，可重新扫码或手动输入'});
      }
    } finally {if (this.active() && this.data.scanning) this.setData({scanning:false});}
  },
  consumeScan() {
    if (!this.cameraResult || !this.__visible || !this.idle() || this.__needsVerification || this.data.sessionState) return;
    const {value}=this.cameraResult;
    this.cameraResult=null;
    const id=readTicket(value);
    if (id) return this.$go(ROUTES.SALES_DETAIL,{id});
    return this.identify(value);
  },
  onAdd() {return this.identify(this.data.code);},
  async identify(raw) {
    if (!this.idle()) return;
    this.setCartData({loading:true,manualError:'',warning:'',scanReport:null,error:''});
    try {
      const codes=codesFrom(raw);
      const {list}=await api.sales.scan(codes);
      if (!this.active()) return;
      if (list.length!==codes.length) throw new Error('识别结果不完整，请重试');
      await this.receive(list);
    } catch (e) {
      if (this.active()) this.setData({panel:'manual',manualError:e.message||'读取失败，请重新输入'});
    } finally {if (this.active()) this.setData({loading:false});}
  },
  async receive(rows) {
    const {cart,added,rejected}=merge(this.data.cart,rows);
    const patch={onlyBlocked:false,code:'',panel:'',messageOpen:false,manualError:'',retryCount:0,
      scanReport:rejected.length?{added,rejected}:null,expandedReport:false,filter:'',matches:null,found:0};
    const task=added?this.requote({cart,patch}):this.setCartData(patch);
    this.protectOrder();
    if (this.__visible) this.jumpToTop();
    if (added && !rejected.length && this.__visible) this.$toast('已加入 '+added+' 台');
    return task;
  },
  onReport() {this.setData({expandedReport:!this.data.expandedReport});},
  onDismissReport() {this.setData({scanReport:null});},
  onOnlyBlocked() {
    if (!this.idle() || !this.data.blockedCount) return;
    this.onClearFilter();
    this.setData({onlyBlocked:!this.data.onlyBlocked});
    this.jumpToTop();
  },
  onRemove(e) {
    const {id}=e.currentTarget.dataset;
    if (!this.idle() || !id || id===this.data.referral?.unitId) return;
    const cart=this.data.cart.filter(u=>u.id!==id);
    if (cart.length!==this.data.cart.length) return this.afterRemoval(cart);
  },
  async onDropBlocked() {
    const {cart,onlyBlocked,referral}=this.data;
    if (!this.idle() || !onlyBlocked || this.data.quoting || this.data.offline) return;
    const kept=cart.filter(u=>!u.unavailable || u.id===referral?.unitId);
    const removed=cart.length-kept.length;
    if (removed<2 || !kept.length) return;
    const stamp=this.viewSeq,epoch=network.epoch();
    this.setData({saving:true});
    try {
      const {confirmed}=await confirmSensitive({title:'移除 '+removed+' 台不可售设备？',confirmText:'移出本单',
        content:'按刚才的库存核对结果，只从收银单移除不可售的'+(referral?.unitId?'补选':'')+'设备。保留其余 '+kept.length+' 台，不会办理出库。'});
      if (!confirmed || !this.current(stamp) || network.changed(epoch) || this.readPending()) return;
      await this.afterRemoval(kept);
      this.jumpToTop();
    } finally {if (this.active()) this.setData({saving:false});}
  },
  afterRemoval(cart) {
    if (!cart.length && !this.data.referral) return this.reset();
    const state=availability(cart,this.data.referral?.unitId,this.data.onlyBlocked);
    this.onClearFilter();
    this.setData({cart,...state,panel:'',edit:null,scanReport:null,error:'',
      warning:state.blockedCount?'还有 '+state.blockedCount+' 台不可售，请移除标记设备或回原意向核实。':''});
    this.protectOrder();
    if (!state.blockedCount) return this.requote();
  },
  onRefresh() { return this.refreshPrices(false); },
  async refreshPrices(atCheckout) {
    if (this.data.offline || !this.idle() || !this.data.cart.length) return;
    this.revision++;
    const original=this.data.cart;
    this.rememberQuote();
    const epoch=network.epoch();
    this.onClearFilter();
    this.setCartData({loading:true,quoting:false,quote:null,total:null,priorTotal:null,stage:atCheckout?'pay':'pick',panel:'',edit:null,
      showLines:false,showUpdates:false,warning:'',error:''});
    try {
      const regular=original.filter(u=>u.channel!=='agent').map(u=>u.id);
      const agent=original.find(u=>u.channel==='agent');
      const [{list},locked]=await Promise.all([
        regular.length?api.sales.candidates(regular):{list:[]},
        agent?api.sales.lookup(agent.id,this.data.customerRequestId):null
      ]);
      if (!this.active() || network.changed(epoch)) return;
      if (locked) list.push(locked);
      const {cart,warning,stale,reset}=revalidate(original,list);
      const prior=previousTotal(this.interruptedQuote,cart);
      const blocked=cart.some(unit=>unit.unavailable);
      if (blocked) {
        this.setData({cart,...availability(cart,this.data.referral?.unitId,cart.length>=6),warning,stage:'pick'});
      } else {
        // 候选与核价两次读取都完成后再替换原单。任一环节中断，原核价和改价仍可用于下一次核对。
        await this.requote({cart,refreshing:true});
        if (!this.active() || network.changed(epoch)) return;
        if (this.data.quote) {
          const count=this.data.quote.repriced;
          // 已列出的变价不再重复提醒，另有清除手工改价等情况时保留提示。
          const onlyUpdates=count>0 && !reset && stale===count;
          const notice=onlyUpdates?'':warning||'已重新核价，请确认实际到账金额。';
          this.setCartData({
            priorTotal:count?prior:null,
            warning:atCheckout?notice:warning,
            showUpdates:atCheckout && count>0 && count<=3
          });
        }
      }
    } catch (e) {
      if (this.active() && !network.changed(epoch)) this.setData({error:e.message||'无法核对设备状态，请重试'});
    } finally {
      if (this.active()) {
        this.setData({loading:false});
        if (atCheckout) this.jumpToTop();
      }
    }
  }
};
module.exports={choose};
