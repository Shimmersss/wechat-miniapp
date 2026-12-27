const { submission } = require('./unit-action');
const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { UNIT_STATUS } = require('../../../constants/status');
const { can } = require('../../../utils/permission');
const { scan, unitCode } = require('../../../utils/scan');
const { confirmSensitive } = require('../../../utils/confirm');
const theme = require('../../../utils/theme');
const events = require('../../../utils/events');
const { BATCH_LIMIT } = require('./label-limit');
const { PIN_LIMIT } = require('../shop-sort/config');
const { unitTail, selectionState, selectionItem, reviewSearch, batchAction, toggleBatch } = require('./selection');
const { pageRows, batchText, selectionPatch, listPatch, sameFields } = require('./list-data');

const filters = [
  { value: '', label: '全部' }, { value: 'in_stock', label: '在库' },
  { value: 'today_sold', label: '今日已售' },
  ...['sold', 'recheck', 'locked', 'repairing', 'loaned_out', 'borrowed_in', 'returned', 'withdrawn']
    .map(value => ({ value, label: UNIT_STATUS[value].label }))
];
const sorts = [
  { value: '', label: '最新入库' }, { value: 'oldest', label: '库龄最长' },
  { value: 'low', label: '零售价从低到高' }, { value: 'high', label: '零售价从高到低' }
];
const sharingOptions = [
  { value: '', label: '不限' }, { value: 'shop', label: '商城展示' }, { value: 'peer', label: '同行可见' },
  { value: 'agent', label: '可代理转发' }, { value: 'agent_off', label: '未开代理' }, { value: 'private', label: '仅店内' }
];
const conditionOptions = [
  { value: '', label: '不限' }, { value: 'used', label: '二手' }, { value: 'new', label: '全新' }
];
const emptyFilter = { model: null, ageingOver: '', minPrice: '', maxPrice: '', noSerial: false, sharing: '', condition: '' };
const pickTypes = {
  sell: { title: '手动出库', hint: '确认收款后扣减库存', submit: '去收银', limit: 100 },
  pos: { title: '添加到收银单', hint: '仅显示在库可售设备', submit: '加入收银单', limit: 100 },
  pin: { title: '置顶设备', hint: '按勾选顺序添加，发布后生效', submit: '加入编排', limit: PIN_LIMIT },
  repair: { title: '选择本店送修设备', hint: '仅可送修在库自有设备', submit: '送修此台', limit: 1 },
  loan: { title: '选择出借设备', hint: '仅可出借在库自有设备', submit: '加入出借单', limit: 50 },
  label: { title: '打印标签', hint: '每台一页，按勾选顺序排列', submit: '核对标签', limit: BATCH_LIMIT },
  agent: { title: '代理转发', hint: '批量调整在库设备的转发权限', limit: 100 }
};

function filterTags({ model, ageingOver, minPrice, maxPrice, noSerial, sharing, condition }, lotId) {
  const result = [];
  if (lotId) result.push({ key: 'lotId', value: '同批入库' });
  if (model) result.push({ key: 'model', value: model.name });
  if (ageingOver !== '') result.push({ key: 'ageingOver', value: '库龄 ≥ ' + ageingOver + ' 天' });
  if (minPrice !== '' || maxPrice !== '') result.push({ key: 'price', value: (minPrice || '0') + ' 至 ' + (maxPrice || '不限') + ' 元' });
  if (sharing) result.push({ key: 'sharing', value: sharingOptions.find(x => x.value === sharing).label });
  if (condition) result.push({ key: 'condition', value: conditionOptions.find(x => x.value === condition).label });
  if (noSerial) result.push({ key: 'noSerial', value: '无串码' });
  return result;
}

