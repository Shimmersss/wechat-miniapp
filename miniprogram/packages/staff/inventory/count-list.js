const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { STOCKTAKE_RESOLUTION } = require('../../../constants/status');
const pending = require('../../../utils/stocktake-pending');
const common = require('./count-common');

const liveTabs = [
  ['pending','待盘','pendingCount','没有待盘设备'], ['scanned','已盘','scannedCount','还没有扫到清单内设备'],
  ['extra','异常','extraCount','没有异常编号'], ['changed','变动','changedCount','没有未扫设备离开范围'],
  ['undone','撤销','undoCount','没有撤销记录']
];
const resultTabs = [
  ['todo','待查','openCount','无需继续处理'], ['done','已处理','resolvedCount','还没有处理结论'],
  ['missing','缺失','missingCount','结盘时没有缺失'], ['extra','异常','extraCount','结盘时没有异常'],
  ['changed','变动','changedCount','没有未扫设备离开范围'], ['scanned','已盘','scannedCount','没有已盘设备']
];
const meanings = {
  pending: '仍在本次范围，尚未扫码。', scanned: '每台只计一次，按最近扫码时间排列。',
  extra: '未匹配的编号和本次清单外的设备单独记录。', changed: '未扫到且已离开范围，单列为变动，不算缺失。',
  undone: '已撤销的扫码不计入进度，可重新扫码。',
  todo: '逐项登记处理意见，库存状态不会随之改变。', done: '可查看每次处理记录，按最后一次结论统计。',
  missing: '结盘时仍在范围内、但未扫到的设备。'
};
const labels = { pending:'待盘', scanned:'已盘', missing:'缺失', extra:'异常', changed:'变动', undone:'已撤销' };
const PAGE_SIZE = 20;
function tabs(report, summary) {
  return (report ? resultTabs : liveTabs).map(([key, label, field, empty]) =>
    ({ key, label, n: summary?.[field], empty }));
}
function listing(item, report) {
  const { type, latest } = item;
  const resolution = STOCKTAKE_RESOLUTION[latest?.resolution];
  const isItem = ['missing', 'extra'].includes(type);
  const code = item.unitId ? item.unitId.slice(0, 8).toUpperCase() : '';
  const status = common.statusText(item.status);
  const from = common.statusText(item.from);
  const to = common.statusText(item.to);
  const statusNote = type === 'changed' ? [from,to].filter(Boolean).join(' 至 ')
    : type === 'extra' ? to : status;
  const stamp = common.shortTime(item.scannedAt);
  const reason = item.reason?.replace(/^\w+，不在本次盘点范围$/, '不在本次盘点范围');
  const primary = type === 'extra' ? (item.name || '未知编号') : item.name || (type === 'undone' ? '原异常编号' : '设备记录');
  return {
    ...item, reason, name: primary, rowKey: type + '-' + item.target, suffix: code,
    mayOpen: !!item.unitId && item.status !== 'voided', canDecide: report && isItem,
    label: resolution?.label || labels[type], hasIssue: isItem && (!latest || latest.resolution === 'pending'),
    tone: resolution?.tone || (isItem ? 'orange' : type === 'scanned' ? 'green' : 'gray'),
    spec: [item.storage, item.color, statusNote].filter(Boolean).join(' · '),
    scanText: stamp && [item.scanner, stamp].filter(Boolean).join(' · '),
    corrected: common.shortTime(item.correctedAt), decisionTime: common.shortTime(latest?.at)
  };
}

