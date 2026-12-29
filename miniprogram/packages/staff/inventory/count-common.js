const { ROUTES, redirect } = require('../../../utils/router');
const { UNIT_STATUS, STOCKTAKE_SCOPE } = require('../../../constants/status');
const { storeTime } = require('../../../utils/format');
const pending = require('../../../utils/stocktake-pending');
const theme = require('../../../utils/theme');

const shortTime = value => value ? storeTime(value, 'MM-DD HH:mm') : '';
const statusText = code => UNIT_STATUS[code]?.label || '';
function describe(row) {
  const scope = row.scope || {};
  const states = STOCKTAKE_SCOPE.filter(key => scope.statuses?.includes(key)).map(statusText).filter(Boolean);
  const pct = row.expectedCount ? row.scannedCount * 100 / row.expectedCount : 0;
  const suffix = (row.sessionId || row.id).slice(0, 8).toUpperCase();
  return {
    ...row, title: scope.modelName || scope.categoryLabel || '全部型号', states: states.join('、'),
    brief: states.length > 2 ? states.slice(0,2).join('、') + '等 ' + states.length + ' 种' : states.join('、'),
    suffix, stamp: shortTime(row.closedAt || row.createdAt), started: shortTime(row.createdAt),
    progress: row.scannedCount < row.expectedCount ? Math.floor(pct) : Math.min(100, Math.round(pct))
  };
}

const shared = {
  allowed() {
    if (!pending.keyFor(this.data.user)) {
      this.setData({ error: '盘点需要库存查看和盘点权限，请联系管理员核对。', forbidden: true });
      return false;
    }
    this.setData({ dark: theme.get() === 'dark' });
    return true;
  },
  invalidate() {
    this.readVersion = (this.readVersion || 0) + 1;
    clearTimeout(this.searchTimer);
    return this.readVersion;
  },
  current(serial) { return this.__authOk && serial === this.readVersion; },
  readPending() {
    try {
      const row = pending.read(this.data.user);
      this.setData({ pending: row, pendingIssue: '' });
      return row;
    } catch (error) {
      this.setData({ pendingIssue: error.message });
      return true;
    }
  },
  idle() {
    const d = this.data;
    return this.__authOk && this.__visible && !d.pending && !d.pendingIssue && !d.forbidden && !d.saving && !d.scanning;
  },
  onSearchInput(e) {
    if (!this.idle() || this.data.panel) return;
    this.invalidate();
    this.setData({ search: e.detail.value, loading: false, finding: true });
    this.searchTimer = setTimeout(() => this.onSearch(), 280);
  },
  onSearch() {
    if (!this.idle() || this.data.panel) return;
    this.invalidate();
    this.setData({ keyword: this.data.search.trim(), finding: false });
    return this.load();
  },
  onClearSearch() {
    if (!this.idle() || this.data.panel) return;
    this.setData({ search: '' });
    return this.onSearch();
  },
  onMine() {
    if (!this.idle() || !this.data.board || this.data.panel) return;
    this.setData({ mine: !this.data.mine, keyword: this.data.search.trim() });
    return this.load();
  },
  onTab(e) {
    const state = e.currentTarget.dataset.key;
    if (!this.idle() || this.data.panel || !this.data.tabs.some(item => item.key === state) || this.data.state === state) return;
    this.setData({ state, keyword: this.data.search.trim(), finding: false, activeTab: 'ct-' + state });
    if (!this.data.board && this.scrolled) wx.pageScrollTo({ selector: '#count-controls', duration: 150 });
    return this.load();
  },
  onReachBottom() {
    if (this.idle() && !this.data.panel && !this.data.loading && !this.data.finding && !this.data.error && this.data.more)
      return this.load(false);
  },
  onPullDownRefresh() {
    return Promise.resolve(this.idle() && !this.data.panel ? this.load() : null).finally(() => wx.stopPullDownRefresh());
  },
  onRetry() { if (this.idle()) return this.load(!this.data.list.length); },
  async onCheckOriginal() {
    const { user, pending: row, saving } = this.data;
    if (!row || !this.__authOk || !this.__visible || saving) return;
    this.setData({ saving: true, pendingIssue: '' });
    try {
      const receipt = await pending.check(user, row);
      if (!this.__authOk || !this.__visible) return;
      this.setData({ pending: null, panel: '', saving: false, issue: '' });
      if (!receipt) {
        this.$toast('原操作未写入');
        return this.load();
      }
      const report = !!receipt.reportId;
      const id = receipt.reportId || receipt.sessionId;
      const path = report ? ROUTES.STOCKTAKE_RESULT : ROUTES.STOCKTAKE_RUN;
      const here = '/' + this.route;
      this.$toast('已核对原操作', 'success');
      if (here === path && id === this.data.id) {
        if (receipt.list) this.presentScans(receipt);
        return this.load();
      }
      if (here === ROUTES.STOCKTAKE_RUN && receipt.sessionId === this.data.id && report) redirect(path, { id });
      else this.$go(path, { id });
    } catch (error) {
      if (this.__authOk) this.setData({ pendingIssue: error.message });
    } finally { if (this.__authOk) this.setData({ saving: false }); }
  },
  onLatest() { if (this.idle()) return this.load(); },
  onHold() {}
};

function defaults() {
  return {
    state: '', activeTab: '', panel: '', saving: false, scanning: false, loading: false, more: false, list: [], total: 0, page: 0,
    search: '', keyword: '', finding: false, pending: null, pendingIssue: '', issue: '', error: '', dark: false, forbidden: false
  };
}
module.exports = { shortTime, statusText, describe, shared, defaults };