createPage({
  ...submission,
  requireStaff: true, permission: PERM.INVENTORY_VIEW,
  data: {
    receipt: null, receiptError: '', receiptBusy: false,
    list: [], page: 0, hasMore: false, loading: false, error: '', keyword: '', counts: {}, total: 0,
    statusMap: UNIT_STATUS, filters, activeFilter: '', summary: null, filter: emptyFilter, lotId: '',
    sorts, sortIndex: 0, sharingOptions, conditionOptions,
    panel: '', draft: emptyFilter, tags: [], dark: false,
    canInbound: false, canStocktake: false, canSell: false, canShare: false, canLabel: false,
    picking: false, pickMode: '', pickFor: '', pick: {}, saving: false, reviewNote: '', excluded: {}, batchText: '',
    ...selectionState([]), ...reviewSearch([]), reviewSize: 0
  },

  onLoad(query) {
    const user = this.data.user;
    const canSell = can(user, PERM.SALES_CREATE);
    const allowed = { label: can(user, PERM.LABEL_PRINT), pos: canSell, repair: can(user, PERM.REPAIR_HANDLE), loan: can(user, PERM.LOAN_MANAGE), pin: user.role === 'boss' && can(user, PERM.SHARE) };
    const pickFor = allowed[query.pick] === true ? query.pick : '';
    const filter = { ...emptyFilter, ageingOver: query.ageingOver || '' };
    if (query.modelId && !pickFor) {
      let name;
      try { name = decodeURIComponent(query.modelName || '所选型号'); } catch (_) { name = '所选型号'; }
      filter.model = { id: query.modelId, name };
    }
    const lotId = query.lotId || '';
    this.revision = 0;
    this.setData({
      filter, lotId, tags: filterTags(filter, lotId), dark: theme.get() === 'dark',
      activeFilter: filters.some(f => f.value === query.status) ? query.status : '',
      canInbound: can(user, PERM.INBOUND), canStocktake: can(user, PERM.STOCKTAKE),
      canSell, canShare: can(user, PERM.SHARE), canLabel: can(user, PERM.LABEL_PRINT),
      canEditTemplate: user.role === 'boss', canSoldLedger: can(user, [PERM.STATS_VIEW, PERM.SALES_CREATE, PERM.REFUND])
    });
    this.offModel = events.on('inventory:model-selected', model => {
      const pages = getCurrentPages();
      if (pages[pages.length - 2] === this && this.data.panel === 'filter') this.setData({ 'draft.model': model });
    });
    if (pickFor) return this.startPicking(pickFor, pickFor);
    return this.load(true);
  },

  onShow() {
    if (!this.data.saving && !this.data.receiptBusy) this.syncReceipt();
    const dark = theme.get() === 'dark';
    if (this.data.dark !== dark) this.setData({ dark });
    return this.resumeListing();
  },
  onHide() { clearTimeout(this.typing); },
  onUnload() {
    this.destroyed = true;
    this.cardIndex = null;
    this.scanning = null;
    this.scannedKeyword = '';
    clearTimeout(this.typing);
    if (this.offModel) this.offModel();
  },
  onReconnect() { return this.resumeListing(true); },
  resumeListing(force = false) {
    if (!this.__authOk || !this.__visible || this.__needsVerification || this.data.panel || this.data.saving) return;
    // 相机回调与 onShow 顺序不定。等两者都到齐再读一次库存，不先查原条件。
    if (this.scanning) {
      this.scanning.canRetry = true;
      this.scanning.refresh = this.scanning.refresh || force || this.loaded;
      return this.scheduleSearch();
    }
    if (this.scannedKeyword) {
      this.setData({ keyword: this.scannedKeyword });
      return this.load(true);
    }
    if (this.pendingSearch) return this.load(true);
    if (force || this.loaded) return this.load(true, true);
  },
  scheduleSearch() {
    clearTimeout(this.typing);
    const attempt = this.scanning;
    this.typing = setTimeout(() => {
      if (!this.__authOk || !this.__visible || this.__needsVerification || this.scanning !== attempt) return;
      // 若原生相机没有回调，恢复待查输入并允许重扫。未主动改条件时，稍后返回的扫码仍有效。
      if (attempt) attempt.canRetry = true;
      if (this.data.panel || this.data.saving || !(this.pendingSearch || attempt?.refresh)) return;
      if (attempt) attempt.refresh = false;
      this.load(true, !this.pendingSearch, attempt);
    }, attempt ? 1200 : 320);
  },
  onPullDownRefresh() {
    if (this.data.panel || this.data.saving) return wx.stopPullDownRefresh();
    return this.load(true).finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (!this.scanning?.refresh && !this.data.panel && this.data.hasMore && !this.data.loading && !this.data.error) this.load(false);
  },

  async load(reset, keepPosition = false, waitingScan = null) {
    clearTimeout(this.typing);
    if (!this.__authOk || this.destroyed) return;
    // 首次 onLoad 早于 onShow。普通隐藏和断线核验中的新条件交给页面工厂恢复后读取。
    const deferred = this.__visible === false || this.__needsVerification;
    if (reset) {
      this.scanning = waitingScan;
      this.scannedKeyword = '';
      this.pendingSearch = !!deferred;
    }
    const revision = ++this.revision;
    if (deferred) return;
    const page = reset ? 1 : this.data.page + 1;
    const pages = reset && keepPosition ? Math.max(1, Math.min(this.data.page, 5)) : 1;
    if (reset) {
      const { keyword, filter, lotId, activeFilter } = this.data;
      const { model, ageingOver, minPrice, maxPrice, noSerial, sharing, condition } = filter;
      this.applied = { keyword: unitCode(keyword), modelId: model?.id, lotId, status: activeFilter,
        sort: sorts[this.data.sortIndex].value, sharing, condition, ageingOver, minPrice, maxPrice, noSerial: noSerial || undefined };
    }
    const clearList = reset && !keepPosition;
    if (clearList) this.cardIndex = null;
    this.setData({ loading: true, error: '', ...(clearList ? { list: [], total: 0, hasMore: false, batchText: '' } : {}) });
    try {
      const res = await api.inventory.cards({ ...this.applied, page, pageSize: 20 * pages });
      if (!this.__authOk || this.destroyed || revision !== this.revision) return;
      const { added, index } = pageRows(res.list, this.data, reset ? undefined : this.currentIndex());
      const summary = res.summary || null;
      const counts = res.counts || {};
      const wide = summary && (summary.retailTotal >= 1000000 || summary.costTotal >= 1000000);
      const current = reset ? Math.max(1, Math.min(pages, Math.ceil(res.total / 20))) : page;
      const patch = listPatch(this.data.list, added, reset);
      if (!sameFields(this.data.counts, counts)) patch.counts = counts;
      if (!sameFields(this.data.summary, summary)) patch.summary = summary;
      const state = { loading: false, page: current, total: res.total, wide,
        hasMore: res.list.length > 0 && current * 20 < res.total, batchText: batchText(index, this.data) };
      for (const key of Object.keys(state)) if (state[key] !== this.data[key]) patch[key] = state[key];
      this.cardIndex = index;
      this.setData(patch);
      this.loaded = true;
    } catch (error) {
      if (this.__authOk && !this.destroyed && revision === this.revision) {
        this.retryReset = reset;
        this.setData({ loading: false, error: error.message || '库存读取失败' });
      }
    }
  },

  onRetry() { return this.load(this.retryReset); },
  onSoldLedger() { if (this.data.canSoldLedger) this.$go(ROUTES.SALES_UNITS); },
  onKeyword(e) {
    if (!this.__authOk) return;
    this.scanning = null;
    this.scannedKeyword = '';
    this.pendingSearch = true;
    this.revision++;
    this.setData({ keyword: e.detail.value, loading: true, batchText: '', error: '' });
    this.scheduleSearch();
  },
  onClearKeyword() { this.setData({ keyword: '' }); return this.onSearch(); },
  onSearch() { return this.load(true); },
  async onScan() {
    if (!this.__authOk || !this.__visible || (this.scanning && !this.scanning.canRetry) || this.data.panel || this.data.saving) return;
    this.scannedKeyword = '';
    const attempt = { refresh: !!this.scanning?.refresh };
    this.scanning = attempt;
    this.scheduleSearch();
    try {
      const keyword = unitCode(await scan());
      if (keyword && this.__authOk && this.scanning === attempt) this.scannedKeyword = keyword;
    } catch (e) {
      if (this.__authOk && this.scanning === attempt && !/cancel/i.test(e.errMsg || '')) this.$toast('扫码失败，可输入设备编号或串码');
    }
    if (this.scanning !== attempt) return;
    clearTimeout(this.typing);
    this.scanning = null;
    if (this.scannedKeyword || this.pendingSearch || attempt.refresh)
      return this.resumeListing(attempt.refresh);
  },
  onFilterTap(e) {
    const activeFilter = e.currentTarget.dataset.value;
    if (activeFilter === this.data.activeFilter) return;
    this.setData({ activeFilter });
    return this.load(true);
  },
  onSort(e) {
    const sortIndex = Number(e.detail.value);
    if (!sorts[sortIndex] || sortIndex === this.data.sortIndex) return;
    this.setData({ sortIndex });
    return this.load(true);
  },
  onFilterOption(e) {
    const { key, value } = e.currentTarget.dataset;
    this.setData({ ['draft.' + key]: value });
  },
  onUnshared() {
    const filter = this.data.filter;
    return this.applyFilter({ ...filter, sharing: filter.sharing === 'agent_off' ? '' : 'agent_off' });
  },
  onOpenFilter() { this.setData({ panel: 'filter', draft: { ...this.data.filter } }); },
  onClosePanel() {
    this.reviewUndo = [];
    this.setData({ panel: '', ...reviewSearch([]), reviewSize: 0,
      reviewNote: this.data.reviewSize > this.data.selectedCount ? '' : this.data.reviewNote });
    if (this.pendingSearch || this.scannedKeyword || this.scanning?.refresh) return this.resumeListing();
  },
  onChooseModel() { this.$go(ROUTES.TEMPLATES, { select: '1', from: 'inventory' }); },
  onClearModel() { this.setData({ 'draft.model': null }); },
  onToggleNoSerial() { this.setData({ 'draft.noSerial': !this.data.draft.noSerial }); },
  onFilterInput(e) { this.setData({ ['draft.' + e.currentTarget.dataset.field]: e.detail.value }); },
  applyFilter(filter, lotId = this.data.lotId) {
    this.setData({ panel: '', filter, lotId, tags: filterTags(filter, lotId) });
    return this.load(true);
  },
  onApplyFilter() {
    const { minPrice, maxPrice, ageingOver } = this.data.draft;
    if (ageingOver !== '' && (!/^\d+$/.test(String(ageingOver)) || Number(ageingOver) > 36500)) return this.$toast('库龄须为 0～36500 天整数');
    if ([minPrice, maxPrice].some(v => v !== '' && !/^\d{1,12}(\.\d{1,2})?$/.test(String(v)))) return this.$toast('请输入有效金额，最多两位小数');
    if (minPrice !== '' && maxPrice !== '' && Number(minPrice) > Number(maxPrice)) return this.$toast('最低价不能高于最高价');
    return this.applyFilter({ ...this.data.draft });
  },
  onResetDraft() { this.setData({ draft: { ...emptyFilter } }); },
  onClearFilters() {
    this.setData({ keyword: '', activeFilter: this.data.picking && this.data.pickMode !== 'label' ? 'in_stock' : '' });
    return this.applyFilter({ ...emptyFilter }, '');
  },
  onRemoveTag(e) {
    const { key } = e.currentTarget.dataset;
    const filter = { ...this.data.filter };
    if (key === 'lotId') return this.applyFilter(filter, '');
    if (key === 'price') filter.minPrice = filter.maxPrice = '';
    else filter[key] = emptyFilter[key];
    return this.applyFilter(filter);
  },
  onImageError(e) {
    const { id, index } = e.currentTarget.dataset;
    if (this.data.list[index]?.id === id) this.setData({ ['list[' + index + '].thumbUrl']: '' });
  },

  startPicking(mode, pickFor = '') {
    const pages = getCurrentPages();
    const existing = pickFor ? pages[pages.length - 2]?.inventoryExclusions?.() || [] : [];
    const excluded = {};
    existing.forEach(id => { excluded[id] = true; });
    const pick = { ...pickTypes[mode], limit: Math.max(0, pickTypes[mode].limit - existing.length) };
    this.previousFilter = this.data.activeFilter;
    this.setData({ picking: true, reviewNote: '', pickFor, pickMode: mode, pick, excluded, ...selectionState([]),
      activeFilter: mode === 'label' ? this.data.activeFilter : 'in_stock' });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    return this.load(true);
  },
  onStartPick() { if (this.data.canSell) return this.startPicking('sell'); },
  onStartAgent() {
    if (!this.data.canShare || this.blockedByReceipt()) return;
    this.preAgentSharing = this.data.filter.sharing;
    return this.startPicking('agent');
  },
  onStartLabel() { if (this.data.canLabel) return this.startPicking('label'); },
  finishPicking() {
    this.waitingBatch = '';
    this.reviewUndo = [];
    const filter = { ...this.data.filter };
    if (this.data.pickMode === 'agent') filter.sharing = this.preAgentSharing || '';
    this.setData({ picking: false, reviewNote: '', panel: '', pickMode: '', pickFor: '', excluded: {},
      filter, tags: filterTags(filter, this.data.lotId),
      activeFilter: this.previousFilter || '', ...selectionState([]), ...reviewSearch([]), reviewSize: 0 });
  },
  onCancelPick() {
    if (this.data.panel || this.data.saving || this.data.receiptBusy) return;
    if (this.data.pickFor) return this.$back();
    this.finishPicking();
    return this.load(true);
  },
  currentIndex() {
    if (this.cardIndex?.positions.size !== this.data.list.length)
      this.cardIndex = pageRows(this.data.list, this.data).index;
    return this.cardIndex;
  },
  updateSelection(rows, review) {
    if (this.data.pickMode === 'agent' && (this.data.receipt || this.data.receiptError))
      return this.$toast('请先核对上次库存操作');
    const state = selectionState(rows);
    const index = this.currentIndex();
    const patch = selectionPatch(index, this.data, state);
    const text = batchText(index, this.data, rows);
    if (text !== this.data.batchText) patch.batchText = text;
    if (!review && this.data.reviewNote) patch.reviewNote = '';
    if (!rows.length && !review && this.data.panel) patch.panel = '';
    this.setData({ ...patch, ...review });
  },
  onItemTap(e) {
    const { index, id } = e.currentTarget.dataset;
    const item = this.data.list[index];
    if (!item || (id && item.id !== id) || this.data.saving || this.data.panel) return;
    if (!this.data.picking) return this.$go(ROUTES.INVENTORY_DETAIL, { id: item.id });
    const { selectedRows, selected, pick, excluded } = this.data;
    if (excluded[item.id]) return this.$toast('已经选入，返回后可移除');
    if (selected[item.id]) return this.updateSelection(selectedRows.filter(row => row.id !== item.id));
    if (this.data.pickMode !== 'label' && item.status !== 'in_stock') return this.$toast('仅可选择在库可售设备');
    if (selectedRows.length >= pick.limit) return this.$toast('本次最多可选 ' + pick.limit + ' 台');
    this.updateSelection(selectedRows.concat(selectionItem(item)));
  },
  onSelectAll() {
    const { picking, panel, saving, batchText, selectedRows, list, pickMode, excluded, pick } = this.data;
    if (!picking || panel || saving || !batchText) return;
    this.updateSelection(toggleBatch(selectedRows, batchAction(list, pickMode, excluded, this.data, pick.limit)));
  },
  onReview() {
    if (this.data.selectedCount && !this.data.saving && !this.data.panel) this.showReview(this.data.reviewNote);
  },
  showReview(reviewNote) {
    this.reviewUndo = [];
    const reviewSize = this.data.selectedCount;
    this.setData({ panel: reviewSize ? 'review' : '', reviewSize, reviewNote, ...reviewSearch([]) });
  },
  onReviewInput(e) {
    if (this.data.panel === 'review') this.setData(reviewSearch(this.data.selectedRows, e.detail.value));
  },
  onResetReview() { this.setData(reviewSearch([])); },
  onRemoveSelected(e) { this.editReview('remove', e.currentTarget.dataset.id); },
  onClearSelected() { this.editReview('clear'); },
  onUndoSelected() { this.editReview('undo'); },
  editReview(action, id) {
    const { panel, selectedRows, reviewMatches, pickMode, receipt, receiptError, saving, receiptBusy } = this.data;
    if (!this.__authOk || panel !== 'review' || saving || receiptBusy || (pickMode === 'agent' && (receipt || receiptError))) return;
    // 只在本次抽屉内保留移除的脱敏行。按原位置逐步撤销，打印、置顶和回传顺序保持一致。
    const rows = selectedRows.slice();
    if (action === 'undo') {
      const last = this.reviewUndo.pop();
      if (!last) return;
      rows.splice(last.index, 0, ...last.items);
    } else if (action === 'clear') {
      if (!rows.length || reviewMatches) return;
      this.reviewUndo.push({ index: 0, items: rows.splice(0) });
    } else {
      const index = rows.findIndex(item => item.id === id);
      if (index < 0 || (reviewMatches && !reviewMatches[id])) return;
      this.reviewUndo.push({ index, items: rows.splice(index, 1) });
    }
    const review = reviewSearch(rows, this.data.reviewQuery);
    if (action === 'remove' && review.reviewMatches && !review.reviewFound) review.removedTail = unitTail(id);
    this.updateSelection(rows, review);
  },
  async reconcileSharing(ids, error) {
    let states;
    try {
      ({ states } = await api.inventory.checkShareAgent(ids));
    } catch (_) {
      if (this.__authOk) this.showReview('未能核对当前状态，已保留选择。请重新核对后再操作。');
      return;
    }
    if (!this.__authOk || this.data.pickMode !== 'agent') return;
    const kept = this.data.selectedRows.filter(row => typeof states[row.id] === 'boolean')
      .map(row => ({ ...row, flagChanged: row.shareAgent !== states[row.id], shareAgent: states[row.id] }));
    const missing = ids.length - kept.length;
    const changed = kept.filter(item => item.flagChanged).length;
    this.updateSelection(kept);
    this.showReview(([404,409].includes(Number(error.code)) ? '未写入本次修改。' : '未收到回执，已重新核对。')
      + (missing ? '已移除 ' + missing + ' 台不可选设备。' : '')
      + (changed ? changed + ' 台转发状态已变化。' : '')
      + (kept.length ? '已保留其余选择。' : ''));
    await this.load(true);
  },
  async receiptResolved(row, result) {
    const batch = row.operation === 'flags.batch';
    if (result && batch && this.data.pickMode === 'agent' && this.waitingBatch === row.requestKey) this.finishPicking();
    this.waitingBatch = '';
    const note = result
      ? (batch ? (result.shareAgent ? '已开启' : '已关闭') + ' ' + result.updated + ' 台代理转发' : row.label + '已完成')
      : '原提交未写入，编号已关闭';
    if (this.__visible) this.$toast(note);
    if (!result && batch && this.data.pickMode === 'agent' && this.data.selectedRows.length)
      return this.reconcileSharing(this.data.selectedRows.map(item => item.id), { code: 409 });
    return this.load(true, true);
  },
  async onAgentShare(e) {
    const ids = this.data.selectedRows.map(item => item.id);
    if (!this.__authOk || this.data.panel || !ids.length || this.data.saving || this.data.pickMode !== 'agent' || this.blockedByReceipt()) return;
    const expected = this.data.selectedRows.map(row => row.shareAgent);
    const shareAgent = e.currentTarget.dataset.on === '1';
    const label = shareAgent ? '开启' : '关闭';
    this.setData({ saving: true });
    try {
      const { confirmed, reason } = await confirmSensitive({ title: label + '代理转发', needReason: true,
        content: '将为已选的 ' + ids.length + ' 台设备' + label + '代理转发权限。', confirmText: label });
      if (!confirmed || !this.__authOk || !this.__visible) return;
      const result = await this.submitUnit('flags.batch', '', request => {
        this.waitingBatch = request.requestKey;
        return api.inventory.batchShareAgent({ unitIds: ids, shareAgent, expected, reason, ...request });
      });
      this.waitingBatch = '';
      events.emit('inventory:changed', {});
      if (this.destroyed) return;
      this.finishPicking();
      this.$toast('已' + label + ' ' + result.updated + ' 台代理转发');
      await this.load(true);
    } catch (error) {
      const code = Number(error.code);
      if (!this.__authOk) return;
      if (this.syncReceipt()) {
        this.setData({ panel: '', reviewNote: '' });
        if (this.__visible) wx.pageScrollTo?.({ scrollTop: 0, duration: 120 });
        return;
      }
      this.waitingBatch = '';
      if ([404, 409].includes(code)) await this.reconcileSharing(ids, error);
      else if (this.__authOk) this.$toast(error.message);
    } finally { if (!this.destroyed) this.setData({ saving: false }); }
  },
  onConfirmPick() {
    const ids = this.data.selectedRows.map(item => item.id);
    if (!this.__authOk || this.data.panel || !ids.length || this.data.saving) return;
    if (this.data.pickFor) {
      events.emit(this.data.pickFor + ':units-selected', ids);
      return this.$back();
    }
    if (this.data.pickMode==='label') {
      if (getCurrentPages().length>=10) return this.$toast('页面层级已满，请从工作台打开设备标签');
      return this.$go(ROUTES.INVENTORY_LABEL,{batch:'1'});
    }
    if (this.data.pickMode !== 'sell') return;
    if (getCurrentPages().length>=10) return this.$toast('页面层级已满，请从工作台打开收银台');
    this.$go(ROUTES.POS,{batch:'1'});
  },
  saleSelection(userId) {
    if (!this.__authOk || this.data.user.id!==userId || this.data.pickMode!=='sell') return [];
    const ids=this.data.selectedRows.map(row=>row.id);
    this.finishPicking();
    return ids;
  },
  onEditTemplate() { if (this.data.canEditTemplate) this.$go(ROUTES.LABEL_TEMPLATE); },
  labelSelection() {
    return this.__authOk && this.data.pickMode==='label'?this.data.selectedRows.map(item=>item.id):[];
  },
  onScanOut() { if (this.data.canSell) this.$go(ROUTES.POS, { scan: '1' }); },
  onStocktake() {
    const model = this.data.filter.model;
    if (this.data.canStocktake) this.$go(ROUTES.STOCKTAKE, model ? { modelId: model.id, modelName: model.name } : {});
  },
  noop() {}
});
