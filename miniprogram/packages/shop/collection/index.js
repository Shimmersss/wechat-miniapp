const { createPage } = require('../../../utils/page');
const { ROUTES } = require('../../../utils/router');
const { storeTime } = require('../../../utils/format');
const { accessKey } = require('../../../utils/permission');
const theme = require('../../../utils/theme');
const live = require('../../../utils/shop-live');
const channel = require('../../../utils/channel');
const auth = require('../../../utils/auth');
const api = require('../../../api/index');
const sharing = require('../../../utils/share');

const titles = { peer: '同行选机', customer: '为你精选', agent: '代理精选' };
const labels = { peer: '同行价', customer: '零售价', agent: '代理分享价' };

function search(units, text, sort) {
  const terms = text.trim().toLowerCase().split(/\s+/);
  const rows = units.filter(unit => {
    const fields = [unit.name, unit.brand, unit.storage, unit.color, unit.ram, unit.grade].filter(Boolean);
    return terms.every(term => fields.some(f => String(f).toLowerCase().includes(term)));
  });
  if (sort) rows.sort((a, b) => (a.price - b.price) * sort);
  return rows;
}

createPage({
  data: {
    dark: false, shareId: '', share: null, list: [], title: '', priceLabel: '', expires: '', error: '', loading: true,
    retry: true, keyword: '', sort: 0, canLogin: false, loggingIn: false, dense: false
  },
  onLoad(query) {
    this._rev = 0;
    this._identity = accessKey(this.data.user);
    this.setData({ shareId: channel.open(this, query) || '' });
  },
  onShow() {
    live.show(this);
    this.setData({ dark: theme.get() === 'dark' });
    return this.load();
  },
  onHide() { this._rev++; live.hide(this); },
  onUnload() { this._rev++; live.hide(this); channel.close(this); },
  onUserChanged(user) {
    if (this._identity === accessKey(user)) return;
    this._identity = accessKey(user);
    this._rev++;
    live.stop(this);
    this.setData({ share: null, list: [], keyword: '', sort: 0, canLogin: false });
    if (this.__visible) this.load();
  },
  onReconnect() { return this.load(); },
  onPullDownRefresh() { return this.load().finally(() => wx.stopPullDownRefresh()); },
  async load() {
    const revision = ++this._rev;
    live.stop(this);
    this.setData({ loading: true, error: '', canLogin: false });
    try {
      const id = this.data.shareId;
      if (!id) throw Error('分享编号无效，请获取新的分享卡片');
      if (id !== channel.getHeaderValue()) throw Error('已打开另一个分享，请重新进入原来的卡片');
      const share = await api.share.resolve(id, true);
      if (revision !== this._rev || !this.__visible) return;
      this.setData({ share, title: titles[share.channel], expires: storeTime(share.expireAt),
        priceLabel: labels[share.channel], list: search(share.units, this.data.keyword, this.data.sort) });
      live.watch(this, share.stamp, () => this.load());
    } catch (e) {
      if (revision === this._rev) this.setData({
        share: null, list: [], error: e.message || '合集加载失败',
        canLogin: e.code === 403 && !this.data.user, retry: e.code !== 404 && e.code !== 410
      });
    } finally {
      if (revision === this._rev) this.setData({ loading: false });
    }
  },
  async onLogin() {
    if (this.data.loggingIn) return;
    this.setData({ loggingIn: true });
    try { await auth.ensureWechatSession(); }
    catch (e) { if (this.__visible) this.$toast(e.message || '微信登录未完成'); }
    finally { if (this.__authOk) this.setData({ loggingIn: false }); }
  },
  apply(patch) {
    const { share, sort, keyword } = { ...this.data, ...patch };
    if (share) this.setData({ ...patch, list: search(share.units, keyword, sort) });
  },
  onKeyword(e) { this.apply({ keyword: e.detail.value }); },
  onClear() { this.apply({ keyword: '' }); },
  onSort(e) { this.apply({ sort: Number(e.currentTarget.dataset.sort) }); wx.pageScrollTo({ scrollTop: 0, duration: 0 }); },
  onView() { this.setData({ dense: !this.data.dense }); },
  onSelect(e) {
    const id = e.detail?.id || e.currentTarget.dataset.id;
    if (!this.data.loading && this.data.list.some(u => u.id === id)) this.$go(ROUTES.PRODUCT, { id, s: this.data.shareId });
  },
  onBrowseShop() { channel.clear(); this.$go(ROUTES.SHOP); },
  onPoster() { if (this.data.share && !this.data.loading) this.$go(ROUTES.POSTER, { s: this.data.shareId }); },
  onShareAppMessage() { return sharing.message(this.data.share); }
});
