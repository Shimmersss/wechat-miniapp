const api=require('../../../api/index');
const events=require('../../../utils/events');
const network=require('../../../utils/network');
const media=require('../../../utils/media');
const {maskMoney}=require('../../../utils/format');
const {confirmSensitive}=require('../../../utils/confirm');
const submissions=require('../../../utils/sales-pending');
const {cartPatch,reviewPatch,intent,availability}=require('./cart');

// 原生弹窗保持短句。多台单在页面内展开核对，弹窗不拼整单明细及顾客数据。
function receiptSummary(payload,cart,review,referral) {
  const parts=[payload.payMethod+'到账 ¥'+maskMoney(review.total,false,2)+'，共 '+cart.length+' 台。'];
  if (cart.length===1) {
    const {name,spec,tail}=cart[0];
    const model=[name,spec].filter(Boolean).join(' · ').replace(/\s+/g,' ');
    const chars=Array.from(model);
    parts.push((chars.length>25?chars.slice(0,24).join('')+'…':model)+'，编号尾 '+tail+'。');
  }
  if (referral) parts.push('关联'+referral.label+' '+referral.shortNo+'。');
  if (review.changeCount) parts.push(review.changeCount+' 台改价。');
  parts.push('请先核实到账。确认只记账和出库，不会向顾客扣款。');
  return parts.join('\n');
}

