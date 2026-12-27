const {createPage}=require('../../../utils/page');
const {PERM}=require('../../../constants/roles');
const {can}=require('../../../utils/permission');
const {ROUTES}=require('../../../utils/router');
const {confirmSensitive}=require('../../../utils/confirm');
const events=require('../../../utils/events');
const theme=require('../../../utils/theme');
const api=require('../../../api/index');
const {storeTime}=require('../../../utils/format');
const holds=require('./holds');
const {choose}=require('./choose');
const {availability,editLine}=require('./cart');
const {payment}=require('./payment');

const blank=()=>({
  cart:[],...availability([]),retryCount:0,quote:null,total:null,priorTotal:null,payIndex:0,customer:'',phone:'',remark:'',receipts:[],extras:false,
  customerRequestId:'',referral:null,referralFailed:'',messageOpen:false,edit:null,panel:'',stage:'pick',showLines:false,showUpdates:false,
  filter:'',matches:null,found:0,priceOptions:[],code:'',scanReport:null,expandedReport:false,manualError:'',error:'',warning:'',pending:null,pendingIssue:'',
  order:null,reconciled:false,quoting:false,loading:false,scanning:false,uploading:false
});

createPage({
  ...choose,...payment,
  requireStaff:true,permission:PERM.SALES_CREATE,
  data:{
    ...blank(),payMethods:['微信','支付宝','现金','银行卡','分期'],
    saving:false,canPrice:false,canPick:false,dark:false,holds:[],recent:[],recentError:false
  },
  onLoad(query) {
    this.actor=this.data.user;
    this.revision=0;
    this.viewSeq=0;
    this.setData({canPrice:can(this.actor,PERM.PRICE_EDIT),canPick:can(this.actor,PERM.INVENTORY_VIEW)});
    this.offPicked=events.on('pos:units-selected',ids=>{
      const pages=getCurrentPages();
      if (pages[pages.length-2]===this && this.active()) this.addUnits(ids);
    });
    this.offChanges=events.on('inventory:changed',()=>{
      if (!this.__visible && this.active() && this.data.cart.length) this.refreshNeeded=true;
    });
    if (this.readPending()) return;
    if (query.customerRequestId) return this.loadReferral(query.customerRequestId);
    if (query.batch==='1') {
      const pages=getCurrentPages();
      return this.addUnits(pages[pages.length-2]?.saleSelection?.(this.actor.id)||[]);
    }
    if (query.unitIds) {
      let ids=String(query.unitIds);
      try {ids=decodeURIComponent(ids);} catch (_) {}
      return this.addUnits(ids.split(','));
    }
    if (query.scan==='1') return this.onScan();
    if (query.unitId) return this.addUnits([query.unitId]);
  },
  onShow() {
    this.setData({holds:holds.summaries(this.actor),dark:theme.get()==='dark'});
    if (this.data.saving || this.readPending()) return;
    this.protectOrder();
    if (this.cameraResult) return this.consumeScan();
    if (!this.data.retryCount && !this.data.cart.length && !this.data.referral && !this.data.referralFailed && !this.data.loading && !this.data.scanning && !this.data.order) this.loadRecent();
    if (this.data.privacy && this.data.edit) this.onClose();
    if (this.refreshNeeded && this.idle()) {
      this.refreshNeeded=false;
      return this.onRefresh();
    }
  },
  async loadRecent() {
    const turn=this.recentTurn=(this.recentTurn||0)+1;
    try {
      const {list}=await api.sales.register({mode:'orders',sellerId:this.actor.id,page:1,pageSize:3});
      if (!this.active() || this.recentTurn!==turn) return;
      const recent=list.map(({orderId,name,createdAt,soldAt,net,payMethod,quantity,refund})=>({
        orderId,name,time:storeTime(createdAt||soldAt,'MM-DD HH:mm'),net,payMethod,quantity,refund
      }));
      this.setData({recent,recentError:false});
    } catch (_) {
      if (this.active() && this.recentTurn===turn) this.setData({recent:[],recentError:true});
    }
  },
  onRecent(e) {if (!this.data.saving) this.$go(ROUTES.SALES_DETAIL,{id:e.currentTarget.dataset.id});},
  onMessage() {
    if (!this.idle() || this.data.privacy || !this.data.referral?.message) return;
    this.setData({messageOpen:!this.data.messageOpen});
  },
  onHide() {
    this.viewSeq++;
    if (this.data.extras || this.data.messageOpen) this.setData({extras:false,messageOpen:false});
  },
  onUnload() {
    this.viewSeq++;
    this.revision++;
    this.waitingSelection=this.cameraResult=this.interruptedQuote=null;
    this.offPicked?.();
    this.offChanges?.();
  },
  active() {return !!this.__authOk && this.data.user?.id===this.actor.id;},
  current(stamp) {return this.active() && this.__visible && stamp===this.viewSeq;},
  setCartData(patch) {
    // 连续扫码中只有第一台可能需要清空面板、搜索和错误提示。行路径已由 cartPatch 比对。
    const changed={};
    for (const key of Object.keys(patch)) if (this.data[key]!==patch[key]) changed[key]=patch[key];
    if (Object.keys(changed).length) this.setData(changed);
  },
  idle(retry=false) {
    const d=this.data;
    return this.active() && (retry || !d.retryCount) && !d.saving && !d.loading && !d.scanning && !d.uploading && !d.pending && !d.pendingIssue && !d.order;
  },
  jumpToTop() {if (this.__visible) wx.pageScrollTo({scrollTop:0,duration:0});},
  reset(patch={}) {
    this.revision++;
    this.waitingSelection=this.cameraResult=this.interruptedQuote=null;
    this.setData({...blank(),holds:holds.summaries(this.actor),...patch});
    this.protectOrder();
    if (!this.data.cart.length && !this.data.pending && !this.data.order) this.loadRecent();
  },
  onPrivacy() {
    if (this.data.saving || this.data.uploading) return;
    if (this.data.edit) this.onClose();
    this.setData({extras:false,messageOpen:false});
    this.togglePrivacy();
  },
  onClose() {
    if (!this.idle()) return;
    this.setData({panel:'',code:'',manualError:'',edit:null});
  },
  onFilter(e) {
    if (!this.idle() || this.data.onlyBlocked) return;
    const filter=e.detail.value;
    const query=filter.trim().normalize('NFKC').toUpperCase().split(/\s+/);
    if (!query[0]) return this.onClearFilter();
    const matches={};
    for (const item of this.data.cart) {
      const text=[item.name,item.spec,item.tail,item.serialMasked,item.imeiMasked].join(' ').normalize('NFKC').toUpperCase();
      if (query.every(word=>text.includes(word))) matches[item.id]=true;
    }
    this.setData({filter,matches,found:Object.keys(matches).length});
  },
  onClearFilter() {
    if (this.data.filter || this.data.matches) this.setData({filter:'',matches:null,found:0});
  },
  onPriceOptions() {
    if (!this.idle() || this.data.privacy || this.data.quoting) return;
    const {cart}=this.data;
    const priceOptions=['retail','wholesale'].map(channel=>{
      const rows=cart.filter(u=>this.canSwitch(u,channel));
      return {channel,count:rows.length,reset:rows.filter(u=>u.price!=='').length,
        label:channel==='wholesale'?'同行价':'零售价'};
    }).filter(option=>option.count);
    if (!priceOptions.length) return this.$toast('没有可切换的设备');
    this.setData({panel:'channels',priceOptions});
  },
  canSwitch(u,channel) {
    return !u.unavailable && u.channel!=='agent' && u.channel!==channel &&
      (channel==='retail' || channel==='wholesale' && u.wholesale!=null);
  },
  async onAllPrices(e) {
    if (!this.idle() || this.data.privacy || this.data.panel!=='channels') return;
    const choice=this.data.priceOptions.find(option=>option.channel===e.currentTarget.dataset.channel);
    if (!choice) return;
    const stamp=this.viewSeq;
    this.setData({saving:true});
    try {
      const {confirmed}=await confirmSensitive({title:'切换到'+choice.label,
        content:'本单将有 '+choice.count+' 台切换报价。'+(choice.reset?'其中 '+choice.reset+' 台原改价会清除。':'')+
          '库存标价不变。',confirmText:'切换'});
      if (!confirmed || !this.current(stamp)) return;
      const cart=this.data.cart.map(u=>this.canSwitch(u,choice.channel)?editLine(u,choice.channel):u);
      await this.requote({cart,patch:{panel:'',priceOptions:[],filter:'',matches:null,found:0}});
    } finally {if (this.active()) this.setData({saving:false});}
  },
  onEdit(e) {
    if (!this.idle()) return;
    if (this.data.privacy) return this.$toast('请先显示金额核对');
    const item=this.data.cart.find(row=>row.id===e.currentTarget.dataset.id);
    if (!item || item.channel==='agent' || item.unavailable || (!this.data.canPrice && item.wholesale==null)) return;
    this.setData({edit:{...item,issue:''},panel:'price'});
  },
  onChannel(e) {
    const {edit}=this.data;
    const channel=e.currentTarget.dataset.channel;
    if (!this.idle() || !edit || edit.wholesale==null || edit.channel===channel ||
        !['wholesale','retail'].includes(channel)) return;
    this.setData({edit:{...edit,channel,price:'',issue:''}});
  },
  onPrice(e) {
    if (this.idle() && this.data.edit && this.data.canPrice && !this.data.privacy)
      this.setData({'edit.price':e.detail.value,'edit.issue':''});
  },
  onResetPrice() {
    if (this.data.edit && this.idle()) this.setData({'edit.price':'','edit.issue':''});
  },
  onApplyPrice() {
    const {edit,cart}=this.data;
    if (!this.idle() || this.data.privacy || !edit) return;
    const index=cart.findIndex(u=>u.id===edit.id);
    if (index<0 || cart[index].channel==='agent') return;
    const price=this.data.canPrice?edit.price.trim():'';
    if (price!=='' && !/^\d{1,12}(\.\d{1,2})?$/.test(price))
      return this.setData({'edit.issue':'请填写有效成交价，最多两位小数'});
    const next=cart.slice();
    next[index]=editLine(cart[index],edit.channel,price);
    return this.requote({cart:next,patch:{edit:null,panel:''}});
  },
  protectOrder() {
    const {cart,referral,pending,order,retryCount}=this.data;
    const message=retryCount?'这批选机还没读完，离开后需要从库存重新选择。'
      :referral?'离开将丢失本单选机与未提交的更改，原意向仍可在顾客跟进中查看。'
      :'本单还没有提交，离开会丢失选机及出价。需要保留请先挂单。';
    this.$warnOnLeave((retryCount || cart.length) && !pending && !order?message:'');
  },
  async beforeStaffSwitch() {
    const {cart,referral,pending,order}=this.data;
    if (this.data.saving || this.data.uploading || this.data.scanning) return false;
    if (this.data.retryCount) {
      this.$toast('请先重试或放弃这批选机');
      return false;
    }
    if (pending || order || !cart.length) return true;
    if (!this.idle() || this.data.quoting) {
      this.$toast('请稍等，正在核对设备');
      return false;
    }
    if (!referral) return this.holdCart(true);
    const stamp=this.viewSeq;
    this.setData({saving:true});
    try {
      const {confirmed}=await confirmSensitive({title:'离开这笔意向单？',
        content:'当前选机、改价和凭证不会保留。原意向仍在顾客跟进中，离开不会取消意向或释放锁定。',confirmText:'离开'});
      if (!confirmed || !this.current(stamp)) return false;
      this.$warnOnLeave();
      return true;
    } finally {if (this.active()) this.setData({saving:false});}
  },
  onStaffSwitchFailed() {this.protectOrder();},
  onHold() {return this.holdCart(false);},
  async holdCart(leaving) {
    const {cart,total,referral,phone,customer,remark,receipts}=this.data;
    if (!this.idle() || !cart.length || referral) return false;
    const stamp=this.viewSeq;
    this.setData({saving:true});
    try {
      const extras=!!(phone || customer || remark || receipts.length);
      const {confirmed}=await confirmSensitive({title:leaving?'先挂单再切换？':'暂存这 '+cart.length+' 台设备',
        content:'仅本次使用期间保留选机和出价，不占库存。取回时重新核价。'+
          (extras?'已填的顾客资料、备注和凭证会清除。':''),confirmText:leaving?'挂单离开':'挂单'});
      if (!confirmed || !this.current(stamp)) return false;
      holds.save(this.actor,cart,total);
      this.reset();
      this.jumpToTop();
      return true;
    } finally {if (this.active()) this.setData({saving:false});}
  },
  onRestore(e) {
    if (!this.idle() || this.data.referral || this.data.cart.length || this.readPending()) return;
    const cart=holds.take(this.actor,e.currentTarget.dataset.id);
    this.reset(cart?{cart,...availability(cart)}:{error:'这笔挂单已取走，请重新选机'});
    if (cart) return this.onRefresh();
  },
  async onDiscard(e) {
    if (!this.idle() || this.data.referral) return;
    const stamp=this.viewSeq;
    const id=e.currentTarget.dataset.id;
    this.setData({saving:true});
    try {
      const {confirmed}=await confirmSensitive({title:'移除挂单 '+id,content:'将清除本机暂存的选机和出价。',confirmText:'移除'});
      if (confirmed && this.current(stamp)) {
        holds.take(this.actor,id);
        this.setData({holds:holds.summaries(this.actor)});
      }
    } finally {if (this.active()) this.setData({saving:false});}
  },
  onOrder() {if (this.data.order) this.$go(ROUTES.SALES_DETAIL,{id:this.data.order.id});},
  onTicket() {if (this.data.order) this.$go(ROUTES.SALES_TICKET,{id:this.data.order.id});},
  onHistory() {if (!this.data.saving) this.$go(ROUTES.SALES_LIST);},
  onNew() {if (!this.data.saving && !this.readPending()) this.reset();},
  noop() {}
});
