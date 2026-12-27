const { createPage } = require('../../utils/page');
const api = require('../../api/index');
const { brandAssetsBaseUrl, brandTitle } = require('../../config/index');
const { titleLayout } = require('../../utils/window');
const live = require('../../utils/shop-live');
const posters = require('../../utils/home-poster');
const selection = require('../../utils/shop-selection');
const events = require('../../utils/events');
const { snapshot, save } = require('../../utils/shop-snapshot');
const channel = require('../../utils/channel');
const { ROUTES } = require('../../utils/router');
const { windowFor, resultPatch } = require('../../utils/shop-page');
const { EMPTY_FILTERS, brandTiles, applyBrandTile, toQuery, tagsFor, removeTag } = require('../../utils/shop-filter');

// 门店未设置海报时，展示当前列表的实拍设备。首排之后取图，减少首屏重复。
function highlights(units) {
  const firstColors = new Set(units.slice(0, 2).map(unit => unit.color));
  const later = units.slice(2).sort((a, b) => Number(firstColors.has(a.color)) - Number(firstColors.has(b.color)));
  return later.concat(units.slice(0, 2)).filter(u => u.cover || u.thumbUrl || u.posterUrl)
    .slice(0, 4).map(({ id, name, storage, color, grade, price, cover, thumbUrl, posterUrl }) => ({
      id, name, price, image: cover || thumbUrl || posterUrl, spec: [storage, color, grade].filter(Boolean).join(' · ')
    }));
}