const payment={
  rememberQuote() {
    if (this.data.quote) this.interruptedQuote={
      items:this.data.cart.map(({id,channel})=>({id,channel})),total:this.data.total
    };
  },
  onDisconnect() {
    if (this.data.cart.length && !this.data.pending && !this.data.order) {
      this.rememberQuote();
      this.setData({quote:null,total:null,showUpdates:false,priorTotal:null});
    }
  },
  onReconnect() {
    if (this.cameraResult) return this.consumeScan();
    if (this.data.retryCount) return;
    if (this.data.cart.length && !this.data.quote && !this.data.warning && !this.data.pending)
      this.setData({warning:'连接已恢复，请先重新核价。核实到账前勿重复收款。'});
    if (this.idle() && !this.data.cart.length && !this.data.referral && !this.data.referralFailed) return this.loadRecent();
  },
  readPending() {
    try {
      const pending=submissions.read(this.actor,'sale');
      if (pending?.requestKey!==this.data.pending?.requestKey) {
        this.reset({pending});
      }
      if (this.data.pendingIssue) this.setData({pendingIssue:''});
      return !!pending;
    } catch (e) {
      this.setData({pendingIssue:e.message||'无法读取本机核对记录，请检查存储空间'});
      return true;
    }
  },
  onRetryPending() {if (this.active() && !this.data.saving) this.readPending();},
  onInput(e) {
    const {field}=e.currentTarget.dataset;
    if (this.idle() && ['customer','phone','remark'].includes(field))
      this.setData({[field]:e.detail.value});
  },
  onExtras() {
    if (this.idle()) this.setData({extras:!this.data.extras});
  },
  onPayChange(e) {
    if (!this.idle()) return;
    const payIndex=Number(e.currentTarget.dataset.index);
    if (this.data.payMethods[payIndex]) this.setData({payIndex});
  },
  async onReceipts() {
    if (!this.idle() || this.data.receipts.length>=9 || this.data.privacy) return;
    this.setData({uploading:true,error:''});
    try {
      const files=await media.pickAndUpload({count:9-this.data.receipts.length,scope:'internal',purpose:'sales_receipt'});
      if (this.active()) this.setData({receipts:this.data.receipts.concat(files)});
    } catch (e) {
      if (this.active() && !/cancel/.test(e.errMsg||'')) this.setData({error:e.message||'凭证未完成上传'});
    } finally {if (this.active()) this.setData({uploading:false});}
  },
  onPreviewReceipt(e) {
    if (!this.idle() || this.data.privacy) return;
    const urls=this.data.receipts.map(f=>f.url);
    const current=urls[Number(e.currentTarget.dataset.index)];
    if (current) wx.previewImage({current,urls});
  },
  onRemoveReceipt(e) {
    if (!this.idle()) return;
    this.setData({receipts:this.data.receipts.filter((_,i)=>i!==Number(e.currentTarget.dataset.index))});
  },
  async requote({cart=this.data.cart,refreshing=false,patch={}}={}) {
    const revision=++this.revision;
    if (!refreshing) this.interruptedQuote=null;
    const ready=cart.length>0 && !this.data.offline;
    const blocked=ready && cart.some(u=>u.unavailable);
    // 选机或改价与旧报价失效同时生效。重连刷新仍等完整核价通过后才替换原单。
    this.setCartData({...patch,...(refreshing?{}:cartPatch(this.data.cart,cart)),
      quote:null,total:null,quoting:ready && !blocked,priorTotal:null,error:blocked?'请先处理已不可售的设备':''});
    if (!ready || blocked) return;
    const epoch=network.epoch();
    let result={};
    try {
      const quote=await api.sales.checkout(intent({...this.data,cart}));
      if (this.active() && revision===this.revision && !network.changed(epoch)) {
        result={...reviewPatch(this.data.cart,cart,quote),...availability([])};
        this.interruptedQuote=null;
      }
    } catch (e) {
      result={error:e.message||'核价未完成，请重试'};
    } finally {
      if (this.active() && revision===this.revision) this.setCartData({...result,quoting:false});
    }
  },
  onToPay() {
    if (this.data.offline || !this.idle() || !this.data.cart.length || this.data.quoting || this.readPending()) return;
    if (this.data.privacy) return this.$toast('请先显示金额核对');
    if (!this.data.quote) return this.onRefresh();
    const count=this.data.quote.repriced;
    this.setData({stage:'pay',panel:'',error:'',showLines:false,showUpdates:count>0 && count<=3});
    this.jumpToTop();
  },
  onBackToPick() {
    if (!this.idle()) return;
    this.setData({stage:'pick',extras:false});
    this.jumpToTop();
  },
  onLines() {this.setData({showLines:!this.data.showLines,showUpdates:false});},
  onShowUpdates() {
    if (this.data.quote?.repriced) this.setData({showLines:false,showUpdates:!this.data.showUpdates});
  },
  async onCheckout() {
    if (this.data.offline || !this.__visible || !this.idle() || this.data.stage!=='pay' || !this.data.cart.length ||
        this.data.quoting || this.readPending()) return;
    if (this.data.privacy) return this.$toast('请先显示金额核对');
    // 断网、挂单取回或上次核价撤销后，先按当前库存更新设备和报价。此次点击到此为止。
    if (!this.data.quote) return this.refreshPrices(true);
    const {cart,total}=this.data;
    const payload=intent(this.data);
    const epoch=network.epoch();
    const stamp=this.viewSeq;
    this.setData({saving:true,error:''});
    let row;
    try {
      // 顾客、支付方式和附件可能在初次核价后才填写，提交前按完整内容复核。
      const review=await api.sales.checkout(payload);
      if (!this.current(stamp) || network.changed(epoch)) return;
      // setData 的路径补丁会同步改变 this.data.cart，必须先比较本次复核前的逐台金额。
      const patch=reviewPatch(this.data.cart,cart,review);
      if (review.total!==total || review.items.some((r,i)=>r.price!==cart[i].quoted || r.basePrice!==cart[i].base)) {
        this.setData({...patch,warning:'已重新核价，请核对金额后再确认。',showLines:true,showUpdates:false});
        this.jumpToTop();
        return;
      }
      this.setCartData(patch);
      const changed=review.changeCount>0;
      const result=await confirmSensitive({
        title:changed?'确认成交改价与收款':'确认已经收款',
        content:receiptSummary(payload,cart,review,this.data.referral),
        needReason:changed,onlineOnly:true,confirmText:'已到账'
      });
      if (!result.confirmed || network.changed(epoch) || !this.current(stamp) || this.data.privacy || this.readPending()) return;
      row=submissions.begin(this.actor,'sale');
      const order=await api.sales.create({...payload,requestKey:row.requestKey,
        reviewVersion:review.reviewVersion,paymentConfirmed:true,confirmed:true,
        ...(changed?{priceReason:result.reason}:{})});
      if (!order?.id) throw new Error('没有收到销售单编号');
      submissions.finish(this.actor,row);
      this.complete(order);
    } catch (e) {
      if (row && submissions.rejected(e)) submissions.finish(this.actor,row);
      if (this.active() && !this.readPending()) {
        this.rememberQuote();
        this.setData({error:e.message||'请重新核对',quote:null,total:null,priorTotal:null});
      }
      if (this.__visible) this.jumpToTop();
    } finally {if (this.active()) this.setData({saving:false});}
  },
  complete(order,reconciled=false) {
    if (this.active()) {
      this.reset({order,reconciled});
      this.jumpToTop();
    }
    events.emit('inventory:changed',{saleId:order.id});
  },
  async onReconcile() {
    if (this.data.offline || !this.__visible || !this.active() || this.data.saving || !this.data.pending) return;
    const stamp=this.viewSeq;
    this.setData({saving:true,error:''});
    try {
      const result=await submissions.check(this.actor,this.data.pending,api.sales.reconcile,()=>this.current(stamp));
      if (!result || !this.active()) return;
      if (result.state==='committed') return this.complete({...result,id:result.orderId},true);
      this.reset({warning:'本次未入账，原提交已结束。请核对实际收款，再重新开单。'});
    } catch (e) {if (this.active()) this.setData({error:e.message});}
    finally {if (this.active()) this.setData({saving:false});}
  }
};
module.exports={payment};
