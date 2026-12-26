const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { scan, unitCode } = require('../../../utils/scan');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');
const { confirmSensitive } = require('../../../utils/confirm');
const { maskMoney } = require('../../../utils/format');
const { showFieldError } = require('../../../utils/validate');
const events = require('../../../utils/events');
const media = require('../../../utils/media');
const submissions = require('../../../utils/sales-pending');

const blank = () => ({
  cart: [], total: null, quote: null, code: '', payIndex: 0, customer: '', phone: '', remark: '',
  customerRequestId: '', referral: null, receipts: [], expanded: '', extras: false, manual: false,
  errors: {}, error: '', warning: '', pending: null, order: null, reconciled: false, prices: {}, referralFailed: ''
});

// 选机时只保留收银界面需要的字段，成交金额以服务端核价结果为准。
function line(unit, previous = {}) {
  const { id, name, storage, ram, color, serialMasked, imeiMasked, retail, priceVersion, wholesale } = unit;
  const channel = previous.channel === 'wholesale' && wholesale == null ? 'retail' : previous.channel || 'retail';
  return {
    id, name, spec: [ram, storage, color].filter(Boolean).join(' · '), serialMasked, imeiMasked,
    identifierMode: serialMasked || !imeiMasked ? 'serial' : 'imei',
    retail, priceVersion, channel, ...(wholesale != null ? { wholesale } : {}),
    ...(channel === 'agent' ? { agentPrice: previous.agentPrice } : {}), price: ''
  };
}

