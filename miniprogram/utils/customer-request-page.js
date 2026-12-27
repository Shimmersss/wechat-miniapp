const api = require('../api/index');
const { LABELS } = require('../constants/customer-requests');
const { ROUTES } = require('./router');
const { display, lifecycle } = require('./customer-request');
const receipt = require('./contact-receipt');
const PAGE_SIZE = 20;
const filters = [
  { value: '', label: '全部' }, { value: 'consult', label: '咨询' },
  { value: 'appointment', label: '预约' }, { value: 'order', label: '下单' }
];
const states = [{ value: '', label: '全部状态' }, ...Object.keys(LABELS).map(value => ({ value, label: LABELS[value] })),
  { value: 'sold', label: '有成交' }, { value: 'refund', label: '有退款' }];
const scope = internal => [
  internal ? { value: 'new', label: '待跟进' } : { value: 'active', label: '进行中' },
  { value: 'today', label: '今日到店' }, { value: 'locked', label: '设备保留中' }
];
const empty = {
  kind: '', status: '', stateIndex: 0, focus: '', date: '', keyword: '', draft: '',
  list: [], counts: {}, summary: null, total: null, page: 0, more: false, lost: null
};

function listPage(internal) {
  const scopes = scope(internal);
  return {
    ...lifecycle(internal),
    data: {
      internal, scopes, filters, states, ...empty,
      loading: true, error: '', dark: false, today: '', brokenCovers: {}
    },
    onLoad(query = {}) {
      this.startIdentity();
      const stateIndex = Math.max(0, states.findIndex(item => item.value === query.status));
      this.setData({
        stateIndex, status: states[stateIndex].value,
        kind: filters.some(item => item.value === query.kind) ? query.kind : '',
        focus: !stateIndex && scopes.some(item => item.value === query.focus) ? query.focus : ''
      });
    },
    resetAccount() {
      this.setData({ ...empty, error: '账号已变化，请重新读取记录', loading: false, brokenCovers: {} });
    },
    reload() {
      if (!internal) this.readPending();
      return this.load(true);
    },
    readPending() {
      try { this.setData({ lost: receipt.read(this.viewer) }); }
      catch (_) { this.setData({ lost: null }); }
    },
    onReachBottom() { if (this.data.more && !this.data.loading && !this.data.error) return this.load(false); },
    onRetry() { if (!this.data.loading) return this.load(this.retryReset !== false); },
    filter(changes) {
      this.setData({ ...changes, list: [], page: 0, total: null, more: false, error: '', brokenCovers: {} });
      this.top();
      return this.load(true);
    },
    onScope(e) {
      const value = e.currentTarget.dataset.value;
      if (!scopes.some(row => row.value === value)) return;
      const focus = this.data.focus === value ? '' : value;
      return this.filter({ focus, kind: '', stateIndex: 0, status: '', date: '', counts: {} });
    },
    onKind(e) {
      const kind = e.currentTarget.dataset.value;
      if (kind === this.data.kind || !filters.some(row => row.value === kind)) return;
      const { focus, date } = this.data;
      const different = kind && (((focus === 'today' || date) && kind !== 'appointment') || (focus === 'locked' && kind !== 'order'));
      return this.filter({ kind, ...(different ? { focus: '', date: '', counts: {} } : {}) });
    },
    onDate(e) {
      const date = e.detail.value;
      return this.filter({ date, kind: 'appointment', focus: '', stateIndex: 0, status: '', counts: {} });
    },
    onStatus(e) {
      const stateIndex = Number(e.detail.value);
      if (!states[stateIndex]) return;
      return this.filter({ stateIndex, status: states[stateIndex].value, focus: '', counts: {} });
    },
    onInput(e) { this.setData({ draft: e.detail.value }); },
    onSearch() {
      wx.hideKeyboard();
      return this.filter({ keyword: this.data.draft.trim(), summary: null, counts: {} });
    },
    onReset() {
      return this.filter({ kind: '', stateIndex: 0, status: '', focus: '', date: '', draft: '', keyword: '', counts: {}, summary: null });
    },
    async load(reset) {
      clearTimeout(this.expiryTimer);
      const revision = ++this.revision;
      this.retryReset = reset;
      const { kind, keyword, status, focus, date } = this.data;
      const page = reset ? 1 : this.data.page + 1;
      const pageSize = reset ? Math.max(1, Math.min(5, this.data.page)) * PAGE_SIZE : PAGE_SIZE;
      this.setData({ error: '', loading: true });
      try {
        const query = { view: 'cards', kind, keyword, status, date, focus, page, pageSize };
        const result = internal ? await api.customerRequest.list(query) : await api.shop.requests(query);
        if (!this.__authOk || this.revision !== revision) return;
        const current = reset ? [] : this.data.list;
        const seen = new Set(current.map(row => row.id));
        const list = current.concat(result.list.filter(row => !seen.has(row.id)).map(row => display(row, internal)));
        const counts = result.counts || {};
        this.setData({
          list, page: reset ? Math.max(1, Math.ceil(list.length / PAGE_SIZE)) : page, today: result.today,
          counts: { ...counts, all: Object.values(counts).reduce((n, v) => n + v, 0) },
          summary: result.summary, total: result.total,
          more: result.list.length === pageSize && page * pageSize < result.total
        });
        if (!internal) this.readPending();
        this.nextRefresh(list, result.serverTime);
      } catch (error) {
        if (this.__authOk && revision === this.revision) this.setData({ error: error.message || '暂时无法读取，请重试' });
      } finally { if (this.__authOk && revision === this.revision) this.setData({ loading: false }); }
    },
    onSelect(e) {
      const id = e.currentTarget.dataset.id;
      if (this.data.list.some(row => row.id === id)) return this.$go(internal ? ROUTES.CUSTOMER_REQUEST_DETAIL : ROUTES.MY_REQUEST_DETAIL, { id });
    },
    onNew() { if (!internal) this.$go(ROUTES.CONSULT); },
    onCoverError(e) {
      const id = e.currentTarget.dataset.id;
      if (id && !this.data.brokenCovers[id]) this.setData({ brokenCovers: { ...this.data.brokenCovers, [id]: true } });
    }
  };
}
module.exports = { listPage };
