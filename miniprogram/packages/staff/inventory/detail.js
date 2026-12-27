const { submission } = require('./unit-action');
const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { UNIT_STATUS } = require('../../../constants/status');
const { confirmSensitive } = require('../../../utils/confirm');
const theme = require('../../../utils/theme');
const events = require('../../../utils/events');
const { info, actions, movement, FLAGS } = require('./device-record');
const { editorMethods } = require('./record-editor');

const TABS = [
  { key: 'details', title: '机况资料' }, { key: 'photos', title: '相册' },
  { key: 'sharing', title: '展示范围' }, { key: 'history', title: '流水' }
];
const CHANNELS = [
  { key: 'showInShop', label: FLAGS.showInShop, text: '顾客可在商城浏览零售价和公开实拍' },
  { key: 'sharePeer', label: FLAGS.sharePeer, text: '同行可查看批发价和同行描述' },
  { key: 'shareAgent', label: FLAGS.shareAgent, text: '允许已通过审核的代理加价转发' }
];
const EMPTY_HISTORY = { ledger: [], ledgerPage: 0, ledgerTotal: null, ledgerLoading: false,
  ledgerMore: false, ledgerError: '', includesAudit: false };

function operation(key, detail) {
  const { id } = detail;
  if (key === 'restock') return {
    operation: 'restock', title: '确认重新入库', content: '请确认已收回设备。如需办理退款，请先在原销售单操作。重新入库后恢复可售，保留原销售记录。',
    confirmText: '入库', success: '已重新入库',
    submit: (reason, request) => api.inventory.restock(id, { ...request, restockToken: detail.restockToken, reason })
  };
  if (key === 'archive') {
    const archived = !detail.soldArchived;
    return {
      operation: 'soldArchive', title: archived ? '确认归档已售设备' : '确认恢复已售设备',
      content: archived ? '将从库存和已售列表移出。成交、退款和库存流水会继续保留。' : '恢复到已售列表后，设备状态仍为已售。',
      confirmText: archived ? '归档' : '恢复', success: archived ? '已归档' : '已恢复',
      submit: (reason, request) => api.inventory.setSoldArchive(id, { ...request, archived, cycle: detail.soldArchiveToken, reason })
    };
  }
  if (key === 'withdraw') {
    const withdrawn = detail.status === 'in_stock';
    return {
      operation: 'withdrawal', title: withdrawn ? '确认移出可售库存' : '确认恢复可售库存',
      content: withdrawn ? '收银时将无法选择这台设备，商城同步下架。保留全部历史单据。' : '恢复后可再次收银，展示和分享需要单独开启。',
      confirmText: withdrawn ? '移出' : '恢复', success: withdrawn ? '已移出可售库存' : '已恢复可售',
      submit: (reason, request) => api.inventory.setWithdrawal(id, { ...request, withdrawn, cycle: detail.withdrawalCycle, reason })
    };
  }
  if (key === 'remove') return {
    operation: 'void', title: '确认删除库存设备', content: detail.name + ' 将从库存删除并释放原串码。保留原库存流水和盘点记录。',
    confirmText: '删除', success: '设备已删除', remove: true,
    submit: (reason, request) => api.inventory.remove(id, { ...request, reason })
  };
}

