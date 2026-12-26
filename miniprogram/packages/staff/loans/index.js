const { createPage } = require('../../../utils/page');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { scan } = require('../../../utils/scan');
const api = require('../../../api/index');
const { base, common, codeOf, describe, calendarDay } = require('./common');

const scopes = { all: '全部', active: '未还', overdue: '逾期', today: '今天到期', returned_recheck: '复检跟进', closed: '已完结' };
const tabs = counts => Object.entries(scopes).map(([key,label]) => ({ key, label, count: counts?.[key] }));
const types = [{ key: '', label: '全部借还' }, { key: 'loan_out', label: '出借' }, { key: 'borrow_in', label: '借入' }];
const size = 20;
function calendar(week) {
  return week.map(({ day, qty, orders }, index) => ({
    day, orders, qty, amount: qty > 99 ? '99+' : qty,
    date: day.endsWith('-01') ? Number(day.slice(5,7)) + '/1' : Number(day.slice(8)),
    label: index === 0 ? '今天' : '周' + '日一二三四五六'[new Date(day + 'T00:00:00Z').getUTCDay()]
  }));
}

createPage({
  requireStaff: true, permission: PERM.LOAN_MANAGE,
  data: {
    ...base(), types, type: '', state: 'all', tabs: tabs(), search: '', keyword: '', dueAt: '', dayName: '',
    page: 0, loading: true, finding: false, more: false, list: [], total: null, week: [], counts: null, canSend: false
  },
  ...common,
  onLoad(query = {}) {
    const state = Object.keys(scopes).includes(query.status) ? query.status : 'all';
    const type = types.some(t => t.key === query.type) ? query.type : '';
    this.setData({ state, type, activeTab: 'ln-' + state, canSend: can(this.data.user, PERM.INVENTORY_VIEW) });
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt,true);
    if (!this.data.saving) return this.load();
  },
  invalidate() {
    clearTimeout(this.timer);
    this.rev = (this.rev || 0) + 1;
    return this.rev;
  },
  onHide() { this.invalidate(); },
  onUnload() { this.disposed = true; this.invalidate(); },
  onPullDownRefresh() { return this.load().finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() {
    if (this.data.more && !this.data.loading && !this.data.finding && !this.data.error) return this.load(false);
  },
  onRetry() { return this.load(this.resetting); },
  async load(reset = true) {
    const rev = this.invalidate();
    const { search, dueAt, state, type, page: previous } = this.data;
    const page = reset ? 1 : previous + 1;
    const pageSize = reset ? size * Math.max(1,Math.min(3,previous)) : size;
    const keyword = search.trim();
    this.resetting = reset;
    this.setData({ keyword, finding:false, loading:true, error:'' });
    try {
      const res = await api.loan.list({ type, keyword, status: state, page, pageSize, ...(dueAt ? { dueAt } : {}) });
      if (rev !== this.rev || !this.alive()) return;
      const old = reset ? [] : this.data.list;
      const ids = new Set(old.map(row => row.id));
      const list = old.concat(res.list.filter(row => !ids.has(row.id)).map(describe));
      this.setData({
        counts: res.counts, today: res.today, tabs: tabs(res.counts), week: calendar(res.week),
        page: reset ? Math.ceil(list.length / size) : page, list, total: res.total,
        more: page * pageSize < res.total, loading: false
      });
    } catch (error) {
      if (rev === this.rev && this.alive()) this.setData({ error: error.message || '借还单读取失败', loading: false });
    }
  },
  reset(change) {
    if (!this.alive()) return;
    this.setData({ page:0, total:null, more:false, list:[], ...change });
    wx.pageScrollTo({ scrollTop:0, duration:0 });
    return this.load();
  },
  onFilter(e) {
    const { key, type } = e.currentTarget.dataset;
    const changedType = type && type !== this.data.type;
    if (!changedType && key === this.data.state && !this.data.dueAt) return;
    return this.reset({ state: key, activeTab:'ln-' + key, dueAt:'', dayName:'',
      ...(changedType ? { type, counts:null, tabs:tabs(), week:[] } : {}) });
  },
  onType(e) {
    const { key } = e.currentTarget.dataset;
    if (key !== this.data.type) return this.reset({ type:key, counts:null, tabs:tabs(), week:[] });
  },
  onDay(e) {
    const day = e.currentTarget.dataset.day;
    const dueAt = day && day !== this.data.dueAt ? day : '';
    return this.reset({ dueAt, dayName: dueAt ? calendarDay(dueAt) : '', state: 'all', activeTab:'ln-all' });
  },
  onInput(e) {
    this.invalidate();
    this.setData({ search:e.detail.value, loading:false, finding:true });
    this.timer = setTimeout(() => this.onSearch(),280);
  },
  onSearch() { return this.reset({ counts:null, week:[], tabs:tabs() }); },
  onClear() { this.setData({ search:'' }); return this.onSearch(); },
  onReset() {
    return this.reset({ state:'all', type:'', activeTab:'ln-all', dueAt:'', dayName:'', search:'', counts:null, week:[], tabs:tabs() });
  },
  async onScan() {
    if (!this.idle()) return;
    this.setData({ scanning:true });
    try {
      const code = codeOf(await scan());
      if (!code || code.length > 40) return this.$toast('请扫完整设备标签或串码');
      this.setData({ search:code });
      return this.onSearch();
    } catch (error) {
      if (!String(error.errMsg).includes('cancel')) this.$toast('扫码失败，请检查相机或输入串码');
    } finally { if (this.__authOk && !this.disposed) this.setData({ scanning:false }); }
  },
  onOpen(e) {
    if (!this.data.saving) this.$go(ROUTES.LOAN_DETAIL, { id: e.currentTarget.dataset.id });
  },
  onCreate(e) {
    const type = e.currentTarget.dataset.type;
    if (this.idle() && (type === 'borrow_in' || this.data.canSend)) this.$go(ROUTES.LOAN_EDIT,{ type });
  },
  afterReceipt(receipt) {
    if (receipt.deleted) return this.load();
    this.$go(ROUTES.LOAN_DETAIL, { id: receipt.id });
  }
});
