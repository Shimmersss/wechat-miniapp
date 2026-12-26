const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { initialValues } = require('../../../utils/template');
const { confirmSensitive } = require('../../../utils/confirm');
const { storeTime } = require('../../../utils/format');
const theme = require('../../../utils/theme');
const events = require('../../../utils/events');
const version = require('./versions');
const fields = require('./field-editor');

function info(detail) {
  return { id: detail.id, name: detail.name, version: detail.version, operator: detail.operator || '',
    stamp: storeTime(detail.publishedAt,'YYYY-MM-DD HH:mm'), count: detail.fields.length };
}
function view(draft) {
  return {
    items: draft.fields.map(field => ({ key:field.key, label:field.label, note:version.note(field),
      required:field.required, internal:field.visibility.includes('internal') })),
    requiredCount: draft.fields.filter(f => f.required).length,
    internalCount: draft.fields.filter(f => f.visibility.includes('internal')).length
  };
}
function changes(base,draft) {
  const diff = version.diff(base,draft);
  return { changes: diff, dirty: diff.length > 0, exposures: diff.filter(item => item.exposure).length };
}

createPage({
  requireStaff: true, permission: PERM.TEMPLATE_MANAGE,
  data: {
    detail: null, draft: null, items: [], dirty: false, publishing: false, loading: false, error: '', dark: false,
    tab: 0, tabs: ['字段', '快捷描述', '预览', '版本'], previewScope: 'staff',
    scopes: [{ key:'staff',name:'入库表单' },{ key:'customer',name:'顾客可见' },{ key:'peer',name:'同行可见' }],
    previewFields: [], previewValues: {}, attachments: [], changes: [], exposures: 0,
    presets: [{ key:'customer',name:'顾客' },{ key:'peer',name:'同行' }], texts: {},
    undoable: false, redoable: false, reviewing: false, merge: null, comparing: null,
    history: [], historyPage: 0, historyMore: false, historyLoading: false, historyError: '', ...fields.defaults
  },
  ...fields.methods,
  onLoad(query) {
    this.templateId = query.id;
    this.epoch = this.visibility = this.historyRevision = 0;
    return this.load();
  },
  onShow() { this.setData({ dark: theme.get() === 'dark' }); },
  onHide() { this.visibility++; },
  onUnload() { this.destroyed = true; this.epoch++; this.historyRevision++; },
  active() { return !this.destroyed && this.__visible && !this.data.accessBlocked; },
  busy() { return !!(this.destroyed || this.data.accessBlocked || this.data.publishing || this.data.loading || this.data.merge); },
  alert(dirty) {
    if (!!this.warn === !!dirty) return;
    this.warn = !!dirty;
    if (dirty) wx.enableAlertBeforeUnload?.({ message: '模板还有未发布的修改，离开会丢失本次草稿。' });
    else wx.disableAlertBeforeUnload?.();
  },
  onPullDownRefresh() {
    if (this.data.dirty || this.data.editor || this.busy()) {
      wx.stopPullDownRefresh();
      return this.$toast('当前草稿已保留');
    }
    return this.load().finally(() => wx.stopPullDownRefresh());
  },
  async load() {
    const epoch = ++this.epoch;
    this.setData({ loading: true, error: '' });
    try {
      if (!this.templateId) throw Error('缺少模板编号');
      const detail = await api.template.detail(this.templateId);
      if (epoch === this.epoch && !this.data.accessBlocked) this.reset(detail);
    } catch (error) {
      if (epoch === this.epoch) this.setData({ error: error.message || '模板加载失败' });
    } finally { if (epoch === this.epoch) this.setData({ loading: false }); }
  },
  onRetry() { if (!this.data.dirty && !this.busy()) return this.load(); },
  reset(detail) {
    this.base = version.snapshot(detail);
    this.undo = [];
    this.redo = [];
    this.historyRows = [];
    this.historyRevision++;
    this.lastText = '';
    this.setData({ detail: info(detail), editor:null, reviewing:false, merge:null, comparing:null, error:'',
      history:[], historyPage:0, historyMore:false, historyError:'', historyLoading:false, tab:0 });
    this.display(this.base);
  },
  display(draft, keepText = false) {
    const patch = { draft, ...view(draft), ...changes(this.base,draft), undoable: !!this.undo.length, redoable: !!this.redo.length, error: '' };
    if (!keepText) patch.texts = { customer: draft.descriptionPresets.customer.join('\n'), peer: draft.descriptionPresets.peer.join('\n') };
    this.setData(patch);
    this.alert(patch.dirty);
    if (this.data.tab === 2) this.preview(this.data.previewScope);
  },
  change(draft, group = '') {
    if (version.equal(this.data.draft,draft)) return this.alert(this.data.dirty);
    if (!group || this.lastText !== group) this.undo = this.undo.slice(-29).concat(this.data.draft);
    this.lastText = group;
    this.redo = [];
    this.display(draft,!!group);
  },
  onUndo() {
    if (this.busy() || !this.undo.length) return;
    this.lastText = '';
    this.redo.push(this.data.draft);
    this.display(this.undo.pop());
  },
  onRedo() {
    if (this.busy() || !this.redo.length) return;
    this.lastText = '';
    this.undo.push(this.data.draft);
    this.display(this.redo.pop());
  },
  onPresetInput(e) {
    if (this.busy()) return;
    const { channel } = e.currentTarget.dataset, value = e.detail.value;
    const list = value.split('\n').map(v => v.trim()).filter(Boolean);
    this.setData({ ['texts.' + channel]: value });
    const { draft } = this.data;
    this.change({ ...draft, descriptionPresets: { ...draft.descriptionPresets, [channel]: list } },channel);
  },
  onTab(e) {
    if (this.busy()) return;
    const tab = Number(e.currentTarget.dataset.index);
    this.lastText = '';
    this.setData({ tab });
    wx.pageScrollTo({ scrollTop:0, duration:0 });
    if (tab === 2) this.preview(this.data.previewScope);
    if (tab === 3 && !this.data.history.length) return this.loadHistory(true);
  },
  onScope(e) { this.preview(e.currentTarget.dataset.scope); },
  preview(scope) {
    const list = this.data.draft.fields.filter(f => scope === 'staff' ||
      (!f.visibility.includes('internal') && f.visibility.includes(scope)));
    const fields = list.filter(f => f.type !== 'image' && f.key !== 'supplier');
    this.setData({ previewScope: scope, previewFields: fields, previewValues: initialValues(fields),
      attachments: list.filter(f => f.type === 'image' || f.key === 'supplier').map(f => f.label).join('、') });
  },
  onPreviewValue(e) {
    if (this.data.previewScope === 'staff') this.setData({ ['previewValues.' + e.detail.key]: e.detail.value });
  },
  onReview() {
    if (this.busy() || !this.data.dirty) return;
    const error = version.validate(this.data.draft);
    if (error) { this.setData({ error }); return this.$toast(error); }
    this.setData({ reviewing: true, error: '' });
  },
  onCloseReview() { if (!this.data.publishing) this.setData({ reviewing: false }); },
  async onPublish() {
    const { reviewing, draft, dirty, detail } = this.data;
    if (!this.active() || this.busy() || !dirty || !reviewing || version.validate(draft)) return;
    const visibility = this.visibility;
    this.setData({ publishing: true, error: '' });
    try {
      const answer = await confirmSensitive({
        title: '发布模板 v' + (detail.version + 1), confirmText: '确认发布',
        content: '新入库使用此版本，已入库设备保留原快照。' + (this.data.exposures ? '有 ' + this.data.exposures + ' 项扩大了对外可见范围。' : '')
      });
      if (!answer.confirmed || !this.active() || visibility !== this.visibility) return;
      const latest = await api.template.publishVersion(detail.id, { baseVersion: detail.version, ...draft });
      if (this.destroyed || this.data.accessBlocked) return;
      this.acceptPublished(latest);
    } catch (error) {
      if (this.destroyed || this.data.accessBlocked) return;
      if (error.code === 409 || !error.code || error.code < 0 || error.code >= 500) {
        await this.recoverDraft(draft,detail);
      } else this.setData({ reviewing: false, error: error.message || '发布未完成，草稿已保留' });
    } finally { if (!this.destroyed) this.setData({ publishing: false }); }
  },
  acceptPublished(latest) {
    this.reset(latest);
    events.emit('catalog:published', latest.id);
    this.$toast('已发布 v' + latest.version);
    wx.pageScrollTo({ scrollTop:0, duration:0 });
  },
  async recoverDraft(draft,detail) {
    try {
      const latest = await api.template.detail(detail.id);
      if (this.destroyed || this.data.accessBlocked) return;
      if (latest.version <= detail.version) throw Error('未查到新版本，请检查网络后重试');
      const remote = version.snapshot(latest);
      if (version.equal(remote,draft)) return this.acceptPublished(latest);
      this.remote = latest;
      this.decisions = {};
      this.setData({ reviewing: false });
      this.compareEdits();
    } catch (error) {
      if (!this.destroyed) this.setData({ reviewing:false, error: error.message || '无法确认发布结果，草稿已保留' });
    }
  },
  compareEdits() {
    const remote = version.snapshot(this.remote);
    const merged = version.merge(this.base,this.data.draft,remote,this.decisions);
    this.proposal = merged.draft;
    this.setData({ merge: { version: this.remote.version, conflicts: merged.conflicts, unresolved: merged.unresolved,
      error: merged.error, remoteChanges: version.diff(this.base,remote) } });
  },
  onResolve(e) {
    const { key, side } = e.currentTarget.dataset;
    if (!this.data.merge || !['local','remote'].includes(side)) return;
    this.decisions[key] = side;
    this.compareEdits();
  },
  onMerge() {
    const result = this.data.merge;
    if (!result || result.unresolved || result.error) return;
    const draft = this.proposal;
    this.reset(this.remote);
    this.change(draft);
    this.$toast(this.data.dirty ? '已合并到草稿，请核对' : '已采用最新版本');
  },
  onKeepDraft() {
    this.setData({ merge: null, error:'草稿已保留。再次核对发布时会重新读取最新版本。' });
    wx.pageScrollTo({ scrollTop:0, duration:0 });
  },
  async loadHistory(reset) {
    if (this.data.historyLoading) return;
    const revision = ++this.historyRevision;
    const page = reset ? 1 : this.data.historyPage + 1;
    this.setData({ historyLoading: true, historyError: '' });
    try {
      const result = await api.template.versions(this.templateId,{ page,pageSize:10 });
      if (this.destroyed || revision !== this.historyRevision) return;
      const saved = reset ? [] : this.historyRows.slice();
      this.historyRows = saved.concat(result.list.filter(next => !saved.some(item => item.version === next.version)));
      this.setData({ history:this.historyRows.map(info), historyPage:page, historyMore:page*result.pageSize<result.total });
    } catch (error) {
      if (revision === this.historyRevision) this.setData({ historyError:error.message || '无法加载版本记录' });
    } finally { if (revision === this.historyRevision) this.setData({ historyLoading:false }); }
  },
  onMoreHistory() { return this.loadHistory(!this.data.history.length); },
  onCompare(e) {
    const selected = this.historyRows[Number(e.currentTarget.dataset.index)];
    if (!selected || this.busy()) return;
    this.restoreFrom = version.snapshot(selected);
    const error = version.validate(this.restoreFrom);
    this.setData({ comparing:{ ...info(selected), changes:version.diff(this.data.draft,this.restoreFrom), error } });
  },
  onCloseCompare() { this.setData({ comparing:null }); },
  async onRestore() {
    if (this.busy() || !this.data.comparing?.changes.length || this.data.comparing.error) return;
    const answer = await confirmSensitive({ title: '用 v' + this.data.comparing.version + ' 生成草稿', confirmText: '使用版本',
      content:'将替换当前草稿，可撤销。核对后需要另行发布才会生效。' });
    if (!answer.confirmed || !this.active() || !this.data.comparing) return;
    this.setData({ comparing:null, tab:0 });
    this.change(this.restoreFrom);
    wx.pageScrollTo({ scrollTop:0, duration:0 });
  },
  onBlockTouch() {}
});