createPage({
  ...submission,
  ...editorMethods,
  requireStaff: true, permission: PERM.INVENTORY_VIEW,
  data: {
    receipt: null, receiptError: '', receiptBusy: false,
    id: '', detail: null, statusMap: UNIT_STATUS, tabs: TABS, channels: CHANNELS, tab: 'details', album: 'public',
    loading: true, error: '', saving: false, opening: false, busy: 0, menu: false, editor: null, dark: false,
    revealed: false, codes: false, specsOpen: false, actions: {}, info: {}, message: '', coverFailed: false, ...EMPTY_HISTORY
  },
  onLoad(query = {}) {
    this.epoch = 0;
    this.nextHistory = 0;
    this.startRecheck = query.recheck === '1';
    this.setData({ id: query.id || '', dark: theme.get() === 'dark',
      tab: TABS.some(t => t.key === query.tab) ? query.tab : 'details' });
    return this.readRecord();
  },
  onShow() {
    if (!this.data.saving && !this.data.receiptBusy) this.syncReceipt();
    this.setData({ dark: theme.get() === 'dark' });
    if (this.data.editor && !this.data.saving) {
      this.resumeAfterEditor = true;
      this.suspended = false;
    }
    if (this.suspended && !this.data.editor && !this.data.saving) {
      this.suspended = false;
      return this.readRecord();
    }
  },
  onHide() {
    this.suspended = true;
    this.epoch++;
    this.nextHistory++;
    this.setData({ revealed: false, codes: false, menu: false, opening: false, album: 'public', ledgerLoading: false });
  },
  onUnload() { this.epoch++; this.nextHistory++; },
  onPullDownRefresh() {
    if (this.data.editor || this.data.saving || this.data.opening) return wx.stopPullDownRefresh();
    return this.readRecord().finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (this.data.tab === 'history' && !this.data.ledgerError) return this.onMoreLedger();
  },
  active(epoch = this.epoch) {
    return this.__authOk && this.__visible !== false && !this.data.accessBlocked && this.epoch === epoch;
  },
  ready() {
    const { detail, loading, saving, busy, opening, editor, error } = this.data;
    return !!detail && !this.data.receiptBusy && this.active() && !loading && !saving && !busy && !opening && !editor && !error;
  },
  onRetry() { if (!this.data.saving && !this.data.editor) return this.readRecord(); },
  async readRecord() {
    if (!this.active()) return;
    const epoch = ++this.epoch;
    this.nextHistory++;
    this.resumeAfterEditor = false;
    this.setData({ loading: true, opening: false, error: '', revealed: false, codes: false, menu: false });
    try {
      if (!this.data.id) throw new Error('缺少设备编号');
      const detail = await api.inventory.detail(this.data.id);
      if (!this.active(epoch)) return;
      if (!detail?.id) throw new Error('未找到设备档案');
      this.setData({
        detail, info: info(detail), actions: actions(detail, this.data.user, []), coverFailed: false,
        loading: false, ...EMPTY_HISTORY
      });
      await this.readHistory(true);
      if (this.active(epoch) && this.startRecheck) {
        this.startRecheck = false;
        if (this.ready() && this.data.actions.canRecheck) return this.openEditor('recheck');
      }
    } catch (error) {
      if (this.active(epoch)) this.setData({
        detail: null, info: {}, actions: {}, ...EMPTY_HISTORY, error: error.message || '设备档案读取失败', loading: false
      });
    }
  },
  async readHistory(reset) {
    if (!this.active() || !this.data.detail || (!reset && this.data.ledgerLoading)) return;
    const task = ++this.nextHistory;
    const page = reset ? 1 : this.data.ledgerPage + 1;
    const current = () => task === this.nextHistory && this.active();
    this.setData({ ledgerLoading: true, ledgerError: '' });
    try {
      const res = await api.inventory.ledger(this.data.id, { view: 'timeline', pageSize: 20, page });
      if (!current()) return;
      const list = reset ? [] : this.data.ledger;
      const keys = new Set(list.map(row => row.key));
      const entries = res.list.map(row => movement(row, this.data.user)).filter(row => !keys.has(row.key));
      const ledger = list.concat(entries);
      this.setData({
        ledger, ledgerPage: page, ledgerTotal: res.total, ledgerMore: res.list.length > 0 && page * 20 < res.total,
        includesAudit: res.includesAudit, actions: actions(this.data.detail, this.data.user, ledger)
      });
    } catch (error) {
      if (current()) this.setData({ ledgerError: error.message || '流水读取失败，请重试' });
    } finally { if (current()) this.setData({ ledgerLoading: false }); }
  },
  onMoreLedger() {
    if (this.ready() && !this.data.ledgerLoading && (this.data.ledgerMore || this.data.ledgerError))
      return this.readHistory(!this.data.ledgerPage);
  },
  onTab(e) {
    if (!this.ready()) return;
    const tab = e.currentTarget.dataset.key;
    this.setData({ tab, album: 'public', revealed: false, codes: false, message: '' });
  },
  onSpecs() { this.setData({ specsOpen: !this.data.specsOpen }); },
  onPhotos() {
    if (!this.ready()) return;
    this.setData({ tab: 'photos', album: 'public', revealed: false, codes: false });
    if (!this.data.info.fileCount && this.data.actions.canAlbum) return this.openEditor('media');
  },
  onAlbum(e) {
    if (!this.ready()) return;
    if (this.data.privacy && e.currentTarget.dataset.key === 'internal') return this.$toast('已开启隐私遮挡');
    this.setData({ album: e.currentTarget.dataset.key });
  },
  onCoverError() { this.setData({ coverFailed: true }); },
  onVisibility() {
    this.setData({ revealed: false, codes: false, album: 'public' });
    this.togglePrivacy();
  },
  onCodes() {
    if (this.ready()) this.setData({ codes: !this.data.codes, revealed: false });
  },
  onReveal() {
    if (!this.ready() || !this.data.info.canReveal) return;
    if (this.data.privacy) return this.$toast('已开启隐私遮挡');
    this.setData({ revealed: !this.data.revealed });
  },
  onCopy(e) {
    const key = e.currentTarget.dataset.key;
    if (!this.ready() || !['id', 'imei1', 'imei2', 'serialNo'].includes(key)) return;
    if (key !== 'id' && (!this.data.revealed || this.data.privacy)) return;
    const data = this.data.detail[key];
    if (data) wx.setClipboardData({ data, fail: () => this.$toast('复制未完成') });
  },
  onLot() { if (this.ready() && this.data.detail.lotId) this.$go(ROUTES.INVENTORY, { lotId: this.data.detail.lotId }); },
  follow(link) { if (this.ready() && link) this.$go(link.route, link.query); },
  onDocument(e) {
    const { index } = e.currentTarget.dataset;
    return this.follow(index == null ? this.data.actions.link : this.data.ledger[index]?.link);
  },
  onCloseMenu() { this.setData({ menu: false }); },
  onAction(e) {
    if (!this.ready()) return;
    const { actions, id, detail } = this.data, { key } = e.currentTarget.dataset;
    const available = this.data.menu ? actions.more : actions.quick.concat(actions.primary || []);
    if (!available.some(item => item.key === key)) return;
    this.setData({ menu: key === 'more', revealed: false, codes: false });
    if (key === 'more') return;
    if (key === 'sell') return this.$go(ROUTES.POS, { unitId: id });
    if (key === 'repair') return this.$go(ROUTES.REPAIR_EDIT, { unitId: id });
    if (key === 'lend') return this.$go(ROUTES.LOAN_EDIT, { type: 'loan_out', unitId: id });
    if (key === 'label') return this.$go(ROUTES.INVENTORY_LABEL, { id });
    if (key === 'share') return this.$go(ROUTES.SHARE, { unitId: id, channel: actions.channel });
    if (key === 'document') return this.follow(actions.link);
    if (['media', 'edit', 'recheck'].includes(key)) return this.openEditor(key);
    const action = operation(key, detail);
    if (action) return this.runChange(action);
  },
  async onPreview(e) {
    const { group, index, field } = e.currentTarget.dataset;
    const { detail, info, album, privacy, editor } = this.data;
    if (!this.active() || !detail || this.previewing || this.data.busy || this.data.saving) return;
    const internal = group === 'internal';
    if (internal && (privacy || album !== 'internal')) return;
    const files = internal ? detail.receiptImages : group === 'draft' ? editor?.files
      : group === 'field' ? info.media.find(item => item.key === field)?.files : detail.publicImages;
    const item = files?.[index];
    if (!item?.fileId) return;
    const epoch = this.epoch;
    this.previewing = true;
    try {
      const current = await api.file.detail(item.fileId);
      if (!this.active(epoch) || (internal && (this.data.privacy || this.data.album !== 'internal'))) return;
      if (!current.url || current.scope !== (internal ? 'internal' : 'public')) throw new Error('附件暂时无法读取');
      const sources = (internal ? [item] : files).map(file => ({
        type: file.mediaType === 'video' ? 'video' : 'image', url: file.fileId === item.fileId ? current.url : file.url,
        ...(file.posterUrl ? { poster: file.posterUrl } : {})
      }));
      const fail = () => { if (this.__authOk) this.$toast('请刷新后再预览'); };
      if (typeof wx.previewMedia === 'function') wx.previewMedia({ sources, current: internal ? 0 : Number(index), fail });
      else if (item.mediaType !== 'video') wx.previewImage({
        current: current.url, urls: sources.filter(s => s.type === 'image').map(s => s.url), fail
      });
      else this.$toast('请更新微信后播放视频');
    } catch (error) { if (this.active(epoch)) this.$toast(error.message || '预览未完成'); }
    finally { this.previewing = false; }
  },
  onFlag(e) {
    const { detail, actions } = this.data;
    const channel = CHANNELS.find(item => item.key === e.currentTarget.dataset.key);
    if (!this.ready() || !channel || !actions.canShare) return;
    const checked = !detail.flags?.[channel.key];
    const title = (checked ? '开启' : '关闭') + channel.label;
    return this.runChange({
      operation: 'flags', title, content: checked ? channel.text + '。请确认实拍及相应报价可以对外展示。' : '将关闭本设备的' + channel.label + '，涉及该渠道的分享也会受影响。',
      confirmText: checked ? '开启' : '关闭', success: '已' + title,
      submit: (reason, request) => api.inventory.updateShareFlags(detail.id, { ...request,
        [channel.key]: checked, reason, expected: { flags: detail.flags, priceVersion: detail.priceVersion }
      })
    });
  },
  async receiptResolved(row, result) {
    this.$toast(result ? row.label + '已完成' : '原提交未写入，编号已关闭');
    if (!result) {
      if (this.data.editor) this.setData({ 'editor.error': '原提交未写入。资料仍保留，请核对后重新确认。' });
      else if (row.id === this.data.id) await this.readRecord();
      return;
    }
    if (row.id !== this.data.id && row.operation !== 'flags.batch') return;
    if (row.requestKey === this.waitingRequest || !this.data.editor) {
      this.clearDraft(row.operation === 'saveAlbum' ? 'photos' : row.operation === 'recheck' ? 'history' : '');
      if (row.operation === 'void') return this.afterRemoval();
      if (this.active()) await this.readRecord();
      else this.suspended = true;
    }
  },
  clearDraft(tab) {
    this.$warnOnLeave();
    this.waitingRequest = '';
    this.setData({ editor: null, menu: false, codes: false, revealed: false, album: 'public', tab: tab || this.data.tab });
  },
  afterRemoval() {
    this.setData({ detail: null, info: {}, actions: {}, ...EMPTY_HISTORY, error: '设备已删除' });
    if (this.active()) wx.navigateBack({ fail: () => wx.redirectTo({ url: ROUTES.INVENTORY }) });
  },
  async runChange({ operation, title, content, confirmText, submit, success, remove, tab }) {
    if (!this.active() || this.data.saving || this.data.busy || this.data.loading || this.blockedByReceipt()) return;
    const epoch = this.epoch;
    this.setData({ saving: true, message: '', ...(this.data.editor ? { 'editor.error': '' } : {}) });
    try {
      const result = await confirmSensitive({ title, content, confirmText, needReason: true });
      if (!result.confirmed || !this.active(epoch)) return;
      await this.submitUnit(operation, this.data.id, request => {
        this.waitingRequest = request.requestKey;
        return submit(result.reason, request);
      });
      events.emit('inventory:changed', { id: this.data.id });
      if (!this.__authOk) return;
      this.clearDraft(tab);
      if (this.active(epoch)) this.$toast(success, 'success');
      if (remove) return this.afterRemoval();
      if (this.active(epoch)) await this.readRecord();
    } catch (error) {
      if (!this.__authOk) return;
      if (this.syncReceipt()) {
        if (this.active() && !this.data.editor) wx.pageScrollTo?.({ scrollTop: 0, duration: 120 });
        return;
      }
      this.waitingRequest = '';
      const code = Number(error.code), conflict = [404, 409].includes(code);
      const message = error.message || '更新未完成';
      if (this.data.editor) this.setData({ 'editor.error': message, 'editor.conflict': conflict });
      else {
        this.setData({ message });
        if (conflict && this.active(epoch)) await this.readRecord();
      }
    } finally {
      if (this.__authOk) {
        this.setData({ saving: false });
        if (this.suspended && this.active() && !this.data.editor && this.data.detail) {
          this.suspended = false;
          await this.readRecord();
        }
      }
    }
  },
  noop() {}
});
