const { createPage } = require('../../../utils/page');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { isPhone, isImei } = require('../../../utils/validate');
const { scan } = require('../../../utils/scan');
const { confirmSensitive } = require('../../../utils/confirm');
const events = require('../../../utils/events');
const api = require('../../../api/index');
const { base, common, codeOf, precedent, moveTop } = require('./common');
const { inputs, fields, days, blank, references } = require('./inputs');

const fresh = () => ({ fault:'', expectedAt:'', engineerId:'', ...blank() });
function intake({ kind, unitId, model, phone, customer, identifier }) {
  const code = codeOf(identifier);
  if (kind === 'inventory') {
    if (unitId) return { kind, unitId };
    if (!code) throw Error('请先选择库存设备，或输入完整串码');
    return { kind, identifier:code };
  }
  if (!model.trim()) throw Error('请填写送修设备型号');
  if (!customer.trim()) throw Error('请填写联系人');
  if (!isPhone(phone.trim())) throw Error('请填写 11 位手机号');
  if (code && !/^[A-Z0-9-]{4,80}$/.test(code)) throw Error('请核对完整 IMEI 或序列号');
  if (/^\d{15}$/.test(code) && !isImei(code)) throw Error('IMEI 校验位无效，请核对原机');
  return { kind, model:model.trim(), phone:phone.trim(), identifier:code };
}

