const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { UNIT_STATUS } = require('../../../constants/status');
const { can } = require('../../../utils/permission');
const { scan, unitCode } = require('../../../utils/scan');
const events = require('../../../utils/events');
const { BATCH_LIMIT, writeLabelsPdf } = require('./label-pdf');
const { mergeLabelTemplate } = require('./label-template-config');
const todaySold = { value: 'today_sold', label: '今日已售' };
createPage({
  requireStaff: true, permission: PERM.INVENTORY_VIEW,
  data: { list: [], page: 1, hasMore: true, loading: false, error: '', keyword: '', counts: {}, total: 0,
    canInbound: false, canStocktake: false, canSell: false, canShare: false, canLabel: false, exporting: false, labelLimit: BATCH_LIMIT, summary: null, picking: false, pickMode: '', pickFor: '', saving: false, selected: {}, selectedCount: 0, filterOpen: false, model: null, lotId: '', ageingOver: '', minPrice: '', maxPrice: '',
    statusChoices: [{ value: '', label: '全部状态' }, { value: 'in_stock', label: '在库' }, todaySold, { value: 'sold', label: '已售' }],
    filters: [{ value: '', label: '全部' }, { value: 'in_stock', label: UNIT_STATUS.in_stock.label }, todaySold, ...['sold','recheck','locked','repairing','loaned_out','borrowed_in','returned','withdrawn'].map(value => ({ value, label: UNIT_STATUS[value].label }))], activeFilter: '' },
  onLoad(query) {
    const pickFor = (query.pick === 'pos' && can(this.data.user, PERM.SALES_CREATE)) || (query.pick === 'loan' && can(this.data.user, PERM.LOAN_MANAGE))
      || (query.pick === 'pin' && this.data.user?.role === 'boss') ? query.pick : '';
    this.setData({ statusMap: UNIT_STATUS, activeFilter: pickFor ? 'in_stock' : query.status || '', ageingOver: query.ageingOver || '', lotId: query.lotId || '', canInbound: can(this.data.user, PERM.INBOUND), canStocktake: can(this.data.user, PERM.STOCKTAKE), canSell: can(this.data.user, PERM.SALES_CREATE), canShare: can(this.data.user, PERM.SHARE), canLabel: can(this.data.user, PERM.LABEL_PRINT), canEditTemplate: this.data.user?.role === 'boss', picking: !!pickFor, pickMode: pickFor ? 'sell' : '', pickFor });
    this.setData({ canSoldLedger: can(this.data.user, [PERM.STATS_VIEW, PERM.SALES_CREATE, PERM.REFUND]) });
    this.offModel = events.on('inventory:model-selected', model => {
      const pages = getCurrentPages(); if (pages[pages.length - 2] === this) { this.setData({ model }); this.load(true); }
    });
    return this.load(true);
  },
  onShow() { if (this.loaded) this.load(true); },
  onUnload() { this.destroyed = true; if (this.offModel) this.offModel(); },
  onPullDownRefresh() { this.load(true).finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() { if (this.data.hasMore && !this.data.loading) this.load(false); },
  async load(reset) {
    const revision = this.revision = (this.revision || 0) + 1, page = reset ? 1 : this.data.page + 1;
    this.setData({ loading: true, error: '' });
    try {
      if (reset) {
        const { keyword, model, lotId, activeFilter, ageingOver, minPrice, maxPrice } = this.data;
        this.appliedFilters = {
          keyword: unitCode(keyword), modelId: model?.id, lotId, status: activeFilter,
          ageingOver, minPrice, maxPrice
        };
      }
      const res = await api.inventory.list({ ...this.appliedFilters, page, pageSize: 20 });
      if (this.destroyed || revision !== this.revision) return;
      const list = reset ? res.list : this.data.list.concat(res.list);
      this.setData({ list, page, total: res.total, hasMore: list.length < res.total, counts: res.counts || {}, summary: res.summary || null }); this.loaded = true;
    } catch (e) { if (!this.destroyed && revision === this.revision) this.setData({ error: e.message }); }
    finally { if (!this.destroyed && revision === this.revision) this.setData({ loading: false }); }
  },
  /** 同批按数量入库的设备：收银时可在此全选或逐件勾选 */
  onClearLot() { this.setData({ lotId: '' }); return this.load(true); },
  onSoldLedger() { this.$go(ROUTES.SALES_UNITS); },
  onKeyword(e) { this.setData({ keyword: e.detail.value }); },
  onSearch() { return this.load(true); },
  async onScan() { try { const keyword = unitCode(await scan()); this.setData({ keyword }); return this.load(true); } catch (_) {} },
  onFilterTap(e) { this.setData({ activeFilter: e.currentTarget.dataset.value }); return this.load(true); },
  onToggleFilter() { this.setData({ filterOpen: !this.data.filterOpen }); },
  onChooseModel() { this.$go(ROUTES.TEMPLATES, { select: '1', from: 'inventory' }); },
  onFilterInput(e) { this.setData({ [e.currentTarget.dataset.field]: e.detail.value }); },
  onApplyFilter() {
    const { minPrice, maxPrice, ageingOver } = this.data;
    if (ageingOver !== '' && (!/^\d+$/.test(String(ageingOver)) || Number(ageingOver) > 36500)) return this.$toast('库龄须为 0～36500 天整数');
    if ([minPrice, maxPrice].some(v => v !== '' && !/^\d+(\.\d{1,2})?$/.test(String(v)))) return this.$toast('价格须为非负金额，最多两位小数');
    if (minPrice !== '' && maxPrice !== '' && Number(minPrice) > Number(maxPrice)) return this.$toast('最低价不能高于最高价');
    this.setData({ filterOpen: false }); return this.load(true);
  },
  onResetFilter() { this.setData({ model: null, lotId: '', ageingOver: '', minPrice: '', maxPrice: '', keyword: '', activeFilter: '' }); return this.load(true); },
  onItemTap(e) {
    const { id, status } = e.currentTarget.dataset;
    if (!this.data.picking) return this.$go(ROUTES.INVENTORY_DETAIL, { id });
    const labelMode = this.data.pickMode === 'label';
    if (!labelMode && status !== 'in_stock') return this.$toast(this.data.pickMode === 'agent' ? '仅在库可售设备可调整代理转发' : '仅在库设备可出库');
    const selected = { ...this.data.selected };
    if (selected[id]) delete selected[id];
    else if (labelMode && this.data.selectedCount >= BATCH_LIMIT) return this.$toast(`一次最多导出 ${BATCH_LIMIT} 张标签`);
    else selected[id] = true;
    this.setData({ selected, selectedCount: Object.keys(selected).length });
  },
  /** 手动出库：多选在库设备 → 收银开单（实际扣库在收银确认收款时由服务端事务完成） */
  onStartPick() { if (!this.data.canSell) return; this.setData({ picking: true, pickMode: 'sell', selected: {}, selectedCount: 0, activeFilter: 'in_stock' }); return this.load(true); },
  /** 批量代理转发（框架文档 十三.7）：多选在库可售设备后一键开启/关闭，服务端整批事务并逐台审计 */
  onStartAgent() { if (!this.data.canShare) return; this.setData({ picking: true, pickMode: 'agent', selected: {}, selectedCount: 0, activeFilter: 'in_stock' }); return this.load(true); },
  /** 批量打印标签：任意状态均可勾选，按勾选顺序合成一个 PDF */
  onStartLabel() { if (!this.data.canLabel) return; this.setData({ picking: true, pickMode: 'label', selected: {}, selectedCount: 0, activeFilter: 'in_stock' }); return this.load(true); },
  onCancelPick() { if (this.data.exporting) return; if (this.data.pickFor) return this.$back(); this.setData({ picking: false, pickMode: '', selected: {}, selectedCount: 0 }); },
  onSelectAll() {
    const labelMode = this.data.pickMode === 'label';
    const ids = this.data.list.filter(u => labelMode || u.status === 'in_stock').map(u => u.id);
    const all = ids.length && ids.every(id => this.data.selected[id]);
    const selected = all ? {} : Object.fromEntries(ids.slice(0, labelMode ? BATCH_LIMIT : 100).map(id => [id, true]));
    this.setData({ selected, selectedCount: Object.keys(selected).length });
  },
  async onAgentShare(e) {
    const ids = Object.keys(this.data.selected), shareAgent = e.currentTarget.dataset.on === '1';
    if (!ids.length || this.data.saving) return ids.length ? undefined : this.$toast('请先选择设备');
    this.setData({ saving: true, error: '' });
    try {
      const r = await api.inventory.batchShareAgent({ unitIds: ids, shareAgent });
      this.setData({ picking: false, pickMode: '', selected: {}, selectedCount: 0 });
      this.$toast(`已${shareAgent ? '开启' : '关闭'} ${r.updated} 台代理转发`);
      await this.load(true);
    } catch (err) { this.setData({ error: err.message }); }
    finally { this.setData({ saving: false }); }
  },
  onConfirmPick() {
    const ids = Object.keys(this.data.selected);
    if (!ids.length) return this.$toast('请先选择设备');
    if (this.data.pickFor) { events.emit(this.data.pickFor + ':units-selected', ids); return this.$back(); }
    this.setData({ picking: false, pickMode: '', selected: {}, selectedCount: 0 });
    this.$go(ROUTES.POS, { unitIds: ids.join(',') });
  },
  onEditTemplate() { if (this.data.canEditTemplate) this.$go(ROUTES.LABEL_TEMPLATE, {}); },
  onExportLabels() {
    const ids = Object.keys(this.data.selected);
    if (!ids.length) return this.$toast('请先选择设备');
    return this.exportLabels(ids);
  },
  /** 按全店标签样式导出 60 × 40 毫米 PDF，一张标签一页。 */
  async exportLabels(ids) {
    if (this.data.exporting) return;
    this.setData({ exporting: true });
    const progress = title => wx.showLoading({ title, mask: true });
    try {
      progress('读取标签样式');
      const template = await api.inventory.labelTemplate();
      // 复用单台标签接口，限 4 路并发；顺序与勾选顺序一致。
      const labels = new Array(ids.length);
      let next = 0, done = 0;
      progress(`读取标签 0/${ids.length}`);
      const worker = async () => {
        while (next < ids.length) {
          const index = next++;
          labels[index] = await api.inventory.label(ids[index]);
          progress(`读取标签 ${++done}/${ids.length}`);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
      if (this.destroyed) return;
      const filePath = await writeLabelsPdf(labels, this.data.brand.name, mergeLabelTemplate(template.config), {
        fileName: '设备标签-批量',
        onProgress: (n, total) => progress(`生成 PDF ${n}/${total}`)
      });
      wx.hideLoading();
      await new Promise((resolve, reject) => wx.openDocument({
        filePath, fileType: 'pdf', showMenu: true, success: resolve, fail: reject
      }));
    } catch (error) {
      wx.hideLoading();
      this.$toast(error.message || '标签导出失败，请重试');
    } finally {
      if (!this.destroyed) this.setData({ exporting: false });
    }
  },
  onScanOut() { if (this.data.canSell) this.$go(ROUTES.POS, { scan: '1' }); },
  onStocktake() { if (this.data.canStocktake) this.$go(ROUTES.STOCKTAKE, this.data.model ? { modelId: this.data.model.id, modelName: this.data.model.name } : {}); }
});
