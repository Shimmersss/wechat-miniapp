const { createPage } = require('../../utils/page');
const api = require('../../api/index');
const { brandAssetsBaseUrl, brandTitle, backend } = require('../../config/index');
const { titleLayout } = require('../../utils/window');
const live = require('../../utils/shop-live');
const posters = require('../../utils/home-poster');
const selection = require('../../utils/shop-selection');
const events = require('../../utils/events');
const { snapshot, save } = require('../../utils/shop-snapshot');
const channel = require('../../utils/channel');
const { ROUTES } = require('../../utils/router');
const { windowFor, cardPatch } = require('../../utils/shop-page');
const { render } = require('../../utils/shop-render');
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

function featured(data, list, blocks) {
  const spotlight = blocks.length || data.filtered || data.scoped ? [] : highlights(list.slice(0, 20));
  return { spotlight, spotlightIndex: Math.min(data.spotlightIndex, Math.max(spotlight.length - 1, 0)) };
}

// 首次只挂载当前和相邻两张，循环播放时保留已挂载的图片，避免反复请求相同签名地址。
function slides(data, homeBlocks, homeSlide) {
  const n = homeBlocks.length;
  const posterReady = n <= 3 ? [] : homeBlocks.map((item, i) => {
    if (i === homeSlide || (i + 1) % n === homeSlide || i === (homeSlide + 1) % n) return true;
    const old = data.homeBlocks[i];
    return !!data.posterReady[i] && old?.id === item.id && old.imageUrl === item.imageUrl;
  });
  return { homeBlocks, homeSlide, posterReady };
}