createPage({
  requireStaff:true, permission:PERM.REPAIR_HANDLE,
  data:{
    ...base(), ...fields(), step:0, check:null, conflict:null, canPick:false,
    form:{ kind:'external', unitId:'', model:'', phone:'', customer:'', identifier:'', ...fresh() }
  },
  ...common, ...inputs,
  onLoad(query = {}) {
    this.formSeq = 0;
    const canPick = can(this.data.user,PERM.INVENTORY_VIEW);
    this.setData({ canPick, canAssign:can(this.data.user,PERM.REPAIR_ASSIGN) });
    if (query.unitId && canPick) this.pickedId = query.unitId;
    const parent = () => {
      const pages = getCurrentPages();
      return this.__authOk && this.picking && pages[pages.length-2] === this;
    };
    this.offUnit = events.on('repair:units-selected',ids => {
      if (parent() && ids.length === 1) this.pickedId = ids[0];
    });
    this.offModel = events.on('repair:model-selected',model => {
      if (parent()) this.pickedModel = model.name;
    });
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt);
    if (this.unwritten) { this.unwritten=null; return this.afterAbsent(); }
    if (!this.idle()) return;
    this.picking = false;
    if (this.scanReady) { this.scanReady=false; return this.onCheck(); }
    if (this.pickedId) {
      const unitId = this.pickedId;
      this.pickedId = '';
      this.setData({ 'form.kind':'inventory', 'form.unitId':unitId, 'form.identifier':'' });
      return this.onCheck();
    }
    if (this.pickedModel) this.change({ 'form.model':this.pickedModel });
    this.pickedModel = '';
  },
  onUnload() {
    this.disposed = true;
    this.offUnit?.();
    this.offModel?.();
  },
  onInput(e) {
    const key = e.currentTarget.dataset.field;
    if (key === 'identifier' && this.idle()) this.setData({ 'form.unitId':'' });
    if (this.data.conflict) this.setData({ conflict:null });
    inputs.onInput.call(this,e);
  },
  onKind(e) {
    const kind = e.currentTarget.dataset.key;
    if (!this.idle() || kind === this.data.form.kind || !this.data.canPick) return;
    this.setData({ 'form.kind':kind, 'form.unitId':'', 'form.identifier':'', check:null, conflict:null, error:'' });
  },
  onPickUnit() {
    if (!this.idle() || !this.data.canPick) return;
    this.picking = true;
    this.$go(ROUTES.INVENTORY,{ pick:'repair' });
  },
  onPickModel() {
    if (!this.idle() || !this.data.canPick) return;
    this.picking = true;
    this.$go(ROUTES.TEMPLATES,{ select:'1', from:'repair' });
  },
  async onScan() {
    if (!this.idle()) return;
    this.setData({ scanning:true });
    try {
      const code = codeOf(await scan());
      if (!this.__authOk || this.disposed) return;
      if (!code || code.length>80) throw Error('请扫完整设备标签或串码');
      this.setData({ 'form.unitId':'', 'form.identifier':code, conflict:null, edited:true, error:'' });
      this.protect();
      if (this.data.form.kind === 'inventory') this.scanReady = true;
    } catch (err) {
      if (this.alive() && !String(err.errMsg).includes('cancel')) this.setData({ error:err.message || '扫码失败，可手动输入完整串码' });
    } finally {
      if (!this.disposed && this.__authOk) this.setData({ scanning:false });
    }
    if (this.scanReady && this.alive()) { this.scanReady=false; return this.onCheck(); }
  },
  async onCheck() {
    if (!this.idle() || this.data.step) return;
    const { form } = this.data;
    this.setData({ busy:true, error:'', conflict:null });
    try {
      const body = intake(form);
      const result = await api.repair.intake(body);
      if (!this.alive()) return;
      if (!result.eligible) {
        this.setData({ conflict:result, check:null });
        return;
      }
      const source = result.unitId ? { kind:'inventory', unitId:result.unitId } : body;
      const identity = JSON.stringify(source);
      const replace = this.original && this.original !== identity;
      if (replace && (form.photos.length || form.fault || form.engineerId || form.expectedAt)) {
        const { confirmed } = await confirmSensitive({ title:'切换送修设备', content:'将清除上一台的故障记录、照片和分派安排。', confirmText:'切换' });
        if (!confirmed || !this.alive()) return;
      }
      this.original = identity;
      this.checked = source;
      const check = {
        ...result, previous:result.previous && precedent(result.previous),
        specs:[result.ram,result.storage,result.color,result.grade].filter(Boolean).join(' · '),
        phoneTail:source.phone?.slice(-4) || '', tail:result.unitId?.slice(-6).toUpperCase() || ''
      };
      this.setData({ step:1, check, today:result.today, dates:days(result.today), optionsIssue:'',
        ...(replace ? { form:{ ...form, ...fresh() } } : {}) });
      this.protect();
      moveTop();
      return this.loadEngineers();
    } catch (err) {
      if (this.alive()) this.setData({ error:err.message || '暂时无法核验，请重试' });
    } finally { if (!this.disposed && this.__authOk) this.setData({ busy:false }); }
  },
  onBack() {
    if (!this.idle()) return;
    this.formSeq++;
    this.setData({ step:0, error:'', conflict:null, loadingOptions:false });
    moveTop();
  },
  onConflict() {
    const { conflict } = this.data;
    if (!this.idle()) return;
    if (conflict.repairId) this.$go(ROUTES.REPAIR_DETAIL,{id:conflict.repairId});
    else if (conflict.stockId) this.$go(ROUTES.INVENTORY_DETAIL,{id:conflict.stockId});
  },
  async onSubmit() {
    const { check, form, canAssign, loadingOptions, engineers, engineerIndex } = this.data;
    if (!this.idle() || !check?.eligible || this.data.step !== 1 || loadingOptions) return;
    if (!form.fault.trim()) return this.$toast('请填写故障描述');
    if (canAssign && form.engineerId && this.data.optionsIssue) return this.$toast('请重新读取工程师名单');
    if (form.expectedAt && form.expectedAt < check.today) return this.$toast('请重新选择预计完成日期');
    const contact = check.unitId ? '本店库存，接修后退出可售' : form.customer.trim() + ' · 尾号 ' + check.phoneTail;
    const worker = canAssign ? engineers[engineerIndex]?.name || '暂不分派' : '本人负责';
    const data = {
      ...this.checked, ...(!check.unitId ? { customer:form.customer.trim() } : {}), fault:form.fault.trim(),
      expectedAt:form.expectedAt, photos:references(form.photos), intakeVersion:check.intakeVersion,
      ...(canAssign && form.engineerId ? { engineerId:form.engineerId } : {})
    };
    this.setData({ busy:true });
    const { confirmed } = await confirmSensitive({ title:'确认接修', confirmText:'接修',
      content:[check.model,contact,worker + ' · ' + (form.expectedAt || '日期待定')].join('\n') });
    if (!this.__authOk || this.disposed) return;
    this.setData({ busy:false });
    if (!confirmed || !this.alive()) return;
    return this.persist('create','',request=>api.repair.create({ ...data,...request }));
  },
  onWriteError(error) {
    if (Number(error.code) === 409) {
      this.setData({ step:0, check:null });
      moveTop();
    }
  },
  afterAbsent() {
    this.setData({ step:0, check:null, error:'原接修未写入，请重新核验设备。' });
    this.protect();
    moveTop();
  }
});
