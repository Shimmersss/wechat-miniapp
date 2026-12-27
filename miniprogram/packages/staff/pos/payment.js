const api=require('../../../api/index');
const events=require('../../../utils/events');
const network=require('../../../utils/network');
const media=require('../../../utils/media');
const {maskMoney}=require('../../../utils/format');
const {confirmSensitive}=require('../../../utils/confirm');
const submissions=require('../../../utils/sales-pending');
const {applyReview,intent}=require('./cart');

const payment={
  onDisconnect() {
    if (this.data.cart.length && !this.data.pending && !this.data.order) {
      this.setData({quote:null,total:null});
    }
  },
  onReconnect() {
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
  async requote() {
    const revision=++this.revision;
    const {cart}=this.data;
    this.setData({quote:null,total:null,quoting:false,error:''});
    if (!cart.length || this.data.offline) return;
    const epoch=network.epoch();
    if (cart.some(u=>u.unavailable)) return this.setData({error:'请先处理已不可售的设备'});
    this.setData({quoting:true});
    try {
      const quote=await api.sales.checkout(intent(this.data));
      if (this.active() && revision===this.revision && !network.changed(epoch)) this.setData(applyReview(cart,quote));
    } catch (e) {
      if (this.active() && revision===this.revision) this.setData({error:e.message||'核价未完成，请重试'});
    } finally {
      if (this.active() && revision===this.revision) this.setData({quoting:false});
    }
  },
  onToPay() {
    if (this.data.offline || !this.idle() || !this.data.cart.length || this.data.quoting || this.readPending()) return;
    if (this.data.privacy) return this.$toast('请先显示金额核对');
    if (!this.data.quote) return this.onRefresh();
    this.setData({stage:'pay',panel:'',error:'',showLines:false});
    this.jumpToTop();
  },
  onBackToPick() {
    if (!this.idle()) return;
    this.setData({stage:'pick',extras:false});
    this.jumpToTop();
  },
  onLines() {this.setData({showLines:!this.data.showLines});},
  async onCheckout() {
    if (this.data.offline || !this.__visible || !this.idle() || this.data.stage!=='pay' || !this.data.cart.length ||
        this.data.quoting || this.readPending()) return;
    if (this.data.privacy) return this.$toast('请先显示金额核对');
    const {cart,total,quote}=this.data;
    const payload=intent(this.data);
    const epoch=network.epoch();
    const stamp=this.viewSeq;
    this.setData({saving:true,error:''});
    let row;
    try {
      // 顾客、支付方式和附件可能在初次核价后才填写，提交前按完整内容复核。
      const review=await api.sales.checkout(payload);
      if (!this.current(stamp) || network.changed(epoch)) return;
      this.setData(applyReview(cart,review));
      if (!quote || review.total!==total || review.items.some((r,i)=>r.price!==cart[i].quoted || r.basePrice!==cart[i].base)) {
        this.setData({warning:'已重新核价，请核对金额后再确认。',showLines:true});
        this.jumpToTop();
        return;
      }
      const changed=review.changeCount>0;
      const result=await confirmSensitive({
        title:changed?'确认成交改价与收款':'确认已经收款',
        content:payload.payMethod+'到账 ¥'+maskMoney(total,false)+'，共 '+cart.length+' 台。'+
          (this.data.referral?'关联'+this.data.referral.label+' '+this.data.referral.shortNo+'。':'')+
          (changed?review.changeCount+' 台改价，':'')+'确认后记账并扣减库存。请先核实实际到账。',
        needReason:changed,onlineOnly:true,confirmText:'已收款'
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
        this.setData({error:e.message||'请重新核对',quote:null,total:null});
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
