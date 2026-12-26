const { createPage } = require('../../utils/page');
const api = require('../../api/index');
const { brandAssetsBaseUrl, brandTitle } = require('../../config/index');
const { titleLayout } = require('../../utils/window');
const live = require('../../utils/shop-live');
const selection = require('../../utils/shop-selection');
const events = require('../../utils/events');
const { snapshot, save } = require('../../utils/shop-snapshot');
const channel = require('../../utils/channel');
const { ROUTES } = require('../../utils/router');
const { windowFor, resultPatch } = require('../../utils/shop-page');
const { EMPTY_FILTERS, brandTiles, applyBrandTile, toQuery } = require('../../utils/shop-filter');

// 门店未设置海报时，展示当前列表的实拍设备。首排之后取图，减少首屏重复。
function highlights(units) {
  const firstColors = new Set(units.slice(0, 2).map(unit => unit.color));
  const later = units.slice(2).sort((a, b) => Number(firstColors.has(a.color)) - Number(firstColors.has(b.color)));
  return later.concat(units.slice(0, 2)).filter(u => u.thumbUrl || u.posterUrl)
    .slice(0, 4).map(({ id, name, storage, color, grade, price, thumbUrl, posterUrl }) => ({
      id, name, price, image: thumbUrl || posterUrl, spec: [storage, color, grade].filter(Boolean).join(' · ')
    }));
}

