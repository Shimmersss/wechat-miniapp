const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');
const { readTicket } = require('./ticket-code');
const { scan, unitCode } = require('../../../utils/scan');
const { storeTime } = require('../../../utils/format');
const { ranges, rangeText } = require('../../../utils/store-dates');
const { windowFor, resultPatch } = require('../../../utils/shop-page');
const { render } = require('../../../utils/shop-render');
const theme = require('../../../utils/theme');

const filter = { from: '', to: '', sellerId: '', receipt: '', method: '' };
const emptyResults = { list: [], total: 0, page: 0, hasMore: false, summary: null, counts: {}, large: false };
const allStaff = { id: '', name: '全部销售员' };
const methods = ['', '微信', '支付宝', '现金', '银行卡', '分期'];
const receipts = [{ value: '', label: '不限' }, { value: 'has', label: '已有凭证' }, { value: 'missing', label: '未传凭证' }];
const options = {
  orders: { label: '按销售单', unit: '单', note: '按成交日选单，包含后续退款', tabs: [
    { key: 'all', label: '全部' }, { key: 'paid', label: '已收款' },
    { key: 'partially_refunded', label: '部分退款' }, { key: 'refunded', label: '已退货' }
  ] },
  events: { label: '按收退款', unit: '笔', note: '按实际收款或退款日统计', tabs: [
    { key: 'all', label: '全部' }, { key: 'collect', label: '收款' },
    { key: 'return', label: '退货退款' }, { key: 'adjustment', label: '差价退款' }
  ] },
  sold: { label: '已售设备', unit: '台', note: '只计每台最近一次成交，包含后续退款', tabs: [] },
  archived: { label: '已归档', unit: '台', note: '只计已归档设备最近一次成交', tabs: [] }
};
function tags(params, sellers, choices) {
  const result = [];
  if (params.from || params.to) result.push({ key: 'date', label: rangeText(params, choices) });
  if (params.sellerId) result.push({ key: 'sellerId', label: sellers.find(x => x.id === params.sellerId)?.name || '指定销售员' });
  if (params.method) result.push({ key: 'method', label: params.method });
  if (params.receipt) result.push({ key: 'receipt', label: receipts.find(x => x.value === params.receipt).label });
  return result;
}
function populated(input) {
  const flat = {};
  Object.keys(input).forEach(k => { if (input[k]) flat[k] = input[k]; });
  return flat;
}
function row(item, mode) {
  const at = item.createdAt ? storeTime(item.createdAt) : item.soldAt;
  const state = options[mode].tabs.find(tab => tab.key === item.status);
  return {
    ...item, shortNo: item.no.length > 16 ? '尾号 ' + item.no.slice(-10) : item.no, day: at.slice(0, 10), hour: at.slice(11), label: state ? state.label : '',
    originalDay: item.createdAt && item.createdAt !== item.soldAt ? storeTime(item.soldAt, 'YYYY-MM-DD') : ''
  };
}