function pageOptions(report, feature) {
  return {
    requireStaff: true, permission: PERM.STOCKTAKE,
    data: {
      ...common.defaults(), id: '', report, tabs: tabs(report), summary: null, pages: 0,
      state: report ? 'todo' : 'pending', searchHint: '型号、标签编号或串码尾号', open: false, updated: false,
      pageInput: '', message: '', emptyText: '', emptyHint: '', ...feature.data
    },
    ...common.shared, ...feature.methods,
    onLoad(query) { this.setData({ id: query.id || '', canReadCode: this.data.user.visibleFields?.includes('fullImei') === true }); },
    onShow() {
      const d = this.data;
      if (!this.allowed()) return;
      clearInterval(this.watch);
      this.watch = setInterval(() => this.checkProgress(), 15000);
      if (d.saving || d.scanning) return;
      if (this.readPending()) this.setData({ panel: '' });
      if (this.resumeInput) {
        const raw = this.resumeInput;
        this.resumeInput = null;
        this.setData({ input: raw, count: 1, panel: 'manual', issue: '扫码时离开页面，请核对后再提交' });
      }
      if (this.data.panel === 'decision') return this.loadHistory();
      if (this.data.panel) return;
      return this.load(true, d.page || 1);
    },
    async checkProgress() {
      const { id, summary, finding, panel, loading, updated, keyword } = this.data;
      if (!this.idle() || !summary || panel || loading || finding || updated || this.checking || (!report && !this.data.open)) return;
      this.checking = true;
      const revision = this.readVersion;
      try {
        const stamp = await api.inventory.stocktakeStamp(id, report);
        if (!this.current(revision) || !this.idle() || this.data.panel || stamp.id !== id) return;
        const version = report ? summary.version : summary.revision;
        if (stamp.status !== summary.status || stamp.version !== String(version)) {
          if (!keyword && !this.scrolled && this.data.page === 1) return this.load();
          this.setData({ updated: true });
        }
      } catch (_) {
        // 进度检查失败不打断当前录入。结盘和差异写入仍在事务内检查版本。
      } finally { this.checking = false; }
    },
    onPageScroll(e) { this.scrolled = e.scrollTop > 48; },
    onLatest() {
      if (!this.idle()) return;
      wx.pageScrollTo({ scrollTop: 0, duration: 160 });
      return this.load();
    },
    onHide() { clearInterval(this.watch); this.invalidate(); this.historyRequest = (this.historyRequest || 0) + 1; },
    onUnload() { clearInterval(this.watch); this.invalidate(); this.resumeInput = null; this.historyRequest = (this.historyRequest || 0) + 1; },
    // 每次留一页，跨数千台也能直接跳页，避免重复传输累积清单。
    async load(reset = true, destination = 1) {
      const { id, keyword, state, page, summary } = this.data;
      if (!pending.isId(id)) return this.setData({ error: '无效的盘点编号' });
      const version = this.invalidate();
      const next = destination;
      const q = { state, page: next, pageSize: PAGE_SIZE, keyword };
      if (!reset && summary) q.version = summary.version;
      this.setData({ loading: true, finding: false, error: '', ...(reset && destination === 1 ? { list: [], pages: 0 } : {}) });
      try {
        const result = await (report ? api.inventory.stocktakeItems(id, q) : api.inventory.stocktakeUnits(id, { ...q, view: 'work' }));
        if (!this.current(version)) return;
        const pages = Math.ceil(result.total / PAGE_SIZE);
        if (next > 1 && next > pages) return this.load(true, pages || 1);
        const info = common.describe(result.summary);
        const options = tabs(report, info);
        this.setData({
          summary: info, tabs: options, updated: false, open: !report && info.status === 'open', page: next, pages,
          total: result.total, pageInput: String(next), list: result.list.map(row => listing(row, report)),
          emptyText: options.find(x => x.key === state).empty, emptyHint: meanings[state], more: false
        });
      } catch (error) {
        if (!this.current(version)) return;
        if (!reset && Number(error.code) === 409) {
          this.$toast('清单有变化，已刷新');
          return this.load();
        }
        this.setData({ error: error.message || '未能读取盘点清单', pageInput: String(page || 1) });
      } finally { if (this.current(version)) this.setData({ loading: false }); }
    },
    onCancelSession(e) { if (!report && this.data.open) return this.onFinish(e); },
    onUndo(e) { if (!report) return this.undoEntry(e); },
    onRetry() { if (this.idle()) return this.load(true, this.data.page || 1); },
    onPageInput(e) { if (this.idle()) this.setData({ pageInput: e.detail.value }); },
    onSeek(e) {
      const { page, pageInput, pages, loading } = this.data;
      if (!this.idle() || loading || this.data.finding || this.data.panel) return;
      const step = Number(e.currentTarget.dataset.step);
      const goal = step ? page + step : Number(e.detail?.value || pageInput);
      if (!Number.isInteger(goal) || goal < 1 || goal > pages || goal === page) {
        this.setData({ pageInput: String(page) });
        if (goal !== page) this.$toast('请输入 1 到 ' + pages + ' 的页码');
        return;
      }
      return this.load(false, goal).then(() => {
        if (this.__authOk && this.__visible) wx.pageScrollTo({ selector: '#count-controls', duration: 160 });
      });
    },
    onInfo() { if (this.idle()) this.setData({ panel: 'info', issue: '' }); },
    onClosePanel() {
      if (!this.idle()) return;
      this.historyRequest = (this.historyRequest || 0) + 1;
      const refresh = this.data.panel === 'decision' && this.data.changed;
      this.setData({ panel: '', issue: '', selected: null });
      if (refresh) return this.load(true, this.data.page);
    },
    async onOriginalCode(e) {
      const { id, canReadCode, list, panel, privacy, selected } = this.data;
      const row = panel === 'decision' ? selected : list.find(x => x.rowKey === e.currentTarget.dataset.key);
      if (!this.idle() || privacy || !canReadCode || row?.type !== 'extra' || this.readingCode) return;
      const rev = this.readVersion;
      this.readingCode = true;
      try {
        const original = await api.inventory.stocktakeExtra(id, row.target, report);
        if (!this.current(rev) || !this.idle() || this.data.panel !== panel || this.data.privacy ||
            original.id !== id || original.target !== row.target || !original.code) return;
        wx.showModal({
          title: '原始扫码编号', content: original.code, confirmText: '复制', cancelText: '关闭',
          success: result => {
            if (result.confirm && this.idle() && !this.data.privacy) wx.setClipboardData({ data: original.code });
          }
        });
      } catch (error) {
        if (this.current(rev)) this.$toast(error.message || '未能获取原始编号');
      } finally { this.readingCode = false; }
    },
    onUnit(e) {
      if (!this.idle()) return;
      const row = this.data.list.find(x => x.rowKey === e.currentTarget.dataset.key);
      if (row?.mayOpen) this.$go(ROUTES.INVENTORY_DETAIL, { id: row.unitId });
    },
    onItem(e) {
      const row = this.data.list.find(x => x.rowKey === e.currentTarget.dataset.key);
      if (!row || !this.idle() || this.data.panel || this.data.loading) return;
      if (row.canDecide) return this.reviewEntry(row);
      if (row.type === 'extra' && !row.mayOpen) return this.onOriginalCode(e);
      this.onUnit(e);
    },
    onDismiss() { this.setData({ message: '' }); },
    async execute(operation, writer) {
      const { user, id } = this.data;
      if (!this.__authOk || !this.__visible || this.readPending()) return;
      try {
        const result = await pending.write(user, operation, id, writer);
        if (this.__authOk && this.__visible) return result;
      } catch (error) {
        if (!this.__authOk) return;
        if (this.readPending()) {
          this.setData({ panel: '' }, () => wx.pageScrollTo({ scrollTop: 0, duration: 0 }));
          return;
        }
        throw error;
      }
    }
  };
}
module.exports = { pageOptions };