createPage({
  ...selection.methods,
  data: {
    ...selection.defaults,
    titleTop: 44, titleHeight: 46, titleRight: 108, titleBottom: 90,
    homeBlocks: [], homeSlide: 0, homePosterHeight: 304, homeImageWidths: {},
    spotlight: [], spotlightIndex: 0, tilePage: 0, tilePages: brandTiles(brandAssetsBaseUrl),
    brandImagesReady: {}, filters: EMPTY_FILTERS, filterRaised: false, filtered: false,
    list: [], page: 1, total: null, hasMore: false, loading: true, error: '', filterVisible: false
  },
  onLoad() {
    selection.attach(this);
    this._context = channel.getHeaderValue();
    this.setData({ ...titleLayout(), homeBlocks: this._context ? [] : snapshot('banners') || [] });
    const invalidate = () => {
      this._dirty = true;
      save('banners', null);
      if (this._visible) this.refresh(true);
    };
    this._offShop = events.on('business:changed', invalidate);
    return this.refresh();
  },
  onShopIdentityChanged() {
    this._units++;
    live.stop(this);
    this._dirty = true;
    this.setData({ list: [], spotlight: [], total: null, hasMore: false, page: 1 });
    if (this._visible) return this.refresh();
  },
  onResize() { this.setData(titleLayout()); },
  onShow() {
    live.show(this);
    selection.sync(this);
    this._visible = true;
    const source = channel.getHeaderValue();
    if (source !== this._context) {
      this._context = source;
      this.setData({ filters: EMPTY_FILTERS, homeBlocks: [], homeSlide: 0, spotlight: [], list: [], total: null });
      return this.refresh();
    }
    if (this._dirty || this._returning) return this.refresh(true);
  },
  onHide() {
    live.hide(this);
    this._visible = false;
    this._returning = true;
    this.selectComponent('#filter')?.close();
  },
  onUnload() {
    live.hide(this);
    selection.detach(this);
    this._offShop?.();
    this._units = (this._units || 0) + 1;
  },
  onPullDownRefresh() { return this.refresh().finally(() => wx.stopPullDownRefresh()); },
  refresh(keepPosition = false) {
    this._dirty = false;
    this._returning = false;
    this.setData({ scoped: !!channel.getHeaderValue() });
    return this.loadUnits(true, keepPosition === true);
  },
  onReachBottom() { if (this.data.hasMore && !this.data.error && !this.data.filterVisible) this.loadUnits(false); },
  applyBanners(blocks) {
    const homeBlocks = Array.isArray(blocks) ? blocks : [];
    save('banners', homeBlocks);
    this.setData({ homeBlocks, homeSlide: Math.min(this.data.homeSlide, Math.max(0, homeBlocks.length - 1)) });
  },
  onHomeSlide(e) { this.setData({ homeSlide: e.detail.current }); },
  onSpotlight(e) { this.setData({ spotlightIndex: e.detail.current }); },
  onHomeImageLoad(e) {
    const { file } = e.currentTarget.dataset;
    const { width, height } = e.detail;
    const ratio = width / height;
    if (!file || !Number.isFinite(ratio) || ratio <= 0) return;
    const displayWidth = Math.max(1, Math.floor(this.data.homePosterHeight * ratio));
    if (this.data.homeImageWidths[file] === displayWidth) return;
    this.setData({ homeImageWidths: { ...this.data.homeImageWidths, [file]: displayWidth } });
  },
  onBlockImage(e) {
    const urls = this.data.homeBlocks.filter(b => b.type === 'image' && b.imageUrl).map(b => b.imageUrl);
    if (urls.length) wx.previewImage({ current: e.currentTarget.dataset.url, urls });
  },
  async loadUnits(reset, keepPosition = false) {
    if (this.data.loading && !reset) return;
    const oldStamp = this._watch?.stamp;
    live.stop(this);
    const revision = this._units = (this._units || 0) + 1;
    const includeHome = reset && !channel.getHeaderValue();
    const query = toQuery(this.data.filters);
    const filterKey = JSON.stringify([this.data.user?.id, this.data.user?.role, channel.getHeaderValue(), query]);
    const filtered = Object.keys(query).length > 0;
    const changed = filterKey !== this._filterKey;
    this._filterKey = filterKey;
    const window = windowFor(this.data.page, reset, !changed && keepPosition);
    this.setData({ loading: true, error: '', filtered, ...(changed ? { list: [], total: null, spotlight: [] } : {}) });
    try {
      const r = await api.shop.units({ ...query, ...window, ...(includeHome ? { includeHome: true } : {}) });
      if (revision !== this._units) return;
      if (!reset && oldStamp && oldStamp !== r.stamp) return this.refresh(true);
      live.watch(this, r.stamp, () => this.refresh(true));
      const patch = resultPatch(this.data.list, r, window, reset);
      const spotlight = reset && !filtered && !this.data.scoped ? highlights(patch.list.slice(0, 20)) : [];
      this.setData({
        ...patch, favoriteCount: r.favoriteCount || 0,
        ...(reset ? { spotlight, spotlightIndex: Math.min(this.data.spotlightIndex, Math.max(spotlight.length - 1, 0)) } : {})
      });
      if (includeHome) {
        try {
          const blocks = r.blocks || (await api.shop.home({ blocksOnly: true })).blocks;
          if (revision === this._units) this.applyBanners(blocks);
        } catch (_) { if (revision === this._units) this.applyBanners([]); }
      }
    } catch (e) {
      if (revision === this._units) this.setData({ error: e.message || '暂时无法查看现货',
        ...(reset ? { list: [], total: null, hasMore: false, spotlight: [] } : {}) });
    } finally { if (revision === this._units) this.setData({ loading: false }); }
  },
  onBrandTap(e) {
    this.setData({ filters: applyBrandTile(this.data.filters, e.currentTarget.dataset.key) });
    return this.loadUnits(true);
  },
  onBrandImageLoad(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ brandImagesReady: { ...this.data.brandImagesReady, [key]: true } });
  },
  onTilePage(e) { this.setData({ tilePage: e.detail.current }); },
  onTileDot(e) { this.setData({ tilePage: Number(e.currentTarget.dataset.index) }); },
  onFilterChange(e) { this.setData({ filters: e.detail }); return this.loadUnits(true); },
  onReset() { this.setData({ filters: EMPTY_FILTERS }); return this.refresh(); },
  onFilterOverlay(e) {
    const { open, full } = e.detail;
    this.getTabBar?.()?.setHidden?.(open);
    this.setData({ filterRaised: !!full, filterVisible: !!open });
    if (open && !full) wx.pageScrollTo({
      selector: '#filter-anchor',
      offsetTop: -this.data.titleBottom - 106 * wx.getWindowInfo().windowWidth / 750,
      duration: 150
    });
  },
  onSelectionUnavailable() { this.refresh(true); },
  onBrowseAll() { channel.clear(); selection.sync(this); this._context = ''; return this.onReset(); },
  onSearchTap() { this.$go(ROUTES.SEARCH); },
  onUnitSelect(e) { this.$go(ROUTES.PRODUCT, { id: e.currentTarget.dataset.id || e.detail.id }); },
  onShareAppMessage() {
    const s = channel.getHeaderValue();
    const fallback = { title: brandTitle, path: ROUTES.SHOP, imageUrl: '/assets/images/share-cover.png' };
    if (!s) return fallback;
    const { card } = require('../../utils/share');
    const promise = api.share.resolve(s, true).then(card).catch(() => fallback);
    return { ...fallback, path: ROUTES.COLLECTION + '?s=' + s, promise };
  }
});