function registerPage(devices) {
  const modes = devices ? ['sold', 'archived'] : ['orders', 'events'];
  const allowed = page => page.__authOk && (!devices || page.data.canViewUnits);
  const ready = page => allowed(page) && page.__visible && !page.__needsVerification;
  return {
    requireStaff: true,
    permission: [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW],
    data: {
      devices, options, modes, mode: modes[0], status: 'all', keyword: '', scanned: false,
      ...emptyResults, loading: false, error: '',
      canViewUnits: false, dark: false, panel: false, tags: [], filter, draft: { ...filter }, methods, receipts,
      presets: [], sellers: [allStaff], sellerIndex: 0, staffError: '', staffLoading: false
    },

    onLoad(query) {
      const canViewUnits = can(this.data.user, PERM.INVENTORY_VIEW);
      const mode = modes.includes(query.mode) ? query.mode : modes[0];
      const saved = { ...filter, from: query.from || '', to: query.to || '',
        sellerId: query.sellerId || '', method: methods.includes(query.method) ? query.method : '' };
      render(this, { canViewUnits, dark: theme.get() === 'dark', mode, filter: saved, ...this.dates(saved) });
      if (devices && !canViewUnits) return;
      if (saved.sellerId) this.loadStaff();
      return this.load(true);
    },
    onShow() {
      render(this, { dark: theme.get() === 'dark', ...this.dates(this.data.filter) });
      return this.resumeRegister();
    },
    onHide() { this.away = true; this.pending = null; clearTimeout(this.debounce); },
    onDisconnect() { this.away = true; this.pending = null; clearTimeout(this.debounce); },
    onReconnect() { return this.resumeRegister(); },
    onUnload() {
      this.pending = this.scanning = this.labelCode = null;
      clearTimeout(this.debounce);
    },
    // 相机回调与 onShow 都可能先到。只有本页可见且会话复核通过后，才能查设备或打开小票。
    resumeRegister() {
      if (!ready(this)) return;
      if (!this.staffLoaded && !this.data.staffError && (this.data.panel || this.data.filter.sellerId)) this.loadStaff();
      if (this.data.panel) return;
      const attempt = this.scanning;
      if (attempt) {
        if (!attempt.done) {
          attempt.canRetry = true;
          return this.scheduleSearch();
        }
        this.scanning = null;
        if (attempt.ticket) return this.openRecord(ROUTES.SALES_DETAIL, { id: attempt.ticket });
        if (attempt.code) {
          this.labelCode = attempt.code;
          return this.load(true, false, { keyword: '', scanned: true });
        }
        if (attempt.message) this.$toast(attempt.message);
      }
      if (this.pendingSearch || this.away) return this.load(true, !this.pendingSearch);
    },
    scheduleSearch() {
      clearTimeout(this.debounce);
      const attempt = this.scanning;
      this.debounce = setTimeout(() => {
        if (!ready(this) || this.data.panel || this.scanning !== attempt) return;
        // 相机未回调时恢复原条件并允许重扫。用户没有改条件时仍可接收本次扫码。
        if (attempt) attempt.canRetry = true;
        if (this.pendingSearch || this.away) this.load(true, !this.pendingSearch, {}, attempt);
      }, attempt ? 1200 : 300);
    },
    onPullDownRefresh() { return this.load(true, true).finally(() => wx.stopPullDownRefresh()); },
    onReachBottom() {
      const { loading, error, hasMore, panel } = this.data;
      if (!ready(this) || this.away || (this.scanning && !this.scanning.canRetry)) return;
      if (hasMore && !loading && !error && !panel) return this.load(false);
    },
    dates(params, sellers = this.data.sellers) {
      const presets = ranges();
      return { presets, tags: tags(params, sellers, presets), period: rangeText(params, presets) };
    },
    async loadStaff() {
      if (!allowed(this) || this.__visible === false || this.__needsVerification || this.data.staffLoading) return;
      this.setData({ staffLoading: true, staffError: '' });
      try {
        const staff = await api.sales.sellers();
        if (!this.__authOk) return;
        const names = new Map();
        staff.forEach(s => names.set(s.name, 1 + (names.get(s.name) || 0)));
        const sellers = [allStaff].concat(staff.map(s => names.get(s.name) > 1 ? { ...s, name: s.name + ' · ' + s.id.slice(-5) } : s));
        const { panel, draft, filter } = this.data;
        const sellerIndex = Math.max(0, sellers.findIndex(s => s.id === (panel ? draft : filter).sellerId));
        render(this, { sellers, sellerIndex, ...this.dates(filter, sellers) });
        this.staffLoaded = true;
      } catch (e) {
        if (this.__authOk) this.setData({ staffError: e.message || '销售员加载失败' });
      } finally {
        if (this.__authOk) this.setData({ staffLoading: false });
      }
    },

    async load(reset, keep = false, changes = {}, waitingScan = null) {
      if (!allowed(this)) return;
      clearTimeout(this.debounce);
      this.scanning = waitingScan;
      const clear = reset && !keep;
      if (clear) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      render(this, { ...changes, ...(clear ? emptyResults : {}), loading: true, error: '' });
      // 首次 onLoad 在 onShow 之前。断网或已隐藏时保留本页的查找条件，恢复后再读。
      if (this.__visible === false || this.__needsVerification) {
        this.away = true;
        if (clear) this.pendingSearch = true;
        return;
      }
      this.pendingSearch = this.away = false;
      const task = this.pending = { reset };
      const { page, mode, filter, keyword, status } = this.data;
      const window = windowFor(page, reset, keep);
      try {
        const result = await api.sales.register({
          ...populated({ ...filter, keyword: this.labelCode || keyword.trim(), status: status === 'all' ? '' : status }),
          mode, ...window
        });
        if (this.pending !== task || !this.__authOk) return;
        const { summary, counts } = result;
        const records = { ...result, list: result.list.map(item => row(item, mode)) };
        render(this, { ...resultPatch(this.data.list, records, window, reset), summary, counts,
          large: Math.max(summary.gross, summary.refund) >= 1000000, loading: false });
      } catch (e) {
        if (this.pending === task && this.__authOk) this.setData({
          error: e.message || '读取销售记录失败', loading: false, retryAppend: !reset
        });
      } finally {
        if (this.pending === task) this.pending = null;
      }
    },
    onRetry() { return this.load(!this.data.retryAppend, true); },
    onMode(e) {
      const { mode } = e.currentTarget.dataset;
      if (this.data.mode === mode || !modes.includes(mode)) return;
      return this.load(true, false, { mode, status: 'all' });
    },
    onStatus(e) {
      const { key } = e.currentTarget.dataset;
      if (this.data.status === key) return;
      return this.load(true, false, { status: key });
    },
    onInput(e) {
      if (!allowed(this)) return;
      this.pending = this.scanning = this.labelCode = null;
      this.pendingSearch = true;
      render(this, { ...emptyResults, keyword: e.detail.value, scanned: false, loading: true, error: '' });
      this.scheduleSearch();
    },
    onSearch() {
      if (this.pending?.reset && !this.scanning) return;
      return this.load(true);
    },
    onClearSearch() {
      this.labelCode = '';
      return this.load(true, false, { keyword: '', scanned: false });
    },
    async onScan() {
      if (!allowed(this) || !this.__visible || this.data.panel || this.data.sessionState ||
          (this.scanning && !this.scanning.canRetry)) return;
      const attempt = this.scanning = {};
      this.scheduleSearch();
      try {
        const raw = await scan();
        if (this.scanning !== attempt || !allowed(this)) return;
        attempt.ticket = readTicket(raw);
        if (!attempt.ticket) {
          // 扫描原值只用于本页匹配，不写入视图、路由、剪贴板或历史。
          const code = unitCode(raw);
          if (code && code.length <= 100) attempt.code = code;
          else attempt.message = '未识别设备码';
        }
      } catch (e) {
        if (!/cancel/i.test(e?.errMsg || '')) attempt.message = '扫码失败，请重试';
      }
      if (this.scanning !== attempt || !allowed(this)) return;
      clearTimeout(this.debounce);
      attempt.done = true;
      return this.resumeRegister();
    },

    onOpenFilter() {
      clearTimeout(this.debounce);
      this.scanning = null;
      const { filter, sellers } = this.data;
      render(this, { panel: true, draft: { ...filter }, presets: ranges(),
        sellerIndex: Math.max(0, sellers.findIndex(s => s.id === filter.sellerId)) });
      if (!this.staffLoaded) return this.loadStaff();
    },
    onCloseFilter() { this.setData({ panel: false }); return this.resumeRegister(); },
    onPreset(e) {
      const { from, to } = this.data.presets[e.currentTarget.dataset.index];
      this.setData({ 'draft.from': from, 'draft.to': to });
    },
    onDate(e) { this.setData({ ['draft.' + e.currentTarget.dataset.key]: e.detail.value }); },
    onSeller(e) {
      const sellerIndex = Number(e.detail.value);
      this.setData({ sellerIndex, 'draft.sellerId': this.data.sellers[sellerIndex].id });
    },
    onChoice(e) {
      const { key, value } = e.currentTarget.dataset;
      this.setData({ ['draft.' + key]: value });
    },
    onResetDraft() { this.setData({ draft: { ...filter }, sellerIndex: 0 }); },
    onApply() {
      const params = this.data.draft;
      if (params.from && params.to && params.from > params.to) return this.$toast('开始日期不能晚于结束日期');
      return this.applyFilter(params);
    },
    onRemoveTag(e) {
      const { key } = e.currentTarget.dataset;
      return this.applyFilter({ ...this.data.filter, ...(key === 'date' ? { from: '', to: '' } : { [key]: '' }) });
    },
    applyFilter(params, changes = {}) {
      return this.load(true, false, { ...changes, filter: { ...params }, panel: false, ...this.dates(params) });
    },
    onClearAll() {
      this.labelCode = '';
      return this.applyFilter(filter, { keyword: '', scanned: false, status: 'all' });
    },
    openRecord(path, query) {
      // 手动打开另一单也会触发 onHide，不能在返回列表时消费上一次相机的迟到结果。
      this.scanning = null;
      return this.$go(path, query, () => this.resumeRegister());
    },
    onRelated() {
      if (!devices && !this.data.canViewUnits) return;
      const { from, to, method, sellerId } = this.data.filter;
      this.openRecord(devices ? ROUTES.SALES_LIST : ROUTES.SALES_UNITS, { from, to, method, sellerId });
    },
    onCopy(e) {
      const item = this.data.list[e.currentTarget.dataset.index];
      if (this.__authOk && item) wx.setClipboardData({ data: item.no });
    },
    onSale(e) {
      const { id, refund } = e.currentTarget.dataset;
      this.openRecord(ROUTES.SALES_DETAIL, { id, ...(refund ? { refundId: refund } : {}) });
    },
    onUnit(e) {
      if (this.data.canViewUnits) this.openRecord(ROUTES.INVENTORY_DETAIL, { id: e.currentTarget.dataset.id });
    },
    preventMove() {}
  };
}

module.exports = { registerPage };
