const { createPage } = require('../../../utils/page');
const { ROUTES, redirect } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { isPhone } = require('../../../utils/validate');
const { scan } = require('../../../utils/scan');
const api = require('../../../api/index');
const events = require('../../../utils/events');
const { base, common, codeOf, device } = require('./common');
const { incoming } = require('./editor');
const { photos, references } = require('./photos');

const today = () => new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const presets = day => [0,1,3,7,14,30].map(n => ({
  label:n === 0 ? '今天' : n === 1 ? '明天' : n + ' 天后',
  day:new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10)
}));

createPage({
  requireStaff: true, permission: PERM.LOAN_MANAGE,
  data: {
    ...base(), step:0, steps:['设备','交接','核对'], type:'loan_out', outgoing:true, forbidden:false,
    items:[], editor:null, code:'', manual:false, index:-1, photos:[],
    form:{counterparty:'',phone:'',dueAt:'',reason:'',remark:''}, today:'', days:[], reasons:[], review:null
  },
  ...common, ...incoming, ...photos,
  onLoad(query = {}) {
    const outgoing = query.type !== 'borrow_in';
    const type = outgoing ? 'loan_out' : 'borrow_in';
    const forbidden = outgoing && !can(this.data.user,PERM.INVENTORY_VIEW);
    this.devices = [];
    this.setData({type,outgoing,forbidden,today:today(),days:presets(today()),
      reasons:outgoing ? ['同行调货','顾客试用','送展样机','临时备用'] : ['临时调货','展示样机','维修备用','借用测试']});
    wx.setNavigationBarTitle?.({title:outgoing?'出借设备':'登记借入'});
    if (query.unitId && outgoing) this.pickedIds = [query.unitId];
    const parent = () => {
      const pages = getCurrentPages();
      return this.__authOk && pages[pages.length-2] === this;
    };
    this.offUnits = events.on('loan:units-selected',ids => {
      if (parent() && this.picking && outgoing && !this.data.saving) this.pickedIds = ids;
    });
    this.offModel = events.on('loan:model-selected',model => {
      if (parent() && this.picking && !outgoing && !this.data.saving) this.pickedModel = model;
    });
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt);
    if (this.unwritten) {
      this.unwritten = null;
      return this.afterAbsent();
    }
    if (!this.idle() || this.data.forbidden) return;
    const ids = this.pickedIds, model = this.pickedModel;
    this.pickedIds = this.pickedModel = null;
    this.picking = false;
    if (ids?.length) return this.addUnits({unitIds:ids});
    if (model) return this.chooseModel(model);
  },
  onUnload() {
    this.disposed = true;
    this.devices = [];
    this.offUnits?.();
    this.offModel?.();
  },
  top() { wx.pageScrollTo({scrollTop:0,duration:0}); },
  protect() {
    if (!this.alive()) return;
    const { items, editor, form, photos:files, pending } = this.data;
    if (!pending && (items.length || editor || files.length || Object.values(form).some(Boolean)))
      wx.enableAlertBeforeUnload?.({ message:'尚有未提交的交接信息，离开后不再保留。' });
    else wx.disableAlertBeforeUnload?.();
  },
  warn(error) {
    const message = error?.message || '暂时无法核对，请重试';
    this.setData({error:message});
    this.$toast(message);
  },
  inventoryExclusions() { return this.data.items.map(x=>x.unitId); },
  onPickUnits() {
    if (!this.idle() || !this.data.outgoing || this.data.items.length >= 50) return;
    this.picking = true;
    this.$go(ROUTES.INVENTORY,{pick:'loan'});
  },
  onCode(e) { if (this.idle()) this.setData({code:e.detail.value,error:''}); },
  onManual() { if (this.idle()) this.setData({manual:!this.data.manual}); },
  onAddCode() {
    if (!this.idle()) return;
    const codes = this.data.code.split(/[\n\r,，;；]+/).map(codeOf).filter(Boolean);
    if (!codes.length) return this.$toast('请输入完整串码或标签');
    return this.addUnits({codes});
  },
  async onScanUnit() {
    if (!this.idle()) return;
    this.setData({scanning:true});
    try {
      const code = codeOf(await scan());
      if (!this.__authOk || this.disposed) return;
      this.setData({scanning:false});
      if (code) return this.addUnits({codes:[code]});
      this.$toast('未识别设备标签');
    } catch (error) {
      if (this.alive() && !String(error.errMsg).includes('cancel')) this.$toast('无法扫码，可输入完整串码');
    } finally { if (this.__authOk && !this.disposed) this.setData({scanning:false}); }
  },
  async addUnits(spec) {
    if (!this.idle() || !this.data.outgoing) return;
    const existing = this.inventoryExclusions();
    if (existing.length + (spec.codes || spec.unitIds).length > 50) return this.warn(Error('每单最多 50 台设备'));
    this.setData({busy:true,error:''});
    try {
      const {list} = await api.loan.verify({type:'loan_out',...spec});
      if (!this.alive()) return;
      if (list.some(x=>existing.includes(x.unitId))) throw Error('清单已有这台设备，请先移除重复项');
      this.setData({items:this.data.items.concat(list.map(device)),code:'',manual:false});
      this.protect();
      this.$toast('已加入 ' + list.length + ' 台','success');
    } catch (error) { if (this.alive()) this.warn(error); }
    finally { if (this.__authOk && !this.disposed) this.setData({busy:false}); }
  },
  onRemove(e) {
    if (!this.idle() || this.data.step !== 0) return;
    const index = Number(e.currentTarget.dataset.index);
    if (!this.data.outgoing) this.devices.splice(index,1);
    this.setData({items:this.data.items.filter((_,i)=>i!==index),error:'',review:null});
    this.protect();
  },
  onInput(e) {
    if (!this.idle() || this.data.step !== 1) return;
    const { key, value } = e.currentTarget.dataset;
    this.setData({['form.' + key]:value || e.detail.value, error:'', review:null});
    this.protect();
  },
  plan() {
    return this.data.outgoing ? {type:'loan_out',unitIds:this.inventoryExclusions()} : {type:'borrow_in',devices:this.devices};
  },
  onPrevious() {
    if (!this.idle()) return;
    this.setData({step:Math.max(0,this.data.step-1),error:'',review:null});
    this.top();
  },
  async onNext() {
    if (!this.idle()) return;
    if (!this.data.items.length) return this.warn(Error('请先添加交接设备'));
    if (this.data.step === 0) {
      this.setData({step:1,error:''});
      this.top();
      return;
    }
    if (this.data.step !== 1) return;
    const form = this.data.form;
    this.setData({busy:true,error:''});
    try {
      if (!form.counterparty.trim()) throw Error('请填写对方姓名或商户名');
      if (!isPhone(form.phone)) throw Error('请填写有效的 11 位联系电话');
      if (!form.dueAt) throw Error('请选择预计归还日');
      if (!form.reason.trim()) throw Error('请选择用途或填写交接说明');
      const preview = await api.loan.verify(this.plan());
      if (!this.alive()) return;
      this.setData({today:preview.today,days:presets(preview.today)});
      if (form.dueAt < preview.today) throw Error('预计归还日不能早于今天');
      this.setData({items:preview.list.map(device),step:2,review:{
        version:preview.handoverVersion,phone:form.phone.slice(0,3)+' **** '+form.phone.slice(-4)
      }});
      this.top();
    } catch (error) { if (this.alive()) this.warn(error); }
    finally { if (this.__authOk && !this.disposed) this.setData({busy:false}); }
  },
  onEditItems() {
    if (!this.idle()) return;
    this.setData({step:0,review:null,error:''});
    this.top();
  },
  onSubmit() {
    if (!this.idle() || this.data.step !== 2 || !this.data.review) return;
    const payload = {...this.plan(),...this.data.form,photos:references(this.data.photos),handoverVersion:this.data.review.version};
    return this.persist('create','',request=>api.loan.create({...payload,...request}));
  },
  onWriteError(error) {
    if ([400,409].includes(Number(error.code))) {
      this.setData({review:null,step:1});
      this.top();
    }
    this.protect();
  },
  afterAbsent() {
    this.setData({step:this.data.items.length ? 1 : 0,review:null});
    this.protect();
  },
  afterReceipt(receipt) {
    wx.disableAlertBeforeUnload?.();
    this.devices = [];
    if (receipt.deleted) return redirect(ROUTES.LOANS);
    return redirect(ROUTES.LOAN_DETAIL,{id:receipt.id});
  }
});
