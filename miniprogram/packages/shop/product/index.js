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
const gallery = require('./gallery');
const PRICE_LABEL = { retail: '零售价', wholesale: '同行价', agent: '代理分享价' };

createPage({
  ...selection.methods, ...gallery.methods,
  data: {
    ...selection.defaults,
    id: '', shareId: '', unit: null, share: null, priceLabel: '', current: 0, pane: 'images',
    broken: {}, movieTimes: {}, resume: {}, clip: 0, thumbAnchor: '', clipAnchor: '',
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
    const { shareId } = selection.sync(this);
    const changed = !this._invalidShare && shareId !== this.data.shareId;
    if (this._returning || changed) {
      this._returning = false;
      if (changed) {
        this.setData({ shareId, unit: null, share: null, similar: [], sameModel: [] });
      }
      // 原生大图返回时若已断网，保留本页同身份的实拍；联网后再核对。
      if (this.data.offline && this.data.unit && !this.data.loading) return;
      return this.load();
    }
  },
  onReconnect() { return this.load(); },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  onUnload() { channel.close(this); selection.detach(this); live.hide(this); this._revision = (this._revision || 0) + 1; },
  onShopIdentityChanged() {
    this._revision = (this._revision || 0) + 1;
    this.setData({ unit: null, similar: [], sameModel: [], share: null });
    if (!this._shopHidden) this.load();
  },
  onSelectionUnavailable() { return this.load(); },
  async onCompareRelated(e) {
    const id = e.detail.id;
    if (this.data.comparing[id]) return this.onCompare(e);
    const candidate = this.data.sameModel.concat(this.data.similar).find(item => item.id === id);
    if (await selection.choose(this, [this.data.unit, candidate])) this.onViewCompare();
  },
  trackExtra() { return this.data.id ? { unitId: this.data.id } : {}; },
  async load() {
    live.stop(this);
    const revision = this._revision = (this._revision || 0) + 1;
    const favoriteRevision = this._favoriteRevision;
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
      // 复核期间仍可点收藏。旧快照不能覆盖已经确认的变更，只重新读取当前设备。
      if (!share && favoriteRevision !== this._favoriteRevision) return this.load();
      this.setData({
        ...productInfo(unit), ...gallery.applyGallery(this, unit, share, same), unit, id: unit.id,
        priceLabel: PRICE_LABEL[unit.priceType] || '', share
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
    const favoriteRevision = this._favoriteRevision;
    const others = rows => rows.filter(row => row.id !== unit.id).slice(0, 4);
    let sameModel = [], similar = [];
    try {
      if (unit.modelId) sameModel = others((await api.shop.units({ view: 'cards', modelId: unit.modelId, page: 1, pageSize: 5 })).list);
      if (revision !== this._revision) return;
      if (!sameModel.length && unit.brand) similar = others((await api.shop.units({ view: 'cards', brand: unit.brand, page: 1, pageSize: 5 })).list);
    } catch (_) { /* 推荐加载失败不遮挡主商品。 */ }
    if (revision !== this._revision) return;
    if (favoriteRevision !== this._favoriteRevision) return this.loadSimilar(unit, revision);
    this.setData({ sameModel, similar });
  },
  onSeeSameModel() {
    const { unit, shareId, scoped, sameModel } = this.data;
    if (this._shopHidden || !unit || shareId || scoped || !sameModel.length) return;
    wx.pageScrollTo({ selector: '#model-choices', duration: 220 });
  },
  onSimilarSelect(e) { this.$go(ROUTES.PRODUCT, { id: e.detail.id }); },
  onConsult() {
    if (!this.data.unit || this.data.loading) return;
    track.event('consult_click', { unitId: this.data.id });
    this.$go(ROUTES.CONSULT, { unitId: this.data.id });
  },
  onAppointment() {
    if (this.data.unit && !this.data.loading) this.$go(ROUTES.CONSULT, { unitId: this.data.id, mode: 'appointment' });
  },
  onOrder() {
    if (!this.data.offline && this.data.unit?.priceType === 'agent' && !this.data.loading) {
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