createPage({
  requireStaff: true, permission: PERM.SALES_CREATE,
  data: {
    ...blank(), payMethods: ['微信', '支付宝', '现金', '银行卡', '分期'],
    loading: false, saving: false, quoting: false, uploading: false, canPrice: false, canPick: false
  },
  onLoad(query) {
    this.actor = this.data.user;
    this.revision = 0;
    this.setData({ canPrice: can(this.actor, PERM.PRICE_EDIT), canPick: can(this.actor, PERM.INVENTORY_VIEW) });
    this.offPicked = events.on('pos:units-selected', ids => {
      const pages = getCurrentPages();
      if (pages[pages.length - 2] === this) this.addUnits(ids);
    });
    if (this.readPending()) return;
    if (query.customerRequestId) return this.loadReferral(query.customerRequestId);
    if (query.unitIds) {
      let ids = String(query.unitIds);
      try { ids = decodeURIComponent(ids); } catch (_) {}
      return this.addUnits(ids.split(','));
    }
    if (query.scan === '1') return this.onScan();
    if (query.unitId) {
      this.setData({ code: query.unitId });
      return this.onAdd();
    }
  },
  onShow() {
    if (!this.data.saving) this.readPending();
  },
  onUnload() {
    this.destroyed = true;
    this.revision++;
    this.offPicked?.();
  },
  readPending() {
    try {
      const pending = submissions.read(this.actor, 'sale');
      if (pending?.requestKey !== this.data.pending?.requestKey) {
        this.revision++;
        // 其他页面已核对时不再保留原购物单，避免重新提交已经成交的设备。
        this.setData({ ...blank(), pending, quoting: false });
      }
      return !!pending;
    } catch (e) {
      this.setData({ error: e.message || '无法读取本机核对记录，请检查存储空间' });
      return true;
    }
  },
  locked() {
    return this.destroyed || this.data.saving || this.data.loading || this.data.uploading ||
      !!this.data.pending || !!this.data.order || this.data.user?.id !== this.actor.id;
  },
  async loadReferral(id) {
    this.setData({ loading: true, error: '' });
    try {
      const referral = await api.customerRequest.detail(id);
      if (!referral.canStartSale) throw new Error('此意向暂不能开单，请回顾客跟进核对');
      const agent = referral.kind === 'order';
      const unit = await api.sales.lookup(referral.unitId, agent ? id : undefined);
      if (this.destroyed) return;
      const item = line(unit, agent ? { channel: 'agent', agentPrice: referral.agentOrder.sharePrice } : {});
      this.setData({
        customerRequestId: id, referral: { kind: referral.kind, unitId: unit.id },
        customer: referral.name || '', phone: referral.phone || '', cart: [item], extras: true
      });
      await this.requote();
    } catch (e) {
      if (!this.destroyed) this.setData({ error: e.message, referralFailed: id });
    } finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  onReloadReferral() {
    if (this.locked()) return;
    const id = this.data.referralFailed;
    this.setData({ referralFailed: '' });
    return this.loadReferral(id);
  },
  onPick() {
    if (this.data.cart.length >= 100) return this.$toast('每单最多 100 台');
    if (!this.locked() && this.data.canPick) this.$go(ROUTES.INVENTORY, { pick: 'pos' });
  },
  inventoryExclusions() { return this.data.cart.map(unit => unit.id); },
  async addUnits(ids) {
    if (this.locked()) return;
    const cart = this.data.cart;
    const codes = [...new Set(ids.map(id => id.trim()).filter(Boolean))].filter(id => !cart.some(i => i.id === id));
    if (!codes.length) return this.$toast('已在收银单中');
    if (cart.length + codes.length > 100) return this.$toast('每单最多 100 台');
    this.setData({ loading: true, error: '', warning: '' });
    try {
      const { list } = await api.sales.candidates(codes);
      if (this.destroyed) return;
      const missed = codes.length - list.length;
      this.setData({
        cart: cart.concat(list.map(unit => line(unit))), manual: false,
        warning: missed ? '有 ' + missed + ' 台不再可售，未加入本单。请核对台数。' : ''
      });
      if (list.length) await this.requote();
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message }); }
    finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  onToggleManual() { if (!this.locked()) this.setData({ manual: !this.data.manual }); },
  onExtras() { if (!this.locked()) this.setData({ extras: !this.data.extras }); },
  onEdit(e) {
    if (this.locked()) return;
    const id = e.currentTarget.dataset.id;
    this.setData({ expanded: this.data.expanded === id ? '' : id });
  },
  onInput(e) {
    if (!this.locked()) this.setData({ [e.currentTarget.dataset.field]: e.detail.value });
  },
  async onScan() {
    if (this.locked()) return;
    try {
      const code = await scan();
      if (this.locked()) return;
      this.setData({ code });
      return this.onAdd();
    } catch (e) {
      if (!this.destroyed && !/cancel/.test(e.errMsg || '')) this.setData({ manual: true, error: '扫码未完成，请重试或手动输入' });
    }
  },
  async onAdd() {
    if (this.locked()) return;
    if (this.data.cart.length >= 100) return this.$toast('每单最多 100 台');
    const code = unitCode(this.data.code);
    if (!code) return showFieldError(this, { field: 'code', message: '请扫码或输入完整设备编号' });
    this.setData({ loading: true, error: '', warning: '', errors: {} });
    try {
      const unit = await api.sales.lookup(code);
      if (this.destroyed) return;
      if (this.data.cart.some(i => i.id === unit.id)) {
        this.setData({ code: '' });
        return this.$toast('已在收银单中');
      }
      this.setData({ cart: this.data.cart.concat(line(unit)), code: '', manual: false });
      await this.requote();
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message, manual: true }); }
    finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  async onReceipts() {
    if (this.locked() || this.data.receipts.length >= 9) return;
    this.setData({ uploading: true, error: '' });
    try {
      const files = await media.pickAndUpload({ count: 9 - this.data.receipts.length, scope: 'internal', purpose: 'sales_receipt' });
      if (!this.destroyed) this.setData({ receipts: this.data.receipts.concat(files) });
    } catch (e) {
      if (!this.destroyed && !/cancel/.test(e.errMsg || '')) this.setData({ error: e.message || '凭证未完成上传' });
    } finally { if (!this.destroyed) this.setData({ uploading: false }); }
  },
  onRemoveReceipt(e) {
    if (!this.locked()) this.setData({ receipts: this.data.receipts.filter((_, i) => i !== Number(e.currentTarget.dataset.index)) });
  },
  onRemove(e) {
    const id = e.currentTarget.dataset.id;
    if (this.locked() || id === this.data.referral?.unitId) return;
    this.setData({ cart: this.data.cart.filter(u => u.id !== id), expanded: '', warning: '' });
    return this.requote();
  },
  onPayChange(e) {
    if (!this.locked()) this.setData({ payIndex: Number(e.currentTarget.dataset.index) });
  },
  onPrice(e) {
    if (this.locked() || !this.data.canPrice || this.data.privacy) return;
    const i = this.data.cart.findIndex(u => u.id === e.currentTarget.dataset.id);
    if (i < 0 || this.data.cart[i].channel === 'agent') return;
    this.revision++;
    this.setData({ ['cart[' + i + '].price']: e.detail.value, quote: null, total: null, quoting: false, errors: {} });
  },
  onChannel(e) {
    if (this.locked()) return;
    const i = this.data.cart.findIndex(u => u.id === e.currentTarget.dataset.id);
    if (i < 0 || this.data.cart[i].channel === 'agent' || this.data.cart[i].wholesale == null) return;
    this.setData({ ['cart[' + i + '].channel']: e.detail.value ? 'wholesale' : 'retail', ['cart[' + i + '].price']: '' });
    return this.requote();
  },
  items() {
    return this.data.cart.map(u => ({ unitId: u.id, priceVersion: u.priceVersion, channel: u.channel,
      ...(u.price !== '' ? { price: u.price } : {}) }));
  },
  async requote() {
    const revision = ++this.revision;
    const { cart, customerRequestId } = this.data;
    this.setData({ quote: null, total: null, quoting: false, error: '', errors: {} });
    if (!cart.length) return;
    const index = cart.findIndex(u => u.price !== '' && !/^\d{1,12}(\.\d{1,2})?$/.test(String(u.price)));
    if (index >= 0) {
      this.setData({ expanded: cart[index].id });
      return showFieldError(this, { field: 'price-' + index, message: '请填写有效成交价，最多两位小数' });
    }
    this.setData({ quoting: true });
    try {
      const quote = await api.sales.quote({ items: this.items(), ...(customerRequestId ? { customerRequestId } : {}) });
      if (this.destroyed || revision !== this.revision) return;
      const prices = Object.fromEntries(quote.items.map(i => [i.unitId, i.price]));
      this.setData({ quote, total: quote.total, prices });
    } catch (e) {
      if (!this.destroyed && revision === this.revision) this.setData({ error: e.message });
    } finally {
      if (!this.destroyed && revision === this.revision) this.setData({ quoting: false });
    }
  },
  async onRefresh() {
    if (this.locked() || !this.data.cart.length) return;
    this.revision++;
    const original = this.data.cart;
    this.setData({ loading: true, quoting: false, error: '', quote: null, total: null, warning: '' });
    try {
      const regular = original.filter(u => u.channel !== 'agent').map(u => u.id);
      const agent = original.find(u => u.channel === 'agent');
      const [{ list }, locked] = await Promise.all([
        regular.length ? api.sales.candidates(regular) : { list: [] },
        agent ? api.sales.lookup(agent.id, this.data.customerRequestId) : null
      ]);
      if (this.destroyed) return;
      if (locked) list.push(locked);
      const units = new Map(list.map(u => [u.id, u]));
      const cart = original.map(u => units.has(u.id) ? line(units.get(u.id), u) : { ...u, unavailable: true });
      this.setData({ cart, warning: original.some(u => u.price !== '') ? '刷新后已清除手动改价，请重新核对。' : '' });
      if (cart.some(u => u.unavailable)) throw new Error('部分设备已不可售，请移除标记设备或回原意向核实');
      await this.requote();
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message }); }
    finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  async onCheckout() {
    if (this.locked() || this.data.quoting || !this.data.cart.length) return;
    if (!this.data.quote) return this.requote();
    if (this.readPending()) return;
    const { quote, payMethods, payIndex, customer, phone, remark, customerRequestId, receipts, privacy } = this.data;
    const changed = quote.items.some(i => i.price !== i.basePrice);
    const payMethod = payMethods[payIndex];
    this.setData({ saving: true, error: '' });
    let row;
    try {
      const confirmation = await confirmSensitive({
        title: changed ? '确认成交改价与收款' : '确认已经收款',
        content: payMethod + '收款，共 ' + quote.items.length + ' 台' +
          (privacy ? '（金额已遮挡）' : '，合计 ¥' + maskMoney(quote.total, false)) +
          '。请核实已实际到账，确认后扣减库存。', needReason: changed, confirmText: '已收款'
      });
      if (!confirmation.confirmed || this.destroyed) return;
      row = submissions.begin(this.actor, 'sale');
      const order = await api.sales.create({
        requestKey: row.requestKey, items: this.items(), payMethod, paymentConfirmed: true,
        customer, phone, remark, ...(customerRequestId ? { customerRequestId } : {}),
        ...(changed ? { priceReason: confirmation.reason } : {}),
        ...(receipts.length ? { receipts: receipts.map(f => ({ fileId: f.fileId })) } : {})
      });
      if (!order?.id) throw new Error('没有收到销售单编号');
      submissions.finish(this.actor, row);
      this.complete(order);
    } catch (e) {
      if (row && submissions.rejected(e)) submissions.finish(this.actor, row);
      if (!this.destroyed) {
        const pending = this.readPending();
        this.setData({ error: pending ? (this.data.pending ? '' : this.data.error) : e.message, quote: null, total: null });
        wx.pageScrollTo({ scrollTop: 0, duration: 150 });
      }
    } finally { if (!this.destroyed) this.setData({ saving: false }); }
  },
  complete(order, reconciled = false) {
    if (!this.destroyed) {
      this.setData({ ...blank(), order, reconciled });
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    }
    events.emit('inventory:changed', { saleId: order.id });
  },
  async onReconcile() {
    if (this.data.saving || !this.data.pending) return;
    this.setData({ saving: true, error: '' });
    try {
      const result = await submissions.check(this.actor, this.data.pending, api.sales.reconcile);
      if (!result || this.destroyed) return;
      if (result.state === 'committed') return this.complete({ ...result, id: result.orderId }, true);
      this.setData({ pending: null, quote: null, total: null, warning: '本次未入账，原提交已结束。请核对实际收款，再重新开单。' });
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message }); }
    finally { if (!this.destroyed) this.setData({ saving: false }); }
  },
  onOrder() { if (this.data.order) this.$go(ROUTES.SALES_DETAIL, { id: this.data.order.id }); },
  onTicket() { if (this.data.order) this.$go(ROUTES.SALES_TICKET, { id: this.data.order.id }); },
  onHistory() { this.$go(ROUTES.SALES_LIST); },
  onNew() { if (!this.data.saving && !this.data.pending) this.setData(blank()); }
});
