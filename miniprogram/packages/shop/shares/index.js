const { createPage } = require('../../../utils/page');
const { confirmSensitive } = require('../../../utils/confirm');
const { accessKey } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');
const { storeTime } = require('../../../utils/format');
const auth = require('../../../utils/auth');
const theme = require('../../../utils/theme');
const api = require('../../../api/index');
const { windowFor, resultPatch } = require('../../../utils/shop-page');
const { channelNames, revokeQuestion } = require('../../../utils/share');

const states = { active: '可访问', revoked: '已撤销', expired: '已过期', changed: '已改价',
  denied: '授权变更', disabled: '账号停用', unavailable: '设备不可售' };

function card(row) {
  const names = [...new Set(row.names || [])].filter(Boolean);
  const suffix = row.count > 1 ? (names.length && names.length < row.count ? ' 等 ' : ' · ') + row.count + ' 台' : '';
  return { ...row, label: channelNames[row.channel], status: states[row.state] || '不可访问',
    tail: row.id.slice(-6), title: names.length ? names.join('、') + suffix : row.count + ' 台设备',
    created: storeTime(row.createdAt, 'MM-DD HH:mm'), expires: storeTime(row.expireAt) };
}

createPage({
  trackView: false,
  data: {
    scopes: [{ key: '', label: '全部分享' }, { key: 'active', label: '可访问' }, { key: 'inactive', label: '不可访问' }],
    channels: [], scope: '', channel: '', keyword: '', counts: null, page: 1, hasMore: false,
    loading: true, error: '', busy: '', dark: false, list: [], total: null
  },
  onLoad(query) {
    this._seq = 0;
    this.resetIdentity(query.channel);
  },
  resetIdentity(preselect) {
    const user = this.data.user;
    this._identity = accessKey(user);
    const channels = [{ key: '', label: '全部渠道' }, { key: 'customer', label: '顾客' }];
    if (user?.role === 'agent') channels.push({ key: 'agent', label: '代理' });
    if (user?.staffNo || user?.role === 'peer') channels.push({ key: 'peer', label: '同行' });
    this.setData({ channels, channel: channels.some(c => c.key === preselect) ? preselect : '',
      scope: '', keyword: '', counts: null, list: [], total: null, page: 1, hasMore: false, error: '', busy: '' });
  },
  onUserChanged(user) {
    if (accessKey(user) === this._identity) return;
    this.stop();
    this.resetIdentity();
    if (!user) return this.setData({ error: '请重新登录后查看', loading: false });
    if (this.__visible && !this._login) this.load();
  },
  onShow() {
    this.setData({ dark: theme.get() === 'dark' });
    if (this.data.user) auth.verifySession().catch(() => null);
    return this.begin();
  },
  async begin() {
    if (!this.data.user) {
      if (this._login) return;
      this._login = true;
      this.setData({ loading: true, error: '' });
      try { await auth.ensureWechatSession(); }
      catch (e) {
        if (this.__authOk) this.setData({ error: e.message || '请先登录', loading: false });
        return;
      } finally { this._login = false; }
    }
    if (this.__visible) return this.load(true, true);
  },
  onHide() { this.stop(); },
  onUnload() { this.stop(); },
  stop() {
    clearTimeout(this._delay);
    clearTimeout(this._expiry);
    this._seq++;
  },
  onPullDownRefresh() {
    return this.begin().finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (this.data.hasMore && !this.data.loading && !this.data.error) return this.load(false);
  },
  onFilter(e) {
    const { scope, channel } = e.currentTarget.dataset;
    if (scope === this.data.scope || channel === this.data.channel) return;
    this.setData(scope !== undefined ? { scope } : { channel });
    return this.search();
  },
  onKeyword(e) {
    this.stop();
    this.setData({ keyword: e.detail.value, loading: true, list: [], counts: null, error: '', hasMore: false });
    this._delay = setTimeout(() => this.search(), 260);
  },
  onClearKeyword() { this.setData({ keyword: '' }); return this.search(); },
  onClear() { this.setData({ keyword: '', scope: '', channel: '' }); return this.search(); },
  search() {
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    return this.load(true);
  },
  async load(reset = true, keep = false) {
    this.stop();
    if (!this.data.user) return this.setData({ loading: false, error: '请重新登录后查看' });
    const request = windowFor(this.data.page, reset, keep);
    const { keyword, scope, channel, list } = this.data;
    const seq = this._seq;
    this.setData({ loading: true, error: '', ...(reset && !keep ? { list: [], hasMore: false, counts: null } : {}) });
    try {
      const response = await api.share.history({ ...request, keyword: keyword.trim(), scope, channel });
      if (seq !== this._seq) return;
      response.list = response.list.map(card);
      this.setData({ ...resultPatch(list, response, request, reset), counts: response.counts });
      const times = this.data.list.filter(r => r.canRevoke).map(r => +new Date(r.expireAt));
      if (times.length) {
        const delta = Math.min(...times) - Date.parse(response.serverTime);
        if (Number.isFinite(delta)) this._expiry = setTimeout(() => this.load(true, true), Math.max(1000, Math.min(delta + 300, 2147483600)));
      }
    } catch (e) {
      if (seq === this._seq) this.setData({ error: e.message || '分享记录读取失败', list: reset ? [] : list });
    } finally {
      if (seq === this._seq) this.setData({ loading: false });
    }
  },
  onOpen(e) {
    const item = this.data.list.find(u => u.id === e.currentTarget.dataset.id);
    if (item?.state === 'active' && !this.data.busy) this.$go(ROUTES.POSTER, { s: item.id });
  },
  async onRevoke(e) {
    const item = this.data.list.find(u => u.id === e.currentTarget.dataset.id);
    if (!item?.canRevoke || this.data.busy) return;
    const identity = this._identity;
    this.setData({ busy: item.id });
    try {
      const c = await confirmSensitive(revokeQuestion(item.id, item.channel, item.count));
      if (!c.confirmed || !this.__visible || this._identity !== identity) return;
      await api.share.revoke(item.id, { reason: c.reason });
      if (!this.__visible || this._identity !== identity) return;
      this.$toast('分享已撤销', 'success');
      return this.load(true, true);
    } catch (e) {
      if (this.__visible && this._identity === identity) {
        this.$toast(e.message || '请核对分享状态');
        return this.load(true, true);
      }
    } finally {
      if (this.__authOk && this._identity === identity) this.setData({ busy: '' });
    }
  }
});
