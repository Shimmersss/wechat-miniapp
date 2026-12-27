const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');
const { readTicket } = require('./ticket-code');
const { scan, unitCode } = require('../../../utils/scan');
const { storeTime } = require('../../../utils/format');
const { ranges, rangeText } = require('../../../utils/store-dates');
const { windowFor, resultPatch } = require('../../../utils/shop-page');
const theme = require('../../../utils/theme');

const filter = { from: '', to: '', sellerId: '', receipt: '', method: '' };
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
  return {
    requireStaff: true,
    permission: [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW],
    data: {
      devices, options, modes, mode: modes[0], status: 'all', keyword: '', scanned: false,
      list: [], total: 0, page: 0, loading: false, error: '', hasMore: false, counts: {}, summary: null,
      canViewUnits: false, dark: false, panel: false, tags: [], filter, draft: filter, methods, receipts,
      presets: [], sellers: [allStaff], sellerIndex: 0, staffError: '', staffLoading: false
    },

    onLoad(query) {
      const canViewUnits = can(this.data.user, PERM.INVENTORY_VIEW);
      const mode = modes.includes(query.mode) ? query.mode : modes[0];
      const saved = { ...filter, from: query.from || '', to: query.to || '',
        sellerId: query.sellerId || '', method: methods.includes(query.method) ? query.method : '' };
      this.setData({ canViewUnits, dark: theme.get() === 'dark', mode, filter: saved, ...this.dates(saved) });
      if (devices && !canViewUnits) return;
      if (saved.sellerId) this.loadStaff();
      return this.load(true);
    },
    onShow() {
      this.setData({ dark: theme.get() === 'dark', ...this.dates(this.data.filter) });
      if (this.away && !this.scanning) return this.load(true, true);
    },
    onHide() { this.away = true; },
    onUnload() { this.pending = null; clearTimeout(this.debounce); },
    onPullDownRefresh() { return this.load(true, true).finally(() => wx.stopPullDownRefresh()); },
    onReachBottom() {
      const { loading, error, hasMore, panel } = this.data;
      if (hasMore && !loading && !error && !panel) return this.load(false);
    },
    dates(params, sellers = this.data.sellers) {
      const presets = ranges();
      return { presets, tags: tags(params, sellers, presets), period: rangeText(params, presets) };
    },
    async loadStaff() {
      if (this.data.staffLoading) return;
      this.setData({ staffLoading: true, staffError: '' });
      try {
        const staff = await api.sales.sellers();
        if (!this.__authOk) return;
        const names = new Map();
        staff.forEach(s => names.set(s.name, 1 + (names.get(s.name) || 0)));
        const sellers = [allStaff].concat(staff.map(s => names.get(s.name) > 1 ? { ...s, name: s.name + ' · ' + s.id.slice(-5) } : s));
        const { panel, draft, filter } = this.data;
        const sellerIndex = Math.max(0, sellers.findIndex(s => s.id === (panel ? draft : filter).sellerId));
        this.setData({ sellers, sellerIndex, ...this.dates(filter, sellers) });
        this.staffLoaded = true;
      } catch (e) {
        if (this.__authOk) this.setData({ staffError: e.message || '销售员加载失败' });
      } finally {
        if (this.__authOk) this.setData({ staffLoading: false });
      }
    },

    async load(reset, keep = false) {
      if (!this.__authOk || (devices && !this.data.canViewUnits)) return;
      clearTimeout(this.debounce);
      const task = this.pending = {};
      const { page, mode, filter, keyword, status } = this.data;
      const window = windowFor(page, reset, keep);
      if (reset && !keep) {
        wx.pageScrollTo({ scrollTop: 0, duration: 0 });
        this.setData({ list: [], total: 0, page: 0, hasMore: false, summary: null, counts: {} });
      }
      this.setData({ loading: true, error: '' });
      try {
        const result = await api.sales.register({
          ...populated({ ...filter, keyword: this.labelCode || keyword.trim(), status: status === 'all' ? '' : status }),
          mode, ...window
        });
        if (this.pending !== task || !this.__authOk) return;
        result.list = result.list.map(item => row(item, mode));
        const { summary, counts } = result;
        this.setData({ ...resultPatch(this.data.list, result, window, reset), summary, counts,
          large: Math.max(summary.gross, summary.refund) >= 1000000, loading: false });
      } catch (e) {
        if (this.pending === task && this.__authOk) this.setData({
          error: e.message || '读取销售记录失败', loading: false, retryAppend: !reset
        });
      }
    },
    onRetry() { return this.load(!this.data.retryAppend, true); },
    onMode(e) {
      const { mode } = e.currentTarget.dataset;
      if (this.data.mode === mode || !modes.includes(mode)) return;
      this.setData({ mode, status: 'all' });
      return this.load(true);
    },
    onStatus(e) {
      const { key } = e.currentTarget.dataset;
      if (this.data.status === key) return;
      this.setData({ status: key });
      return this.load(true);
    },
    onInput(e) {
      this.pending = this.labelCode = null;
      clearTimeout(this.debounce);
      this.setData({ keyword: e.detail.value, scanned: false, list: [], summary: null, counts: {}, loading: true, error: '' });
      this.debounce = setTimeout(() => this.load(true), 300);
    },
    onSearch() { return this.load(true); },
    onClearSearch() {
      this.labelCode = '';
      this.setData({ keyword: '', scanned: false });
      return this.load(true);
    },
    async onScan() {
      if (this.scanning) return;
      this.scanning = true;
      try {
        const raw = await scan();
        const receipt = readTicket(raw);
        if (receipt && this.__authOk) return this.$go(ROUTES.SALES_DETAIL, {id:receipt});
        const code = unitCode(raw);
        if (!code || code.length > 100) return this.$toast('未识别设备码');
        if (!this.__authOk) return;
        // 扫描原值只用于本页匹配，不写入视图、路由、剪贴板或历史。
        this.labelCode = code;
        this.setData({ keyword: '', scanned: true });
        return this.load(true);
      } catch (e) {
        if (!/cancel/i.test(e.errMsg || '')) this.$toast('扫码失败，请重试');
      } finally { this.scanning = false; }
    },

    onOpenFilter() {
      const { filter, sellers } = this.data;
      this.setData({ panel: true, draft: { ...filter }, presets: ranges(),
        sellerIndex: Math.max(0, sellers.findIndex(s => s.id === filter.sellerId)) });
      if (!this.staffLoaded) return this.loadStaff();
    },
    onCloseFilter() { this.setData({ panel: false }); },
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
    applyFilter(params) {
      this.setData({ filter: { ...params }, panel: false, ...this.dates(params) });
      return this.load(true);
    },
    onClearAll() {
      this.labelCode = '';
      this.setData({ keyword: '', scanned: false, status: 'all' });
      return this.applyFilter(filter);
    },
    onRelated() {
      if (!devices && !this.data.canViewUnits) return;
      const { from, to, method, sellerId } = this.data.filter;
      this.$go(devices ? ROUTES.SALES_LIST : ROUTES.SALES_UNITS, { from, to, method, sellerId });
    },
    onCopy(e) {
      const item = this.data.list[e.currentTarget.dataset.index];
      if (this.__authOk && item) wx.setClipboardData({ data: item.no });
    },
    onSale(e) {
      const {id,refund}=e.currentTarget.dataset;
      this.$go(ROUTES.SALES_DETAIL,{id,...(refund?{refundId:refund}:{})});
    },
    onUnit(e) {
      if (this.data.canViewUnits) this.$go(ROUTES.INVENTORY_DETAIL, { id: e.currentTarget.dataset.id });
    },
    preventMove() {}
  };
}

module.exports = { registerPage };