createPage({
  ...selection.methods,...posters.methods,
  data: {
    ...selection.defaults,
    titleTop: 44, titleHeight: 46, titleRight: 108, titleBottom: 90, homeSize: 'full', searchHeight: 106, inlineSearch: false,
    homeBlocks: [], homeSlide: 0, readingBanner:null, posterExpanded:false,
    spotlight: [], spotlightIndex: 0, tilePage: 0, tilePages: brandTiles(brandAssetsBaseUrl),
    brandImagesReady: {}, filters: EMPTY_FILTERS, tags: [], filterRaised: false, filtered: false,
    list: [], page: 1, total: null, hasMore: false, loading: true, error: '', filterVisible: false
  },
  onLoad() {
    selection.attach(this);
    this._context = channel.getHeaderValue();
    this.setData({ ...titleLayout(), homeBlocks: this._context ? [] : posters.current(snapshot('banners')) });
    const invalidate = () => {
      this._dirty = true;
      save('banners', null);
      if (this._visible) this.refresh(true);
    };
    this._offShop = events.on('business:changed', invalidate);
    return this.refresh();
  },
  onShopIdentityChanged() {
    this.selectComponent('#filter')?.close();
    this._units++;
    live.stop(this);
    this._dirty = true;
    const peer = this.data.user?.role === 'peer';
    this.setData({ list: [], spotlight: [], total: null, hasMore: false, page: 1,
      ...(this._peer !== peer ? { filters: EMPTY_FILTERS, tags: [] } : {}) });
    if (this._visible) return this.refresh();
  },
  onResize() {
    const next = titleLayout();
    this.setData({ ...next, posterExpanded: next.homeSize === 'short' && this.data.posterExpanded });
  },
  onShow() {
    live.show(this);
    selection.sync(this);
    this._visible = true;
    const source = channel.getHeaderValue();
    if (source !== this._context) {
      this._context = source;
      clearTimeout(this._expiry);
      this.onCloseBanner();
      this.selectComponent('#filter')?.close();
      this.setData({ filters: EMPTY_FILTERS, tags: [], homeBlocks: [], homeSlide: 0, spotlight: [], list: [], total: null });
      return this.refresh();
    }
    if (this.data.homeBlocks.length) this.refreshBanners(this.data.homeBlocks);
    if (this._dirty || this._returning) return this.refresh(true);
  },
  onHide() {
    clearTimeout(this._expiry);
    this.onCloseBanner();
    live.hide(this);
    this._visible = false;
    this._returning = true;
    this.selectComponent('#filter')?.close();
  },
  onUnload() {
    clearTimeout(this._expiry);
    this._visible=false;
    live.hide(this);
    selection.detach(this);
    this._offShop?.();
    this._units = (this._units || 0) + 1;
  },
  onCheckNetwork() { return require('../../utils/network').retry(); },
  onReconnect() { return this.refresh(true); },
  onPullDownRefresh() { return this.refresh().finally(() => wx.stopPullDownRefresh()); },
  refresh(keepPosition = false) {
    this._dirty = false;
    this._returning = false;
    this.setData({ scoped: !!channel.getHeaderValue() });
    return this.loadUnits(true, keepPosition === true);
  },
  onReachBottom() { if (this.data.hasMore && !this.data.error && !this.data.filterVisible) this.loadUnits(false); },
  applyBanners(blocks,now) {
    this._posterClock=Number.isFinite(now)?now-Date.now():0;
    const source=Array.isArray(blocks)?blocks:[];
    // 定时海报只在当前联网会话内展示，避免下次启动先看到过期内容。
    save('banners',source.filter(item=>!item.startAt && !item.endAt));
    this.refreshBanners(source);
  },
  refreshBanners(rows) {
    const now=Date.now()+(this._posterClock || 0);
    const homeBlocks=posters.current(rows,now);
    const {homeSlide,homeBlocks:old,readingBanner}=this.data;
    const index=homeBlocks.findIndex(b=>b.id===old[homeSlide]?.id);
    if (readingBanner && !homeBlocks.some(b=>b.id===readingBanner.id && b.body===readingBanner.body && b.title===readingBanner.title && b.keyword===readingBanner.keyword))
      this.onCloseBanner();
    this.setData({homeBlocks,homeSlide:index>=0?index:Math.min(homeSlide,Math.max(homeBlocks.length-1,0))});
    clearTimeout(this._expiry);
    const end=Math.min(...homeBlocks.filter(b=>b.endAt).map(b=>Date.parse(b.endAt+':00+08:00')));
    if (Number.isFinite(end) && this._visible && !this._context)
      this._expiry=setTimeout(()=>this.refreshBanners(this.data.homeBlocks),Math.min(2147483647,Math.max(30,end-now)));
  },
  bannerAvailable(item) {
    if (this._context || channel.getHeaderValue()) return false;
    if (posters.stateAt(item,posters.minute(Date.now()+(this._posterClock || 0)))==='visible') return true;
    this.refreshBanners(this.data.homeBlocks);
    return false;
  },
  onHomeSlide(e) { this.setData({homeSlide:e.detail.current}); },
  onExpandPosters() { this.setData({posterExpanded:!this.data.posterExpanded}); },
  onSpotlight(e) { this.setData({ spotlightIndex: e.detail.current }); },
  async onBannerError(e) {
    const {id,url}=e.currentTarget.dataset;
    const rev=this._units;
    const current=()=>this._visible && !this._context && rev===this._units && this.data.homeBlocks.some(b=>b.id===id && b.imageUrl===url);
    if (!current()) return;
    this._retries=this._retries || new Map();
    if (Date.now()-(this._retries.get(id) || 0)>60000) {
      this._retries.set(id,Date.now());
      try {
        const r=await api.shop.home({blocksOnly:true});
        if (current() && r.blocks?.some(b=>b.id===id && b.imageUrl!==url)) return this.applyBanners(r.blocks,r.homeNow);
      } catch (_) { /* 图片无法续签时，继续展示其他海报和在售设备。 */ }
    }
    if (current()) this.applyBanners(this.data.homeBlocks.filter(b=>b.id!==id),Date.now()+(this._posterClock || 0));
  },
  async loadUnits(reset, keepPosition = false) {
    if (this.data.loading && !reset) return;
    const oldStamp = this._watch?.stamp;
    live.stop(this);
    const revision = this._units = (this._units || 0) + 1;
    const includeHome = reset && !channel.getHeaderValue();
    const query = toQuery(this.data.filters);
    this._peer = this.data.user?.role === 'peer';
    const filterKey = JSON.stringify([this.data.user?.id, this.data.user?.role, channel.getHeaderValue(), query]);
    const filtered = Object.keys(query).length > 0;
    const changed = filterKey !== this._filterKey;
    this._filterKey = filterKey;
    const window = windowFor(this.data.page, reset, !changed && keepPosition);
    this.setData({ loading: true, error: '', filtered, tags: tagsFor(this.data.filters), ...(changed ? { list: [], total: null, spotlight: [] } : {}) });
    try {
      const r = await api.shop.units({ view: 'cards', ...query, ...window, ...(includeHome ? { includeHome: true } : {}) });
      if (revision !== this._units) return;
      if (!reset && oldStamp && oldStamp !== r.stamp) return this.refresh(true);
      live.watch(this, r.stamp, () => this.refresh(true));
      if (this.data.filterVisible && oldStamp !== r.stamp) this.selectComponent('#filter')?.onRefreshStock();
      const patch = resultPatch(this.data.list, r, window, reset);
      const spotlight = reset && !filtered && !this.data.scoped ? highlights(patch.list.slice(0, 20)) : [];
      this.setData({
        ...patch, favoriteCount: r.favoriteCount || 0,
        ...(reset ? { spotlight, spotlightIndex: Math.min(this.data.spotlightIndex, Math.max(spotlight.length - 1, 0)) } : {})
      });
      if (includeHome) {
        try {
          const response=r.blocks ? r : await api.shop.home({ blocksOnly:true });
          if (revision === this._units) this.applyBanners(response.blocks,response.homeNow);
        } catch (_) { if (revision === this._units) this.applyBanners([]); }
      }
    } catch (e) {
      if (revision === this._units) this.setData({ error: e.message || '暂时无法查看现货',
        ...(reset ? { list: [], total: null, hasMore: false, spotlight: [] } : {}) });
    } finally { if (revision === this._units) this.setData({ loading: false }); }
  },
  onBrandTap(e) {
    return this.setFilters(applyBrandTile(this.data.filters, e.currentTarget.dataset.key));
  },
  onBrandImageLoad(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ brandImagesReady: { ...this.data.brandImagesReady, [key]: true } });
  },
  onTilePage(e) { this.setData({ tilePage: e.detail.current }); },
  onTileDot(e) { this.setData({ tilePage: Number(e.currentTarget.dataset.index) }); },
  setFilters(filters) {
    this.setData({ filters });
    const load = this.loadUnits(true);
    const focus = () => {
      if (this._visible && !this.data.filterVisible) wx.pageScrollTo({
        selector: '#filter-anchor',
        offsetTop: -this.data.titleBottom - this.data.searchHeight * wx.getWindowInfo().windowWidth / 750,
        duration: 180
      });
    };
    if (wx.nextTick) wx.nextTick(focus);
    return load;
  },
  onFilterChange(e) { return this.setFilters(e.detail); },
  onRemoveTag(e) { return this.setFilters(removeTag(this.data.filters, e.currentTarget.dataset.key)); },
  onReset() { return this.setFilters(EMPTY_FILTERS); },
  onFilterOverlay(e) {
    const { open } = e.detail;
    this.getTabBar?.()?.setHidden?.(open);
    this.setData({ filterRaised: !!open, filterVisible: !!open });
  },
  onSelectionUnavailable() { this.refresh(true); },
  onBrowseAll() {
    channel.clear();
    selection.sync(this);
    this._context = '';
    this.setData({ filters: EMPTY_FILTERS });
    return this.refresh();
  },
  onSearchTap() { this.$go(ROUTES.SEARCH); },
  onUnitSelect(e) { this.$go(ROUTES.PRODUCT, { id: e.currentTarget.dataset.id || e.detail.id }); },
  onShareAppMessage() {
    const s = channel.getHeaderValue();
    const fallback = { title: brandTitle, path: ROUTES.SHOP, imageUrl: '/assets/images/share-cover.png' };
    if (!s) return fallback;
    const { card } = require('../../utils/share');
    // 核验超时、断网或分享刚被撤销时保留原入口。接收页按原渠道重新查验。
    const scoped = { ...fallback, path: ROUTES.COLLECTION + '?s=' + s };
    const promise = api.share.resolve(s, true).then(link => link?.shareId === s ? card(link) : scoped).catch(() => scoped);
    return { ...scoped, promise };
  }
});
