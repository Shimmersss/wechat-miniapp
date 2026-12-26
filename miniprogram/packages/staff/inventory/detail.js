const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { UNIT_STATUS, UNIT_TRANSITIONS, CONDITION_TYPE, CONDITION_TYPE_DEVICE } = require('../../../constants/status');
const { can } = require('../../../utils/permission');
const { confirmSensitive } = require('../../../utils/confirm');
const { validateValues } = require('../../../utils/template');
const events = require('../../../utils/events');
const DESCRIPTION_FIELDS = [
  { key: 'peerDesc', label: '同行描述' },
  { key: 'customerDesc', label: '顾客描述' },
  { key: 'internalNote', label: '内部备注' }
];

createPage({
  requireStaff: true, permission: PERM.INVENTORY_VIEW,
  data: { id: '', detail: null, loading: false, error: '', mutating: false, album: 'public', detailsEditor: null, canEditDetails: false, priceEditor: null, priceConflict: false, recheckEditor: null, busy: 0,
    ledger: [], ledgerPage: 0, ledgerMore: true, ledgerLoading: false, ledgerError: '', canPrice: false, canShare: false, canLabel: false, canRecheck: false, canRepair: false, canRemove: false, canSetWithdrawal: false, canRestock: false,
    priceLabels: { retail: '零售价', wholesale: '批发价', agentBase: '代理底价' },
    docLabels: { inbound: '独立入库', acceptance: '采购验收', recheck: '库存复检', inventory_void: '删除库存设备', inventory_withdrawal: '可售库存调整', restock: '重新入库', loan_void: '删除借还记录' },
    loanTypeLabels: { loan_out: '出借单', borrow_in: '借入单' }, canLoan: false, canLoanOut: false },
  onLot() { if (this.data.detail && this.data.detail.lotId) this.$go(ROUTES.INVENTORY, { lotId: this.data.detail.lotId }); },
  onLoad(query) { this.setData({ id: query.id, statusMap: UNIT_STATUS }); return this.load(); },
  onShow() { if (this.loaded && !this.data.mutating && !this.data.priceEditor && !this.data.recheckEditor && !this.data.detailsEditor) this.load(); },
  onUnload() { this.destroyed = true; },
  onPullDownRefresh() {
    if (this.data.priceEditor || this.data.recheckEditor || this.data.detailsEditor || this.data.mutating) { this.$toast('请先保存或关闭当前编辑'); wx.stopPullDownRefresh(); return; }
    this.load().finally(() => wx.stopPullDownRefresh());
  },
  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const detail = await api.inventory.detail(this.data.id);
      if (this.destroyed) return;
      const sold = detail.status === 'sold' && detail.ownership === 'own';
      const canManageSold = sold && this.data.user?.role === 'boss';
      const canEditDetails = canManageSold && can(this.data.user, PERM.INBOUND)
        || detail.status === 'in_stock' && detail.ownership === 'own'
          && (can(this.data.user, PERM.INBOUND) || (detail.cost !== undefined && can(this.data.user, PERM.PRICE_EDIT)));
      this.setData({ detail, canSetWithdrawal: typeof detail.withdrawalCycle === 'string', canManageSold: canManageSold && typeof detail.soldArchiveToken === 'string', canEditDetails, canPrice: can(this.data.user, PERM.PRICE_EDIT), canShare: can(this.data.user, PERM.SHARE), canLabel: can(this.data.user, PERM.LABEL_PRINT),
        canRemove: this.data.user?.role === 'boss' && (detail.availableActions || []).includes('void'),
        canRepair: can(this.data.user, PERM.REPAIR_HANDLE) && detail.status === 'in_stock' && detail.ownership !== 'borrowed',
        canLoan: can(this.data.user, PERM.LOAN_MANAGE),
        canLoanOut: can(this.data.user, PERM.LOAN_MANAGE) && (UNIT_TRANSITIONS[detail.status] || {}).loaned_out === 'loan_out' && detail.ownership !== 'borrowed' && !detail.loan,
        canSell: can(this.data.user, PERM.SALES_CREATE) && (UNIT_TRANSITIONS[detail.status] || {}).sold === 'sales_order' && detail.ownership !== 'borrowed',
        canRestock: can(this.data.user, PERM.INBOUND) && detail.ownership === 'own'
          && (UNIT_TRANSITIONS[detail.status] || {}).in_stock === 'restock' && typeof detail.restockToken === 'string',
        canRecheck: can(this.data.user, PERM.ACCEPTANCE) && (detail.availableActions || []).includes('recheck') });
      this.loaded = true; await this.loadLedger(true);
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message }); }
    finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  async loadLedger(reset) {
    if (this.data.ledgerLoading) return;
    const page = reset ? 1 : this.data.ledgerPage + 1;
    this.setData({ ledgerLoading: true, ledgerError: '' });
    try {
      const res = await api.inventory.ledger(this.data.id, { page, pageSize: 20 });
      if (this.destroyed) return;
      const ledger = reset ? res.list : this.data.ledger.concat(res.list);
      this.setData({ ledger, ledgerPage: page, ledgerMore: ledger.length < res.total });
    } catch (e) { if (!this.destroyed) this.setData({ ledgerError: e.message }); }
    finally { if (!this.destroyed) this.setData({ ledgerLoading: false }); }
  },
  onMoreLedger() { return this.loadLedger(false); },
  onRetryLedger() { return this.loadLedger(true); },
  onAlbum(e) { this.setData({ album: e.currentTarget.dataset.value }); },
  async onPreview(e) {
    const { file, url } = e.currentTarget.dataset;
    try { const current = file ? (await api.file.detail(file)).url : url; if (current) wx.previewImage({ current, urls: [current] }); }
    catch (error) { this.$toast(error.message); }
  },
  onLabel() { if (this.data.canLabel) this.$go(ROUTES.INVENTORY_LABEL, { id: this.data.id }); },
  async onSoldArchive() {
    const { id, detail, canManageSold, loading, mutating, detailsEditor } = this.data;
    if (!canManageSold || loading || mutating || detailsEditor) return;
    const archived = !detail.soldArchived;
    const title = archived ? '确认归档已售设备' : '确认恢复已售设备';
    this.setData({ mutating: true });
    try {
      const confirmation = await confirmSensitive({
        title,
        content: archived ? '设备将移出库存和已售列表，成交、退款和流水继续保留。'
          : '设备将恢复到已售列表，状态仍为已售。',
        needReason: true,
        confirmText: archived ? '归档' : '恢复'
      });
      if (!confirmation.confirmed || this.destroyed) return;
      await api.inventory.setSoldArchive(id, { archived, cycle: detail.soldArchiveToken, reason: confirmation.reason });
      events.emit('inventory:changed', { id });
      if (!this.destroyed) {
        this.$toast(archived ? '已归档' : '已恢复', 'success');
        await this.load();
      }
    } catch (error) {
      if (!this.destroyed && [404, 409].includes(Number(error.code))) await this.load();
    } finally {
      if (!this.destroyed) this.setData({ mutating: false });
    }
  },
  async onSetWithdrawal() {
    const { id, detail, canSetWithdrawal, loading, mutating, priceEditor, recheckEditor, detailsEditor } = this.data;
    if (!canSetWithdrawal || loading || mutating || priceEditor || recheckEditor || detailsEditor) return;
    const withdrawn = detail.status === 'in_stock';
    this.setData({ mutating: true });
    try {
      const confirmation = await confirmSensitive({
        title: withdrawn ? '确认移出可售库存' : '确认恢复可售库存',
        content: withdrawn ? '设备将从收银选机和店铺下架，销售、退款和盘点记录仍会保留。'
          : '设备可重新用于收银。店铺展示和转发可在详情中重新开启。',
        needReason: true,
        confirmText: withdrawn ? '移出' : '恢复'
      });
      if (!confirmation.confirmed || this.destroyed) return;
      await api.inventory.setWithdrawal(id, { withdrawn, cycle: detail.withdrawalCycle, reason: confirmation.reason });
      events.emit('inventory:changed', { id });
      if (!this.destroyed) {
        this.$toast(withdrawn ? '已移出可售库存' : '已恢复可售库存', 'success');
        await this.load();
      }
    } catch (error) {
      if (!this.destroyed && [404, 409].includes(Number(error.code))) await this.load();
    } finally {
      if (!this.destroyed) this.setData({ mutating: false });
    }
  },
  async onRemove() {
    const { id, detail, canRemove, loading, mutating, priceEditor, recheckEditor, detailsEditor } = this.data;
    if (!canRemove || this.data.user?.role !== 'boss' || loading || mutating || priceEditor || recheckEditor || detailsEditor) return;
    this.setData({ mutating: true });
    try {
      const confirmation = await confirmSensitive({
        title: '确认删除库存设备',
        content: (detail.name || '这台设备') + '将从库存删除并释放原串码，原流水与盘点记录仍会保留。',
        needReason: true,
        confirmText: '删除'
      });
      if (!confirmation.confirmed || this.destroyed) return;
      await api.inventory.remove(id, { reason: confirmation.reason });
      events.emit('inventory:changed', { id });
      if (this.destroyed) return;
      this.setData({ detail: null, canRemove: false });
      this.$toast('设备已删除', 'success');
      wx.navigateBack({ fail: () => wx.redirectTo({ url: ROUTES.INVENTORY }) });
    } catch (error) {
      if (!this.destroyed && [404, 409].includes(Number(error.code))) await this.load();
    } finally {
      if (!this.destroyed) this.setData({ mutating: false });
    }
  },
  onRepair() { if(this.data.canRepair&&!this.data.mutating)this.$go(ROUTES.REPAIR_EDIT,{unitId:this.data.id}); },
  /** 借还入口：在库自有设备可发起出借；在借还单中的设备跳到对应单据（归还、复检后完结在单据里办理） */
  onLoanOut() { if (this.data.canLoanOut && !this.data.mutating) this.$go(ROUTES.LOAN_EDIT, { type: 'loan_out', unitId: this.data.id }); },
  onOpenLoan() { if (this.data.detail.loan) this.$go(ROUTES.LOAN_DETAIL, { id: this.data.detail.loan.id }); },
  onSell() { if (this.data.canSell && !this.data.mutating) this.$go(ROUTES.POS, { unitId: this.data.id }); },
  async onRestock() {
    const { id, detail, canRestock, mutating, loading, detailsEditor, priceEditor, recheckEditor } = this.data;
    if (!canRestock || mutating || loading || detailsEditor || priceEditor || recheckEditor) return;
    this.setData({ mutating: true });
    try {
      const { confirmed, reason } = await confirmSensitive({
        title: '确认重新入库',
        content: '请确认设备已收回。设备将恢复为在库可售，原销售记录保留。如需退款，请先在原销售单办理。',
        needReason: true
      });
      if (!confirmed || this.destroyed) return;
      await api.inventory.restock(id, { reason, restockToken: detail.restockToken });
      events.emit('inventory:changed', { id });
      if (this.destroyed) return;
      this.setData({ canRestock: false });
      await this.load();
      if (!this.destroyed) this.$toast('设备已重新入库', 'success');
    } catch (error) {
      if (!this.destroyed && [404, 409].includes(Number(error.code))) await this.load();
    } finally {
      if (!this.destroyed) this.setData({ mutating: false });
    }
  },
  onShare() { if (this.data.canShare && this.data.detail.status === 'in_stock') this.$go(ROUTES.SHARE, { unitId: this.data.id }); },
  async onOpenDetails() {
    if (this.data.mutating || this.data.loading || !this.data.canEditDetails
      || this.data.detailsEditor || this.data.priceEditor || this.data.recheckEditor) return;
    this.setData({ mutating: true });
    try {
      const form = await api.inventory.editForm(this.data.id);
      const descriptionFields = DESCRIPTION_FIELDS.filter(field => form[field.key] !== undefined);
      const conditionOptions = this.data.detail.category === 'phone' ? CONDITION_TYPE : CONDITION_TYPE_DEVICE;
      this.setData({
        detailsEditor: { ...form, descriptionFields, conditionOptions, changes: {}, dirty: [], conflict: false, attributes: { ...form.values } }
      });
    } catch (error) { this.$toast(error.message); }
    finally { this.setData({ mutating: false }); }
  },
  onDetailsValue(e) {
    const { detailsEditor, mutating } = this.data;
    if (mutating || !detailsEditor || detailsEditor.conflict) return;
    const { key, value } = e.currentTarget.dataset;
    this.setData({ ['detailsEditor.changes.' + key]: value === undefined ? e.detail.value : value });
  },
  onDetailsAttribute(e) {
    const { detailsEditor, mutating } = this.data;
    if (mutating || !detailsEditor || detailsEditor.conflict) return;
    const { key, value } = e.detail;
    this.setData({
      ['detailsEditor.attributes.' + key]: value,
      'detailsEditor.dirty': [...new Set([...detailsEditor.dirty, key])]
    });
  },
  onCloseDetails() { if (!this.data.mutating) this.setData({ detailsEditor: null }); },
  async onSaveDetails() {
    const { detailsEditor: editor, mutating } = this.data;
    if (mutating || !editor || editor.conflict) return;
    const changes = Object.fromEntries(Object.entries(editor.changes)
      .filter(([key, value]) => key === 'cost' || value !== editor[key]));
    if ('cost' in changes) {
      if (!/^\d{1,12}(\.\d{1,2})?$/.test(String(changes.cost).trim())) return this.$toast('成本须为非负金额，最多两位小数');
      if (Number(changes.cost) === Number(editor.cost)) delete changes.cost;
    }
    const fields = editor.fields.filter(field => editor.dirty.includes(field.key)
      && editor.attributes[field.key] !== editor.values[field.key]);
    const error = validateValues(fields, editor.attributes);
    if (error) return this.$toast(error);
    if (fields.length) changes.attributes = Object.fromEntries(fields.map(field => [field.key, editor.attributes[field.key]]));
    if (!Object.keys(changes).length) return this.$toast('设备资料未修改');
    this.setData({ mutating: true });
    try {
      const confirm = await confirmSensitive({
        title: '确认修改库存设备资料',
        content: '将记录修改前后的内容。修改成本会使尚未提交的旧报价失效。',
        needReason: true
      });
      if (!confirm.confirmed || this.destroyed) return;
      const { id } = await api.inventory.updateDetails(this.data.id,
        { ...changes, editVersion: editor.editVersion, reason: confirm.reason });
      events.emit('inventory:changed', { id });
      if (this.destroyed) return;
      this.setData({ detailsEditor: null });
      this.$toast('设备资料已保存', 'success');
      await this.load();
    } catch (error) {
      if (Number(error.code) === 409) this.setData({ 'detailsEditor.conflict': true });
      this.$toast(error.message);
    } finally { if (!this.destroyed) this.setData({ mutating: false }); }
  },
  onEditPrice() {
    if (this.data.mutating || this.data.recheckEditor || this.data.detailsEditor || !this.data.canPrice || this.data.detail.status !== 'in_stock') return;
    const values = {}, keys = ['retail', 'wholesale', 'agentBase'].filter(key => this.data.detail[key] !== undefined);
    keys.forEach(key => { values[key] = String(this.data.detail[key]); });
    this.setData({ priceEditor: { values, keys, priceVersion: this.data.detail.priceVersion }, priceConflict: false });
  },
  onPriceInput(e) { if (!this.data.mutating && !this.data.priceConflict) this.setData({ ['priceEditor.values.' + e.currentTarget.dataset.field]: e.detail.value }); },
  onClosePrice() { if (!this.data.mutating) this.setData({ priceEditor: null, priceConflict: false }); },
  async onSavePrice() {
    if (this.data.mutating || !this.data.priceEditor || this.data.priceConflict) return;
    const draft = this.data.priceEditor;
    if (draft.keys.some(key => !/^\d+(\.\d{1,2})?$/.test(String(draft.values[key])))) return this.$toast('价格须为非负金额，最多两位小数');
    const changed = draft.keys.filter(key => Number(draft.values[key]) !== Number(this.data.detail[key]));
    if (!changed.length) return this.$toast('价格未修改');
    const prices = Object.fromEntries(changed.map(key => [key, draft.values[key]]));
    this.setData({ mutating: true });
    try {
      const confirm = await confirmSensitive({ title: '确认修改单机价格', content: '填写改价原因，将记录原价与新价', needReason: true });
      if (!confirm.confirmed) return;
      const detail = await api.inventory.updatePrice(this.data.id, { ...prices, priceVersion: draft.priceVersion, reason: confirm.reason });
      this.setData({ detail: { ...this.data.detail, ...detail }, priceEditor: null, priceConflict: false }); events.emit('inventory:changed', { id: detail.id });
    } catch (e) { if (Number(e.code) === 409) this.setData({ priceConflict: true }); this.$toast(e.message); }
    finally { this.setData({ mutating: false }); }
  },
  async onRefreshPrice() { this.onClosePrice(); return this.load(); },
  async onFlag(e) {
    if (this.data.mutating || !this.data.canShare) return;
    const field = e.currentTarget.dataset.field, previous = { ...this.data.detail.flags };
    this.setData({ mutating: true });
    try {
      const flags = await api.inventory.updateShareFlags(this.data.id, { [field]: e.detail.value });
      this.setData({ 'detail.flags': flags }); events.emit('inventory:changed', { id: this.data.id });
    } catch (error) { this.setData({ 'detail.flags': previous }); this.$toast(error.message); }
    finally { this.setData({ mutating: false }); }
  },
  async onOpenRecheck() {
    if (this.data.mutating || !this.data.canRecheck || this.data.priceEditor || this.data.detailsEditor) return;
    this.setData({ mutating: true });
    try { const form = await api.inventory.recheckForm(this.data.id); this.setData({ recheckEditor: { ...form, dirty: [], result: '', conflict: false } }); }
    catch (e) { this.$toast(e.message); } finally { this.setData({ mutating: false }); }
  },
  onRecheckResult(e) { if (!this.data.mutating && !this.data.busy) this.setData({ 'recheckEditor.result': e.currentTarget.dataset.value }); },
  onRecheckField(e) {
    if (this.data.mutating || !this.data.recheckEditor) return;
    const dirty = [...new Set(this.data.recheckEditor.dirty.concat(e.detail.key))];
    this.setData({ ['recheckEditor.values.' + e.detail.key]: e.detail.value, 'recheckEditor.dirty': dirty });
  },
  onFieldBusy(e) { this.setData({ busy: Math.max(0, this.data.busy + (e.detail.busy ? 1 : -1)) }); },
  onCloseRecheck() { if (!this.data.mutating && !this.data.busy) this.setData({ recheckEditor: null }); },
  async onSaveRecheck() {
    const editor = this.data.recheckEditor;
    if (this.data.mutating || this.data.busy || !editor || editor.conflict) return;
    if (!['pass', 'fail'].includes(editor.result)) return this.$toast('请选择复检结论');
    const error = validateValues(editor.fields.filter(f => editor.dirty.includes(f.key)), editor.values);
    if (error) return this.$toast(error);
    const attributes = Object.fromEntries(editor.dirty.map(key => [key, editor.values[key]]));
    this.setData({ mutating: true });
    try {
      const confirmation = await confirmSensitive({ title: editor.result === 'pass' ? '确认复检通过' : '登记复检未通过', content: '填写复检说明，将保留检查记录与库存流水', needReason: true });
      if (!confirmation.confirmed) return;
      const detail = await api.inventory.recheck(this.data.id, { result: editor.result, attributes, inspectionVersion: editor.inspectionVersion, reason: confirmation.reason });
      // 复检会改变状态：重新加载完整详情，按新状态重算可售/出借/送修入口与借还单卡片
      this.setData({ detail, recheckEditor: null });
      await this.load(); events.emit('inventory:changed', { id: detail.id });
    } catch (e) { if (Number(e.code) === 409) this.setData({ 'recheckEditor.conflict': true }); this.$toast(e.message); }
    finally { this.setData({ mutating: false }); }
  }
});
