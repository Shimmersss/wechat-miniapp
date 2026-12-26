const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { isPhone, isImei, normalizeSerial, serialError, firstError, showFieldError } = require('../../../utils/validate');
const media = require('../../../utils/media');
const { scan, scanSerial, unitCode } = require('../../../utils/scan');
const events = require('../../../utils/events');
const { supportsRam } = require('../../../utils/template');
let sequence = 0;
// 型号所属分类决定登记方式：手机 IMEI；非手机登记序列号（借入必须有，用于归还核对）
const blankDevice = () => ({ key: 'd' + Date.now() + '_' + ++sequence, model: null, identifierMode: 'imei', imei1: '', imei2: '', serialNo: '', ram: '', ramOptions: [], condition: '', description: '' });

/**
 * 新建借还单：出借 = 本店在库自有设备 → 出借中（不计销售）；借入 = 外部货权登记为借入在库，不可售。
 * 首期不收押金、逾期费和损坏赔偿（框架文档 十三.3）。提交结果未知时锁定原内容，用同一 requestKey 重试防重复。
 */
createPage({
  requireStaff: true,
  permission: PERM.LOAN_MANAGE,
  data: {
    form: { type: 'loan_out', counterparty: '', phone: '', dueAt: '', reason: '', remark: '', photos: [] },
    units: [], devices: [blankDevice()], code: '', today: '',
    loading: false, uploading: false, saving: false, pending: null, result: null, error: ''
  },

  onLoad(query = {}) {
    this.setData({ today: new Date(Date.now() + 28800000).toISOString().slice(0, 10), 'form.type': query.type === 'borrow_in' ? 'borrow_in' : 'loan_out' });
    // 库存详情“出借给同行”带入设备
    if (query.unitId && query.type !== 'borrow_in') this.addUnits([query.unitId]);
    this.offUnits = events.on('loan:units-selected', ids => {
      const pages = getCurrentPages();
      if (pages[pages.length - 2] === this) this.addUnits(ids);
    });
    this.offModel = events.on('loan:model-selected', (model) => this.selectModel(model));
  },
  async selectModel(model) {
    const index = this.modelRow;
    if (index === undefined || !this.data.devices[index]) return;
    this.modelRow = undefined;
    const prefix = `devices[${index}]`;
    this.setData({
      [prefix + '.model']: { id: model.id, name: model.name },
      [prefix + '.identifierMode']: model.identifierMode || 'imei',
      [prefix + '.ram']: '',
      [prefix + '.ramOptions']: [],
      error: '',
    });
    if (!supportsRam(model.category)) return;
    this.setData({ loading: true });
    try {
      const template = await api.template.modelForm(model.id);
      if (this.destroyed) return;
      const field = template.fields.find(f => f.key === 'ram');
      if (field?.options?.length) this.setData({ [prefix + '.ramOptions']: ['未填写', ...field.options] });
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message }); }
    finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  onUnload() { this.destroyed = true; if (this.offUnits) this.offUnits(); if (this.offModel) this.offModel(); },
  locked() { return this.data.loading || this.data.uploading || this.data.saving || !!this.data.pending || !!this.data.result; },

  onRamPick(e) {
    if (this.locked()) return;
    const index = Number(e.currentTarget.dataset.index);
    const ram = Number(e.detail.value) ? this.data.devices[index].ramOptions[Number(e.detail.value)] : '';
    this.setData({ [`devices[${index}].ram`]: ram });
  },
  onType(e) { if (!this.locked()) this.setData({ 'form.type': e.currentTarget.dataset.type, error: '' }); },
  onInput(e) { if (!this.locked()) this.setData({ ['form.' + e.currentTarget.dataset.field]: e.detail.value }); },
  onCode(e) { if (!this.locked()) this.setData({ code: e.detail.value }); },

  /** 出借：从库存多选，或扫码 / 输入设备编号、完整 IMEI */
  onPickUnits() {
    if (this.locked()) return;
    if (this.data.units.length >= 50) return this.$toast('每单最多 50 台');
    this.$go(ROUTES.INVENTORY, { pick: 'loan' });
  },
  inventoryExclusions() { return this.data.units.map(unit => unit.id); },
  async onScanUnit() { if (this.locked()) return; try { this.setData({ code: unitCode(await scan()) }); return this.onAddCode(); } catch (_) {} },
  async onAddCode() {
    const code = this.data.code.trim();
    if (this.locked() || !code) return code ? undefined : this.$toast('请扫码或输入设备编号 / 完整 IMEI');
    this.setData({ loading: true, error: '' });
    try {
      const res = await api.inventory.list({ keyword: code, status: 'in_stock', page: 1, pageSize: 2 });
      if (res.list.length !== 1) throw new Error('未找到唯一的在库可售设备，请核对编号');
      this.setData({ code: '' });
      this.merge([res.list[0]], []);
    } catch (e) { this.setData({ error: e.message }); }
    finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  async addUnits(ids) {
    if (this.locked() || !ids || !ids.length) return;
    this.setData({ loading: true, error: '' });
    try {
      const { list } = await api.loan.candidates(ids);
      if (this.destroyed) return;
      const missed = ids.length - list.length;
      this.merge(list, missed ? ['有 ' + missed + ' 台已不可出借，请核对设备'] : []);
    } catch (e) {
      if (!this.destroyed) this.setData({ error: e.message });
    } finally {
      if (!this.destroyed) this.setData({ loading: false });
    }
  },
  merge(found, failed) {
    const units = this.data.units.slice(), errors = failed.slice();
    for (const u of found) {
      if (u.status !== 'in_stock' || u.ownership === 'borrowed') { errors.push(u.name + '：仅在库自有设备可出借'); continue; }
      if (!units.some((x) => x.id === u.id)) units.push({ id: u.id, name: u.name, storage: u.storage, ram: u.ram,
        color: u.color, imeiMasked: u.imeiMasked, serialMasked: u.serialMasked, identifierMode: u.identifierMode });
    }
    if (units.length > 50) { errors.push('每单最多 50 台'); units.length = 50; }
    this.setData({ units, error: errors.join('；') });
  },
  onRemoveUnit(e) { if (!this.locked()) this.setData({ units: this.data.units.filter((u) => u.id !== e.currentTarget.dataset.id) }); },

  /** 借入：逐台登记外部设备（型号必须来自型号库，IMEI1 必填） */
  onAddDevice() { if (!this.locked() && this.data.devices.length < 50) this.setData({ devices: this.data.devices.concat(blankDevice()) }); },
  onRemoveDevice(e) { if (!this.locked() && this.data.devices.length > 1) this.setData({ devices: this.data.devices.filter((d, i) => i !== Number(e.currentTarget.dataset.index)) }); },
  onDeviceInput(e) { if (!this.locked()) { const { index, field } = e.currentTarget.dataset; this.setData({ [`devices[${index}].${field}`]: e.detail.value }); } },
  onChooseModel(e) { if (this.locked()) return; this.modelRow = Number(e.currentTarget.dataset.index); this.$go(ROUTES.TEMPLATES, { select: '1', from: 'loan' }); },
  async onScanImei(e) {
    if (this.locked()) return;
    const index = Number(e.currentTarget.dataset.index);
    const serial = e.currentTarget.dataset.field === 'serialNo';
    try { this.setData({ [`devices[${index}].${serial ? 'serialNo' : 'imei1'}`]: serial ? (await scanSerial()).serialNo : unitCode(await scan()) }); } catch (_) {}
  },

  async onPhotos() {
    if (this.locked() || this.data.form.photos.length >= 9) return;
    this.setData({ uploading: true, error: '' });
    try {
      const files = await media.pickAndUpload({ count: 9 - this.data.form.photos.length, scope: 'internal', purpose: 'loan_handover' });
      if (!this.destroyed) this.setData({ 'form.photos': this.data.form.photos.concat(files) });
    } catch (e) { if (!/cancel/.test(e.errMsg || '')) this.setData({ error: e.message || e.errMsg || '照片未完成上传' }); }
    finally { if (!this.destroyed) this.setData({ uploading: false }); }
  },
  onRemovePhoto(e) { if (!this.locked()) this.setData({ 'form.photos': this.data.form.photos.filter((p, i) => i !== Number(e.currentTarget.dataset.index)) }); },

  check() {
    const f = this.data.form;
    const error = firstError([
      ['counterparty', value => !value.trim() && '请填写对方（同行 / 门店）'],
      ['phone', value => !isPhone(value) && '请填写 11 位联系电话'],
      ['dueAt', value => !value && '请选择应归还日期'],
      ['reason', value => !value.trim() && '请填写交接说明'],
    ], f);
    if (error) return error;
    if (f.type === 'loan_out') return this.data.units.length ? null : { field: 'units', message: '请选择要出借的设备' };
    const seen = new Set();
    for (const [i, d] of this.data.devices.entries()) {
      const error = (field, message) => ({ field: 'device-' + i + '-' + field, message });
      if (!d.model) return error('model', '请选择型号');
      if (d.identifierMode !== 'imei') {
        const message = serialError(d.serialNo);
        if (message) return error('serialNo', d.serialNo.trim() ? message : '请填写序列号');
        const key = 'SN:' + d.model.id + ':' + normalizeSerial(d.serialNo);
        if (seen.has(key)) return error('serialNo', '序列号重复');
        seen.add(key);
        continue;
      }
      if (!isImei(d.imei1.trim())) return error('imei1', 'IMEI1 须为 15 位有效串码');
      if (d.imei2.trim() && !isImei(d.imei2.trim())) return error('imei2', 'IMEI2 无效');
      for (const field of ['imei1', 'imei2']) {
        const code = d[field].trim();
        if (!code) continue;
        if (seen.has(code)) return error(field, '串码重复');
        seen.add(code);
      }
    }
    return null;
  },
  onSubmit() {
    if (this.locked()) return;
    if (showFieldError(this, this.check())) return;
    const f = this.data.form;
    const body = {
      requestKey: 'loan_' + Date.now() + '_' + ++sequence + '_' + Math.random().toString(36).slice(2),
      type: f.type, counterparty: f.counterparty.trim(), phone: f.phone.trim(), dueAt: f.dueAt, reason: f.reason.trim(),
      ...(f.remark.trim() ? { remark: f.remark.trim() } : {}),
      photos: f.photos.map((p) => ({ fileId: p.fileId })),
      ...(f.type === 'loan_out'
        ? { unitIds: this.data.units.map((u) => u.id) }
        : { devices: this.data.devices.map((d) => ({ modelId: d.model.id, ...(d.identifierMode !== 'imei' ? { serialNo: normalizeSerial(d.serialNo) } : { imei1: d.imei1.trim(), ...(d.imei2.trim() ? { imei2: d.imei2.trim() } : {}) }), ...(d.ram ? { ram: d.ram } : {}), ...(d.condition.trim() ? { condition: d.condition.trim() } : {}), ...(d.description.trim() ? { description: d.description.trim() } : {}) })) })
    };
    this.setData({ pending: body });
    return this.onRetry();
  },
  async onRetry() {
    if (this.data.saving || !this.data.pending) return;
    this.setData({ saving: true, error: '' });
    try {
      const result = await api.loan.create(this.data.pending);
      if (this.destroyed) return;
      this.setData({ result, pending: null });
      events.emit('inventory:changed', { loanId: result.id });
    } catch (e) {
      if (this.destroyed) return;
      if (Number(e.code) >= 400 && Number(e.code) < 500) this.setData({ pending: null });
      this.setData({ error: e.message });
    } finally { if (!this.destroyed) this.setData({ saving: false }); }
  },
  onDetail() { if (this.data.result) this.$go(ROUTES.LOAN_DETAIL, { id: this.data.result.id }); }
});