createPage({
  ...selection.methods,...posters.methods,
  data: {
    ...selection.defaults,
    titleTop: 44, titleHeight: 46, titleRight: 108, titleBottom: 90, homeSize: 'full', searchHeight: 106, inlineSearch: false,
    homeBlocks: [], homeSlide: 0, posterReady: [], readingBanner:null, posterExpanded:false,
    spotlight: [], spotlightIndex: 0, tilePage: 0, tilePages: brandTiles(brandAssetsBaseUrl, backend === 'vps'),
    brandImagesReady: {}, moreBrands: false, filters: EMPTY_FILTERS, tags: [], filterRaised: false, filtered: false,
    list: [], page: 1, total: null, hasMore: false, loading: true, error: '', filterVisible: false
  },
  onLoad() {
    this._context = selection.attach(this).shareId;
    const blocks = this._context ? [] : posters.current(snapshot('banners'));
    render(this, { ...titleLayout(), ...slides(this.data, blocks, 0) });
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
    this._listStamp = null;
    live.stop(this);
    this._dirty = true;
    const peer = this.data.user?.role === 'peer';
    this.setData({ list: [], spotlight: [], total: null, hasMore: false, page: 1,
      ...(this._peer !== peer ? { filters: EMPTY_FILTERS, tags: [] } : {}) });
    if (this._visible) return this.refresh();
  },
  onResize() {
    const next = titleLayout();
    render(this, { ...next, posterExpanded: next.homeSize === 'short' && this.data.posterExpanded });
  },
  onShow() {
    live.show(this);
    const source = selection.sync(this).shareId;
    this._visible = true;
    if (source !== this._context) {
      this._context = source;
      clearTimeout(this._expiry);
      this.onCloseBanner();
      this.selectComponent('#filter')?.close();
      this.setData({ filters: EMPTY_FILTERS, tags: [], homeBlocks: [], homeSlide: 0, posterReady: [], spotlight: [], list: [], total: null });
      return this.refresh();
    }
    if (this.data.homeBlocks.length) this.refreshBanners(this.data.homeBlocks);
    if (this._dirty || this._returning) return this.refresh(true);
  },
  onHide() {
    clearTimeout(this._expiry);
    this.onCloseBanner();
    this._units++;
    live.hide(this);
    this._visible = false;
    this._returning = true;
    this.selectComponent('#filter')?.close();
  },
  onUnload() {
    clearTimeout(this._expiry);
    clearTimeout(this._brandTimer);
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
    return this.loadUnits(true, keepPosition === true);
  },
  onReachBottom() { if (this.data.hasMore && !this.data.error && !this.data.filterVisible) this.loadUnits(false); },
  onRetry() {
    if (this.data.loading || !this.data.error) return;
    return this.retryReset || !this.data.list.length ? this.refresh() : this.loadUnits(false);
  },
  applyBanners(blocks,now,patch) {
    this._posterClock=Number.isFinite(now)?now-Date.now():0;
    const source=Array.isArray(blocks)?blocks:[];
    // 定时海报只在当前联网会话内展示，避免下次启动先看到过期内容。
    this.refreshBanners(source,patch);
    save('banners',source.filter(item=>!item.startAt && !item.endAt));
  },
  refreshBanners(rows, patch = {}) {
    const now=Date.now()+(this._posterClock || 0);
    const homeBlocks=posters.current(rows,now);
    const {homeSlide,homeBlocks:old,readingBanner}=this.data;
    const index=homeBlocks.findIndex(b=>b.id===old[homeSlide]?.id);
    if (readingBanner && !homeBlocks.some(b=>b.id===readingBanner.id && b.body===readingBanner.body && b.title===readingBanner.title && b.keyword===readingBanner.keyword))
      this.onCloseBanner();
    // 商品与海报同次更新。门店海报生效时不挂载速览图，到期再由当前列表生成。
    const current = index >= 0 ? index : Math.min(homeSlide, Math.max(homeBlocks.length - 1, 0));
    render(this, { ...patch, ...featured(this.data, patch.list || this.data.list, homeBlocks),
      ...slides(this.data, homeBlocks, current) });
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
  onHomeSlide(e) {
    const index = e.detail.current;
    if (this.data.homeBlocks[index]) render(this, slides(this.data, this.data.homeBlocks, index));
  },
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
  async loadUnits(reset, keepPosition = false, filters = this.data.filters, throughPage = this.data.page) {
    if (this.data.loading && !reset) return;
    // 翻页开始时会停止轮询，失败重试仍需核对现有卡片的库存版本。
    const oldStamp = this._listStamp;
    live.stop(this);
    const revision = this._units = (this._units || 0) + 1;
    const favoriteRevision = this._favoriteRevision;
    const source = channel.getHeaderValue();
    const includeHome = reset && !source;
    const query = toQuery(filters);
    this._peer = this.data.user?.role === 'peer';
    const filterKey = JSON.stringify([this.data.user?.id, this.data.user?.role, source, query]);
    const filtered = Object.keys(query).length > 0;
    const changed = filterKey !== this._filterKey;
    this._filterKey = filterKey;
    const window = windowFor(throughPage, reset, !changed && keepPosition);
    render(this, { loading: true, error: '', scoped: !!source, filters, filtered, tags: tagsFor(filters),
      ...(changed ? { list: [], page: 1, hasMore: false, total: null, spotlight: [] } : {}) });
    try {
      const r = await api.shop.units({ view: 'cards', ...query, ...window, ...(includeHome ? { includeHome: true } : {}) });
      if (revision !== this._units || source !== channel.getHeaderValue()) return;
      // 在途读取可能早于收藏确认。只复核新列表，不重发收藏操作。
      if (favoriteRevision !== this._favoriteRevision || (!reset && oldStamp && oldStamp !== r.stamp)) {
        if (!this._shopHidden) return this.refresh(true);
        return;
      }
      const cards = cardPatch(this.data.list, r, window, reset);
      if (!cards) return this.loadUnits(true, true, filters, window.page);
      this._listStamp = r.stamp;
      live.watch(this, r.stamp, () => this.refresh(true));
      if (this.data.filterVisible && oldStamp !== r.stamp) this.selectComponent('#filter')?.onRefreshStock();
      const patch = { ...cards, favoriteCount: r.favoriteCount || 0, loading: false };
      if (includeHome && r.blocks) return this.applyBanners(r.blocks, r.homeNow, patch);
      render(this, { ...patch, ...(reset ? featured(this.data, patch.list, this.data.homeBlocks) : {}) });
      if (includeHome && !this._shopHidden) {
        const active = () => revision === this._units && !this._shopHidden && !channel.getHeaderValue();
        try {
          const response = await api.shop.home({ blocksOnly:true });
          if (active()) this.applyBanners(response.blocks,response.homeNow);
        } catch (_) { if (active()) this.applyBanners([]); }
      }
    } catch (e) {
      if (revision !== this._units || source !== channel.getHeaderValue()) return;
      this.retryReset = reset;
      this.setData({ loading: false, error: e.message || '暂时无法查看现货',
        ...(reset ? { list: [], total: null, hasMore: false, spotlight: [] } : {}) });
    }
  },
  onBrandTap(e) {
    return this.setFilters(applyBrandTile(this.data.filters, e.currentTarget.dataset.key));
  },
  onBrandImageError(e) {
    const { group, index, key, src } = e.currentTarget.dataset;
    const tile = this.data.tilePages[group]?.tiles[index];
    if (!tile || tile.key !== key || !src || src !== tile.image || !src.endsWith('?format=webp')) return;
    this.setData({ [`tilePages[${group}].tiles[${index}].image`]: src.split('?')[0] });
  },
  onBrandImageLoad(e) {
    const key = e.currentTarget.dataset.key;
    if (this.data.brandImagesReady[key]) return;
    if (!this._readyBrands) this._readyBrands = { ...this.data.brandImagesReady };
    this._readyBrands[key] = true;
    if (this._brandTimer != null) return;
    // 多张图从缓存同时命中时，同一帧只移除一轮占位图。
    this._brandTimer = setTimeout(() => {
      this._brandTimer = null;
      this.setData({ brandImagesReady: this._readyBrands });
      this._readyBrands = null;
    }, 16);
  },
  onTilePage(e) {
    const tilePage = e.detail.current;
    render(this, { tilePage, moreBrands: this.data.moreBrands || tilePage > 0 });
  },
  onTileDot(e) { this.onTilePage({ detail: { current: Number(e.currentTarget.dataset.index) } }); },
  setFilters(filters) {
    const load = this.loadUnits(true, false, filters);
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
