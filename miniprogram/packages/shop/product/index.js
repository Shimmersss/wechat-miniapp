const { createPage } = require('../../../utils/page');
const shareTools = require('../../../utils/share');
const auth = require('../../../utils/auth');
const api = require('../../../api/index');
const live = require('../../../utils/shop-live');
const track = require('../../../utils/track');
const channel = require('../../../utils/channel');
const { ROUTES } = require('../../../utils/router');
const { productInfo } = require('../../../utils/product-info');
const selection = require('../../../utils/shop-selection');
const PRICE_LABEL = { retail: '零售价', wholesale: '同行价', agent: '代理分享价' };

createPage({
  ...selection.methods,
  data: {
    ...selection.defaults,
    id: '', shareId: '', unit: null, share: null, priceLabel: '', current: 0, pane: 'images',
    loading: false, error: '', login: false, canLogin: false, similar: [], sameModel: [], metrics: [], specs: [], photos: []
  },
  onLoad(query) {
    const shareId = channel.open(this, query);
    this._invalidShare = shareId === null;
    selection.attach(this, ['unit', 'sameModel', 'similar']);
    this.setData({ id: query.id || '', shareId: shareId || '' });
    return this.load();
  },
  onHide() { this._revision++; live.hide(this); this._returning = true; },
  onShow() {
    live.show(this);
    selection.sync(this);
    if (this._returning) {
      this._returning = false;
      if ((channel.getHeaderValue() || '') !== (this.data.shareId || '')) {
        this.setData({ shareId: channel.getHeaderValue(), unit: null, share: null, similar: [], sameModel: [] });
      }
      return this.load();
    }
  },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  onUnload() { channel.close(this); selection.detach(this); live.hide(this); this._revision = (this._revision || 0) + 1; },
  onShopIdentityChanged() {
    this._revision = (this._revision || 0) + 1;
    this.setData({ unit: null, similar: [], sameModel: [], share: null });
    if (!this._shopHidden) this.load();
  },
  onSelectionUnavailable() { return this.load(); },
  onCompareRelated(e) {
    const id = e.detail.id;
    if (this.data.comparing[id]) return this.onCompare(e);
    const candidate = this.data.sameModel.concat(this.data.similar).find(item => item.id === id);
    if (!selection.add([this.data.unit, candidate])) return this.$toast('最多对比 3 台，可先移除一台');
    this.onViewCompare();
  },
  trackExtra() { return this.data.id ? { unitId: this.data.id } : {}; },
  async load() {
    live.stop(this);
    const revision = this._revision = (this._revision || 0) + 1;
    const context = [this.data.shareId, this.data.user?.role, this.data.user?.id].join(':');
    const same = this._context === context;
    this._context = context;
    this.setData({ loading: true, error: '', canLogin: false, ...(!same ? { unit: null, share: null, similar: [], sameModel: [] } : {}) });
    try {
      if (this._invalidShare) throw Error('分享编号无效，请获取新的分享卡片');
      let unit, share = null;
      if (this.data.shareId) {
        share = await api.share.resolve(this.data.shareId, false, this.data.id || undefined);
        unit = this.data.id ? share.units.find(u => u.id === this.data.id) : share.units.length === 1 ? share.units[0] : null;
        if (!unit) throw new Error('请从分享合集选择设备');
      } else {
        if (!this.data.id) throw new Error('缺少设备编号');
        unit = await api.shop.unit(this.data.id, '');
      }
      if (revision !== this._revision) return;
      const hasImages = !!unit.images?.length;
      const pane = unit.videos?.length && (!hasImages || (same && this.data.pane === 'videos')) ? 'videos' : 'images';
      this.setData({
        ...productInfo(unit), unit, id: unit.id, priceLabel: PRICE_LABEL[unit.priceType] || '', share, pane,
        current: Math.min(this.data.current, Math.max(0, (unit.images?.length || 0) - 1))
      });
      live.watch(this, share?.stamp || unit.stamp, () => this.load(), share ? unit : null);
      if (!share) this.loadSimilar(unit, revision);
    } catch (e) {
      if (revision === this._revision) this.setData({
        error: e.message || '商品加载失败', canLogin: e.code === 403 && !this.data.user, unit: null, share: null, sameModel: [], similar: []
      });
    } finally {
      if (revision === this._revision) this.setData({ loading: false });
    }
  },
  /** 同型号单独展示，有便于选择的同款时不混入其他品牌。分享只查看原合集。 */
  async loadSimilar(unit, revision) {
    const others = rows => rows.filter(row => row.id !== unit.id).slice(0, 4);
    let sameModel = [], similar = [];
    try {
      if (unit.modelId) sameModel = others((await api.shop.units({ modelId: unit.modelId, page: 1, pageSize: 5 })).list);
      if (revision !== this._revision) return;
      if (!sameModel.length && unit.brand) similar = others((await api.shop.units({ brand: unit.brand, page: 1, pageSize: 5 })).list);
    } catch (_) { /* 推荐加载失败不遮挡主商品。 */ }
    if (revision === this._revision) this.setData({ sameModel, similar });
  },
  onSimilarSelect(e) { this.$go(ROUTES.PRODUCT, { id: e.detail.id }); },
  onSwiperChange(e) { this.setData({ current: e.detail.current }); },
  onPane(e) { this.setData({ pane: e.currentTarget.dataset.pane }); },
  onPreview(e) {
    const { src, group } = e.currentTarget.dataset;
    const urls = group ? this.data.photos.find(f => f.key === group)?.urls : this.data.unit?.images;
    if (urls?.length) wx.previewImage({ urls, current: src });
  },
  onConsult() {
    if (!this.data.unit || this.data.loading) return;
    track.event('consult_click', { unitId: this.data.id });
    this.$go(ROUTES.CONSULT, { unitId: this.data.id });
  },
  onAppointment() {
    if (this.data.unit && !this.data.loading) this.$go(ROUTES.CONSULT, { unitId: this.data.id, mode: 'appointment' });
  },
  onOrder() {
    if (this.data.unit?.priceType === 'agent' && !this.data.loading) {
      track.event('agent_order_click', { unitId: this.data.id });
      this.$go(ROUTES.CONSULT, { unitId: this.data.id, mode: 'order' });
    }
  },
  onPoster() {
    if (this.data.unit && !this.data.loading) this.$go(ROUTES.POSTER, this.data.share ? { s: this.data.share.shareId } :
      { unitId: this.data.id, channel: this.data.unit.priceType === 'wholesale' ? 'peer' : 'customer' });
  },
  async onLogin() {
    if (this.data.login) return;
    this.setData({ login: true });
    try { await auth.ensureWechatSession(); }
    catch (e) { if (this.__visible) this.$toast(e.message || '微信登录未完成'); }
    finally { if (this.__authOk) this.setData({ login: false }); }
  },
  onBrowseShop() { channel.clear(); this.$go(ROUTES.SHOP); },
  onShareAppMessage() {
    if (!this.data.unit) return shareTools.card(null);
    track.event('share', { unitId: this.data.id });
    if (this.data.share) return shareTools.message(this.data.share);
    const promise = api.share.createLink({
      unitId: this.data.id, channel: this.data.unit.priceType === 'wholesale' ? 'peer' : 'customer'
    }).then(shareTools.card).catch(() => shareTools.card(null));
    return { ...shareTools.card(null), promise };
  }
});
