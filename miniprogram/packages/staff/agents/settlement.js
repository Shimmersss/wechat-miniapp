const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { SETTLEMENT_STATUS } = require('../../../constants/status');
const { can } = require('../../../utils/permission');
const { confirmSensitive } = require('../../../utils/confirm');
const { money } = require('../../../utils/format');
const { ROUTES } = require('../../../utils/router');
const theme = require('../../../utils/theme');
const ledger = require('./ledger');

const filters = [
  { value: 'pending', label: '待转账' }, { value: 'settled', label: '已转账' },
  { value: 'reversed', label: '已冲回' }, { value: '', label: '全部' }
];

createPage({
  requireStaff: true,
  permission: [PERM.AGENT_SETTLE, PERM.AGENT_REVIEW],
  data: {
    filters, placeholder: '代理姓名或订单尾号', statusMap: SETTLEMENT_STATUS, list: [], page: 0, hasMore: false, counts: {}, total: null,
    status: 'pending', keyword: '', draft: '', agentId: '', agentName: '', orderId: '', orderNo: '',
    summary: null, dark: false, canSettle: false, canOrder: false, loading: true, saving: false,
    error: '', notice: '', sheet: null, previewing: false, checking: false, receipt: null, ...ledger.selection({}, [])
  },
  onLoad(query = {}) {
    this.actor = this.data.user;
    this.revision = 0;
    this.previewId = 0;
    const orderId = query.orderId || '';
    this.setData({
      canSettle: can(this.actor, PERM.AGENT_SETTLE),
      canOrder: can(this.actor, [PERM.SALES_CREATE, PERM.STATS_VIEW, PERM.REFUND]),
      status: filters.some(f => f.value === query.status) ? query.status : orderId ? '' : 'pending',
      agentId: query.agentId || '', orderId, orderNo: ledger.tail(orderId)
    });
  },
  onShow() {
    this.setData({ dark: theme.get() === 'dark' });
    if (this.data.saving) return;
    this.readReceipt();
    return this.load(true);
  },
  onHide() {
    this.previewId++;
    if (!this.data.saving) this.setData({ previewing: false, sheet: null });
  },
  onUnload() { this.revision++; this.previewId++; },
  onPullDownRefresh() {
    return (this.busy() || this.data.sheet ? Promise.resolve() : this.load(true)).finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (this.data.hasMore && !this.busy() && !this.data.sheet && !this.data.error) return this.load(false);
  },
  busy() { return this.data.previewing || this.data.saving || this.data.checking; },
  readReceipt() {
    if (!this.data.canSettle) return;
    try { this.setData({ receipt: ledger.pending(this.actor) }); }
    catch (error) { this.setData({ notice: error.message || '请先核对本机转账记录' }); }
  },
  async load(reset) {
    const revision = ++this.revision;
    const { agentId, orderId, status, keyword } = this.data;
    if ((agentId && !ledger.validId(agentId)) || (orderId && !ledger.validId(orderId)))
      return this.setData({ loading: false, error: '筛选编号无效，请清除筛选' });
    const page = reset ? 1 : this.data.page + 1;
    this.retryReset = reset;
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.adminAgent.settlements({
        agentId: agentId || undefined, orderId: orderId || undefined, status: status || undefined,
        keyword: keyword || undefined, page, pageSize: 30
      });
      if (revision !== this.revision || !this.__authOk) return;
      const previous = reset ? [] : this.data.list;
      const seen = new Set(previous.map(row => row.id));
      const list = previous.concat(result.list.filter(row => !seen.has(row.id)).map(ledger.display));
      const picked = { ...this.data.picked };
      for (const row of list) if (row.status !== 'pending') delete picked[row.id];
      const counts = result.counts || {};
      this.setData({
        list, total: result.total, page, hasMore: result.list.length === 30 && page * 30 < result.total,
        counts: { ...counts, all: Object.values(counts).reduce((n, v) => n + v, 0) },
        agentName: result.agentName || '', summary: result.summary, ...ledger.selection(picked, list)
      });
    } catch (error) {
      if (revision === this.revision && this.__authOk) this.setData({ error: error.message || '无法读取收益记录' });
    } finally { if (revision === this.revision && this.__authOk) this.setData({ loading: false }); }
  },
  onRetry() { return this.load(this.retryReset); },
  search(change) {
    if (this.busy() || this.data.sheet) return;
    this.setData({ ...change, list: [], page: 0, total: null, hasMore: false, notice: '', ...ledger.selection(this.data.picked, []) });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    return this.load(true);
  },
  onFilter(e) {
    const status = e.currentTarget.dataset.value;
    if (status !== this.data.status && filters.some(f => f.value === status)) return this.search({ status });
  },
  onSearchInput(e) { this.setData({ draft: e.detail.value }); },
  onSearch() {
    wx.hideKeyboard();
    return this.search({ keyword: this.data.draft.trim(), counts: {}, summary: null });
  },
  onReset() {
    return this.search({ keyword: '', draft: '', agentId: '', orderId: '', orderNo: '', agentName: '', counts: {}, summary: null });
  },
  onAgent(e) {
    const row = this.data.list.find(item => item.id === e.currentTarget.dataset.id);
    if (row) return this.search({ agentId: row.agentId, agentName: row.agentName, orderId: '', draft: '', keyword: '', counts: {}, summary: null });
  },
  onSource(e) {
    if (this.busy()) return;
    const item = this.data.list.find(row => row.id === e.currentTarget.dataset.id);
    if (!item?.orderId) return;
    if (this.data.orderId) {
      const stack = getCurrentPages();
      const last = stack[stack.length - 2];
      if (last && '/' + last.route === ROUTES.AGENT_ORDERS_ADMIN && last.data.list.some(row => row.id === item.orderId))
        return this.$back();
    }
    return this.$go(ROUTES.AGENT_ORDERS_ADMIN, { orderId: item.orderId });
  },
  onOrder(e) {
    if (!this.data.canOrder || this.busy()) return;
    const item = this.data.list.find(row => row.id === e.currentTarget.dataset.id);
    if (item?.saleOrderId) this.$go(ROUTES.SALES_DETAIL, { id: item.saleOrderId });
  },
  onClear() {
    if (!this.busy()) this.setData({ ...ledger.selection({}, this.data.list), sheet: null, notice: '' });
  },
  choose(rows, all) {
    if (!this.__authOk || !this.data.canSettle || this.data.loading || this.busy() || this.data.receipt || this.data.sheet) return;
    const picked = ledger.toggle(this.data.picked, rows, all);
    const selection = ledger.selection(picked, this.data.list);
    if (selection.count >= ledger.LIMIT && rows.some(item => item.status === 'pending' && !picked[item.id]))
      this.$toast('一次最多核对 100 笔');
    this.setData({ ...selection, notice: '' });
  },
  onToggle(e) {
    this.choose(this.data.list.filter(row => row.id === e.currentTarget.dataset.id), false);
  },
  onSelectAll() { this.choose(this.data.list, true); },
  onClose() {
    if (this.data.saving) return;
    this.previewId++;
    this.setData({ sheet: null, previewing: false });
  },
  async onPreview() {
    if (!this.__authOk || !this.data.canSettle || !this.data.count || this.data.loading || this.busy() || this.data.receipt) return;
    const { picked } = this.data;
    const id = ++this.previewId;
    this.setData({ previewing: true, notice: '' });
    try {
      const preview = await api.adminAgent.previewSettlement(Object.keys(picked));
      if (this.previewId !== id || !this.__visible || !this.__authOk) return;
      this.setData({ sheet: ledger.review(preview, picked) });
    } catch (error) {
      if (id !== this.previewId || !this.__authOk) return;
      this.setData({ notice: error.message || '暂时无法核对，请重试', sheet: null });
      if (this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      if (Number(error.code) === 409) {
        this.setData(ledger.selection({}, this.data.list));
        await this.load(true);
      }
    } finally { if (this.previewId === id && this.__authOk) this.setData({ previewing: false }); }
  },
  onExclude(e) {
    if (this.busy() || !this.data.sheet) return;
    const picked = { ...this.data.picked };
    delete picked[e.currentTarget.dataset.id];
    this.setData({ ...ledger.selection(picked, this.data.list), sheet: null });
    if (Object.keys(picked).length) return this.onPreview();
  },
  async onSettle() {
    const { sheet, privacy, canSettle, picked } = this.data;
    if (!this.__authOk || !canSettle || this.busy() || !sheet?.allowed || privacy || this.data.receipt) return;
    const ids = Object.keys(picked);
    this.setData({ saving: true, notice: '' });
    let submitted = false;
    try {
      const result = await confirmSensitive({
        title: sheet.net ? '标记 ' + ids.length + ' 笔已转账' : '确认 ' + ids.length + ' 笔已抵扣',
        content: '共 ' + sheet.agents + ' 位代理，净额 ¥' + money(sheet.net, 2) + '。' +
          (sheet.missing ? '另有 ' + sheet.missing + ' 笔抵扣未选。' : '') +
          '请核实每位代理的线下收款或抵扣已完成。此操作仅记账，不发起付款。',
        confirmText: '已核实', needReason: true
      });
      if (!result.confirmed || !this.__authOk || !this.__visible || sheet.revision !== this.data.sheet?.revision) return;
      ledger.remember(this.actor, sheet.revision);
      submitted = true;
      const reply = await api.adminAgent.settle({ ids, revision: sheet.revision, reason: result.reason });
      if (reply?.settled !== ids.length || reply.revision !== sheet.revision) throw Error('未收到完整回执');
      ledger.forget(this.actor, sheet.revision);
      if (!this.__authOk) return;
      this.setData({ sheet: null, ...ledger.selection({}, this.data.list) });
      this.readReceipt();
      if (this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      this.$toast('已核对 ' + ids.length + ' 笔', 'success');
      await this.load(true);
    } catch (error) {
      const uncertain = submitted && ![400, 401, 403, 404, 409, 429].includes(Number(error.code));
      if (submitted && !uncertain) ledger.forget(this.actor, sheet.revision);
      if (!this.__authOk) return;
      this.setData({ sheet: null, notice: uncertain ? '未收到回执，请核对原提交，勿重复付款。' : error.message || '操作失败' });
      if (this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      this.readReceipt();
      if (submitted) {
        this.setData(ledger.selection({}, this.data.list));
        await this.load(true);
      }
    } finally {
      if (this.__authOk) this.setData({ saving: false, ...(!this.__visible ? { sheet: null } : {}) });
    }
  },
  async onCheck() {
    if (this.busy() || !this.__authOk || !this.data.canSettle || !this.data.receipt) return;
    const { revision } = this.data.receipt;
    this.setData({ checking: true, notice: '' });
    try {
      const result = await api.adminAgent.checkSettlement(revision);
      if (!this.__authOk) return;
      if (result.state === 'committed') {
        ledger.forget(this.actor, revision);
        this.readReceipt();
        this.$toast('已核实 ' + result.settled + ' 笔', 'success');
      } else this.setData({ notice: '暂未找到本人的标记记录，请稍后重查并核对线下流水，勿重复付款。' });
      await this.load(true);
    } catch (error) {
      if (this.__authOk) this.setData({ notice: error.message || '暂时无法核对，请稍后重试' });
    } finally { if (this.__authOk) this.setData({ checking: false }); }
  },
  async onDismiss() {
    const receipt = this.data.receipt;
    if (!receipt || !this.__authOk || this.busy()) return;
    this.setData({ checking: true });
    const result = await confirmSensitive({ title: '已人工核实这笔转账', content: '请先核对已转账列表及线下流水。仅移除此设备上的核对提示，不会修改账目。' });
    if (!this.__authOk) return;
    this.setData({ checking: false });
    if (!result.confirmed || !this.__visible) return;
    const removed = ledger.forget(this.actor, receipt.revision);
    this.setData({ notice: removed ? '' : '无法清除本机核对提示，请检查存储后重试。' });
    this.readReceipt();
  },
  swallow() {}
});
