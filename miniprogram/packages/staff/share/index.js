const { createPage } = require('../../../utils/page');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { scan, unitCode } = require('../../../utils/scan');
const { can } = require('../../../utils/permission');
const theme = require('../../../utils/theme');
const api = require('../../../api/index');
const { windowFor, resultPatch } = require('../../../utils/shop-page');
const { LIMIT, decorate, selection, reconcile, addPage } = require('./choice');

createPage({
  requireStaff: true, permission: PERM.SHARE,
  data: {
    channel: 'customer', canPeer: false, canScan: false, dark: false,
    keyword: '', list: [], total: null, page: 1, hasMore: false, loading: true, error: '',
    ...selection([]), review: false, checking: false, saving: false, issue: '', needsCheck: false, savedId: '',
    limit: LIMIT, available: 0
  },
  onLoad(query) {
    this._catalog = this._check = 0;
    const canPeer = this.data.user.visibleFields?.includes('wholesalePrice') || false;
    const initial = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(query.unitId || '') ? query.unitId.toLowerCase() : '';
    this.setData({
      canPeer, channel: canPeer && query.channel === 'peer' ? 'peer' : 'customer',
      canScan: can(this.data.user, PERM.INVENTORY_VIEW),
      ...(initial ? { ...selection([{ id: initial, name: '所选设备' }]), review: true } : {})
    });
  },
  onShow() {
    this.setData({ dark: theme.get() === 'dark' });
    if (this.data.saving) return;
    if (this.data.review) return this.verify();
    return this.search(true, true);
  },
  onHide() { this.invalidate(); },
  onUnload() { this.invalidate(); },
  invalidate() {
    this._catalog++;
    this._check++;
    clearTimeout(this._timer);
  },
  onPullDownRefresh() {
    if (this.data.saving) return wx.stopPullDownRefresh();
    const task = this.data.review ? this.verify() : this.search();
    return task.finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (!this.data.review && this.data.hasMore && !this.data.loading && !this.data.error) return this.search(false);
  },
  onKeyword(e) {
    this._catalog++;
    clearTimeout(this._timer);
    this.setData({ keyword: e.detail.value, loading: true, list: [], total: null, error: '' });
    this._timer = setTimeout(() => this.search(), 260);
  },
  onSearch() { return this.search(); },
  onClear() { this.setData({ keyword: '' }); return this.search(); },
  onRetry() { return this.search(!this.data.list.length, false); },
  async onScan() {
    if (!this.data.canScan) return;
    try {
      const keyword = unitCode(await scan());
      if (!keyword || !this.__authOk || this.data.review) return;
      this.setData({ keyword });
      return this.search();
    } catch (e) {
      if (!/cancel/i.test(e.errMsg || '')) this.$toast(e.message || '扫码未完成');
    }
  },
  async search(reset = true, keep = false) {
    if (this.data.review) return;
    clearTimeout(this._timer);
    const version = ++this._catalog;
    const { keyword, channel, page, list } = this.data;
    const q = { keyword: keyword.trim(), channel };
    const key = JSON.stringify(q);
    const newQuery = key !== this._key;
    this._key = key;
    const request = windowFor(page, reset, !newQuery && keep);
    this.setData({ loading: true, error: '', ...((newQuery || reset && !keep) ? { list: [], total: null, hasMore: false } : {}) });
    try {
      const res = await api.share.candidates({ ...q, ...request });
      if (!this.valid() || version !== this._catalog) return;
      res.list = res.list.map(decorate);
      this.setData(resultPatch(list, res, request, reset));
      this.setAvailable();
    } catch (e) {
      if (this.valid() && version === this._catalog) this.setData({ error: e.message || '设备读取失败' });
    } finally {
      if (this.valid() && version === this._catalog) this.setData({ loading: false });
    }
  },
  valid() { return this.__authOk && this.__visible; },
  setAvailable() {
    const { list, order, chosen } = this.data;
    this.setData({ available: Math.min(LIMIT - chosen.length, list.filter(u => !order[u.id]).length) });
  },
  update(rows) {
    this.setData({ ...selection(rows), savedId: '', issue: '', needsCheck: false });
    this.setAvailable();
  },
  onChannel(e) {
    const channel = e.currentTarget.dataset.channel;
    if (this.data.channel === channel || this.data.saving || (channel !== 'customer' && !this.data.canPeer)) return;
    this.invalidate();
    // 切换渠道只带走原选择顺序，重新从当前渠道取价、说明和图片。
    this.update(this.data.chosen.map(({ id, name }) => ({ id, name })));
    this.setData({ channel, list: [], hasMore: false, total: null, error: '' });
    if (this.data.review) return this.verify();
    return this.search();
  },
  onToggle(e) {
    if (this.data.loading && !this.data.list.length) return;
    const { chosen, list, order } = this.data;
    const unit = list[e.currentTarget.dataset.index];
    if (!unit || this.data.review) return;
    if (order[unit.id]) return this.update(chosen.filter(u => u.id !== unit.id));
    if (chosen.length >= LIMIT) return this.$toast('每个合集最多 50 台');
    this.update(chosen.concat(unit));
  },
  onAddVisible() {
    if (this.data.available) this.update(addPage(this.data.chosen, this.data.list));
  },
  onHistory() { if (!this.data.saving) this.$go(ROUTES.SHARES); },
  onReview() {
    if (!this.data.chosen.length || this.data.review) return;
    this.invalidate();
    this._position = this._scroll || 0;
    this.setData({ review: true });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    return this.verify();
  },
  onPageScroll({ scrollTop }) { this._scroll = scrollTop; },
  onBackToPick() {
    if (this.data.saving) return;
    this.invalidate();
    this.setData({ review: false, issue: '', needsCheck: false, checking: false, savedId: '' });
    return this.search(true, true).then(() => {
      if (this.valid() && !this.data.review) wx.pageScrollTo({ scrollTop: this._position || 0, duration: 0 });
    });
  },
  async verify() {
    const { channel, chosen } = this.data;
    if (!chosen.length || this.data.saving) return;
    const version = ++this._check;
    this.setData({ checking: true, issue: '', needsCheck: true });
    try {
      const saved = this.data.savedId;
      const [result, active] = await Promise.all([
        api.share.candidates({ channel, ids: chosen.map(u => u.id).join(',') }),
        saved ? api.share.resolve(saved, true).catch(e => {
          if ([403, 404, 410].includes(e.code)) return null;
          throw e;
        }) : null
      ]);
      if (!this.valid() || version !== this._check) return;
      const rows = reconcile(chosen, result.list);
      const outdated = rows.some(u => u.changed || u.unavailable);
      this.setData({ ...selection(rows), needsCheck: false, savedId: outdated || !active ? '' : saved });
    } catch (e) {
      if (this.valid() && version === this._check) this.setData({ issue: e.message || '无法核对所选设备' });
    } finally {
      if (this.valid() && version === this._check) this.setData({ checking: false });
    }
  },
  edit(rows) {
    if (this.data.saving || this.data.checking || this.data.needsCheck) return;
    this.update(rows);
    if (!rows.length) return this.onBackToPick();
  },
  onRemove(e) { return this.edit(this.data.chosen.filter(u => u.id !== e.currentTarget.dataset.id)); },
  onRemoveUnavailable() { return this.edit(this.data.chosen.filter(u => !u.unavailable)); },
  onFirst(e) {
    const rows = this.data.chosen.slice();
    const index = rows.findIndex(u => u.id === e.currentTarget.dataset.id);
    if (index < 1) return;
    rows.unshift(rows.splice(index, 1)[0]);
    this.edit(rows);
    wx.pageScrollTo({ scrollTop: 0, duration: 180 });
  },
  async onCreate() {
    const { saving, checking, review, channel, chosen, savedId, unavailable, needsCheck } = this.data;
    if (!this.valid() || !review || saving || checking || !chosen.length || unavailable || needsCheck) return;
    if (savedId) return this.$go(ROUTES.POSTER, { s: savedId });
    this.setData({ saving: true, issue: '' });
    try {
      const link = await api.share.createLink({
        channel, unitIds: chosen.map(u => u.id), versions: chosen.map(u => u.priceVersion)
      });
      if (!this.__authOk) return;
      this.setData({ savedId: link.shareId });
      if (this.valid()) this.$go(ROUTES.POSTER, { s: link.shareId });
    } catch (e) {
      if (!this.__authOk) return;
      const unknown = !e.code || e.code < 0 || e.code >= 500;
      this.setData({ needsCheck: true, issue: unknown ? '未收到生成结果，请先到「我的分享」查看' : e.message || '分享未生成' });
    } finally {
      if (this.__authOk) this.setData({ saving: false });
    }
  }
});
