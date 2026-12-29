const api = require('../../../api/index');
const { validateValues } = require('../../../utils/template');
const { money } = require('../../../utils/format');
const { confirmSensitive } = require('../../../utils/confirm');
const media = require('../../../utils/media');
const { CONDITION_TYPE, CONDITION_TYPE_DEVICE } = require('../../../constants/status');
const { priceDraft, priceChange, actions, info } = require('./device-record');
const { plan, albumFiles } = require('./resolve-edits');

const DESCRIPTIONS = [
  { key: 'customerDesc', label: '顾客描述' },
  { key: 'peerDesc', label: '同行描述' },
  { key: 'internalNote', label: '内部备注' }
];
const TITLES = { price: '修改价格', edit: '编辑资料', recheck: '库存复检', media: '管理实拍' };

const allowed = (kind, actions) => ({ edit: actions.canEdit, price: actions.canPrice, media: actions.canAlbum, recheck: actions.canRecheck })[kind];

async function readDraft(kind, detail) {
  let draft;
  const { id } = detail;
  if (kind === 'price') draft = priceDraft(detail);
  else if (kind === 'media') {
    const form = await api.inventory.album(id);
    draft = { ...form, files: albumFiles(form.files), initial: form.files.map(file => file.fileId) };
  } else {
    const form = await (kind === 'recheck' ? api.inventory.recheckForm(id) : api.inventory.editForm(id));
    const fields = form.fields.filter(f => !form.hiddenKeys?.includes(f.key));
    draft = {
      ...form, fields, changes: {}, dirty: [], result: '', original: { ...form.values },
      descriptions: DESCRIPTIONS.filter(f => form[f.key] !== undefined),
      conditionOptions: detail.category === 'phone' ? CONDITION_TYPE : CONDITION_TYPE_DEVICE
    };
  }
  return { ...draft, kind, title: TITLES[kind], touched: false, conflict: false, error: '', review: null };
}

function changedValues(editor, recheck) {
  const fields = editor.fields.filter(f => editor.dirty.includes(f.key) &&
    JSON.stringify(editor.original[f.key]) !== JSON.stringify(editor.values[f.key]));
  const error = validateValues(fields, editor.values);
  if (error) throw new Error(error);
  const patch = {};
  if (fields.length) patch.attributes = Object.fromEntries(fields.map(f => {
    const value = editor.values[f.key];
    return [f.key, f.type === 'image' ? value.map(x => ({ fileId: x.fileId })) : value];
  }));
  if (recheck) {
    if (!['pass', 'fail'].includes(editor.result)) throw new Error('请选择复检结论');
    return { ...patch, result: editor.result, inspectionVersion: editor.inspectionVersion };
  }
  for (const [key, value] of Object.entries(editor.changes)) {
    if (key === 'cost') {
      if (!/^\d{1,12}(\.\d{1,2})?$/.test(String(value).trim())) throw new Error('成本须为非负金额，最多两位小数');
      if (Number(value) !== Number(editor.cost)) patch.cost = String(value).trim();
    } else if (editor[key] !== value) patch[key] = value;
  }
  if (!Object.keys(patch).length) throw new Error('设备资料未修改');
  return { ...patch, editVersion: editor.editVersion };
}

function saveAction(id, draft) {
  if (draft.kind === 'price') {
    const { patch, content } = priceChange(draft);
    return { operation: 'price', title: '确认修改单机价格', content, confirmText: '改价', success: '价格已更新',
      submit: (reason, request) => api.inventory.updatePrice(id, { ...request, ...patch, reason }) };
  }
  if (draft.kind === 'media') {
    const fileIds = draft.files.map(file => file.fileId);
    if (fileIds.length > 9) throw new Error('请先将实拍整理至 9 项以内');
    if (fileIds.join(',') === draft.initial.join(',')) throw new Error('实拍内容和顺序未变化');
    const active = draft.flags.showInShop || draft.flags.sharePeer || draft.flags.shareAgent;
    const intro = fileIds.length ? '将按当前顺序保留 ' + fileIds.length + ' 个公开文件。' : '将移除这台设备的全部公开实拍。';
    return { operation: 'saveAlbum', title: '确认更新公开实拍', confirmText: '保存',
      content: intro + (active ? '当前已开通展示或转发，请确认画面没有个人信息和内部凭证。' : '请先检查画面中是否有个人信息或内部凭证。'),
      success: '实拍已更新', tab: 'photos',
      submit: (reason, request) => api.inventory.saveAlbum(id, { ...request, version: draft.version, fileIds, reason }) };
  }
  if (draft.kind === 'recheck') {
    const patch = changedValues(draft, true);
    const pass = draft.result === 'pass';
    return { operation: 'recheck', title: pass ? '确认复检通过' : '登记复检未通过', confirmText: '登记', tab: 'history',
      content: pass ? '通过后设备恢复可售。请重新核对展示和转发开关。' : '设备将留在待复检状态，检查结果会记录在库存流水中。',
      success: pass ? '已复检入库' : '已记录未通过', submit: (reason, request) => api.inventory.recheck(id, { ...request, ...patch, reason }) };
  }
  const patch = changedValues(draft, false);
  const cost = patch.cost !== undefined ? '成本从 ¥' + money(draft.cost) + ' 改为 ¥' + money(patch.cost) + '。此前未提交的报价将失效。' : '';
  const attrs = (draft.fields || []).filter(f => patch.attributes && Object.prototype.hasOwnProperty.call(patch.attributes, f.key)).map(f => f.label);
  if (patch.condition) attrs.push('新旧状态');
  for (const f of DESCRIPTIONS) if (patch[f.key] !== undefined) attrs.push(f.label);
  return { operation: 'edit', title: '确认修改库存设备资料', confirmText: '保存', success: '设备资料已保存',
    content: [cost, attrs.length ? '更新' + attrs.join('、') + '。' : ''].filter(Boolean).join('\n'),
    submit: (reason, request) => api.inventory.updateDetails(id, { ...request, ...patch, reason }) };
}

const editorMethods = {
  async openEditor(kind) {
    const { actions, detail, privacy } = this.data;
    if (!this.ready() || !allowed(kind, actions)) return;
    if (this.blockedByReceipt()) return;
    if (kind === 'price' && privacy) return this.$toast('请先点眼睛显示金额');
    const epoch = this.epoch;
    this.setData({ opening: true, menu: false, message: '', revealed: false });
    try {
      const editor = await readDraft(kind, detail);
      if (this.active(epoch)) this.setData({ editor });
    } catch (error) {
      if (this.active(epoch)) {
        this.setData({ message: error.message || '打开编辑表单失败' });
        if (Number(error.code) === 409) await this.readRecord();
      }
    } finally { if (this.active(epoch)) this.setData({ opening: false }); }
  },
  async onCompareEdits() {
    const { id, editor, busy, saving, user } = this.data;
    if (!this.active() || !editor?.conflict || busy || saving || this.blockedByReceipt()) return;
    const epoch = this.epoch;
    this.setData({ saving: true });
    try {
      const detail = await api.inventory.detail(id);
      if (!this.active(epoch)) return;
      const options = actions(detail, user, []);
      if (!allowed(editor.kind, options) || detail.status !== this.data.detail.status)
        throw Error('当前状态已变化，无法合并到这份档案。请核对后关闭。');
      const latest = await readDraft(editor.kind, detail);
      if (!this.active(epoch)) return;
      const diff = plan(editor, latest);
      this.merge = { diff, detail, options };
      this.setData({ 'editor.review': diff.stats(), 'editor.error': '' });
    } catch (error) {
      if (this.active(epoch)) this.setData({ 'editor.error': error.message || '未能获取最新档案，原输入已保留' });
    } finally {
      if (this.__authOk) this.setData({ saving: false });
    }
  },
  onPickVersion(e) {
    const { index, choice } = e.currentTarget.dataset;
    const row = this.data.editor?.review?.rows[index];
    if (!this.active() || !row || !this.merge || (row.hidden && this.data.privacy)) return;
    const { diff } = this.merge;
    diff.choose(index, choice);
    const { remaining, keeping, rows } = diff.stats();
    this.setData({ 'editor.review.remaining': remaining, 'editor.review.keeping': keeping,
      ['editor.review.rows[' + index + '].choice']: rows[index].choice });
  },
  onBackToConflict() {
    this.merge = null;
    this.setData({ 'editor.review': null, 'editor.error': '保存前请先与最新档案对照。' });
  },
  onApplyVersions() {
    if (!this.active() || !this.merge || !this.data.editor?.review || this.data.editor.review.remaining) return;
    const { diff, detail, options } = this.merge;
    const editor = diff.apply();
    this.merge = null;
    this.resumeAfterEditor = true;
    this.$warnOnLeave(editor.touched ? '还有未保存的修改，确定离开？' : '');
    this.setData({ editor, detail, actions: options, info: info(detail), coverFailed: false, codes: false, revealed: false });
    this.$toast(editor.kind === 'recheck' ? '请重新选择复检结论' : editor.touched ? '已带入表单，还未保存' : '已使用最新档案');
  },
  onOpenEditor(e) { return this.openEditor(e.currentTarget.dataset.kind); },
  onFieldBusy(e) {
    if (this.__authOk && this.data.editor) this.setData({ busy: Math.max(0, this.data.busy + (e.detail.busy ? 1 : -1)) });
  },
  edit(patch) {
    if (!this.__authOk || !this.data.editor || this.data.editor.conflict || this.data.saving) return;
    if (this.data.receipt || this.data.receiptBusy || this.data.receiptError) return;
    this.setData({ ...patch, 'editor.touched': true, 'editor.error': '' });
    this.$warnOnLeave('设备档案还有未保存的修改，确定离开？');
  },
  onPriceInput(e) { this.edit({ ['editor.rows[' + e.currentTarget.dataset.index + '].value']: e.detail.value }); },
  onFormInput(e) {
    const { key, value } = e.currentTarget.dataset;
    this.edit({ ['editor.changes.' + key]: value === undefined ? e.detail.value : value });
  },
  onAttribute(e) {
    const { key, value } = e.detail;
    const editor = this.data.editor;
    if (!editor?.fields?.some(field => field.key === key)) return;
    this.edit({ ['editor.values.' + key]: value, 'editor.dirty': [...new Set(editor.dirty.concat(key))] });
  },
  onResult(e) { this.edit({ 'editor.result': e.currentTarget.dataset.value }); },
  async onAddMedia() {
    const { editor, busy, saving } = this.data;
    if (editor?.kind !== 'media' || editor.conflict || busy || saving || editor.files.length >= 9) return;
    this.setData({ busy: 1 });
    try {
      const files = await media.pickAndUpload({ count: 9 - editor.files.length, allowVideo: true, scope: 'public', purpose: 'unit' });
      if (this.__authOk && this.data.editor?.version === editor.version && files.length)
        this.edit({ 'editor.files': albumFiles(editor.files.concat(files)) });
    } catch (error) {
      if (this.__authOk && this.data.editor && !/cancel/i.test(error.errMsg || '')) this.setData({ 'editor.error': error.message || '上传未完成，请重试' });
    } finally { if (this.__authOk) this.setData({ busy: 0 }); }
  },
  onArrange(e) {
    const { editor, busy, saving } = this.data;
    if (busy || saving || editor?.kind !== 'media' || editor.conflict) return;
    const { index, direction } = e.currentTarget.dataset, files = editor.files.slice();
    const i = Number(index);
    if (!files[i]) return;
    if (direction === 'remove') files.splice(i, 1);
    else {
      const to = direction === 'first' ? 0 : i + (direction === 'up' ? -1 : 1);
      if (!files[to] || i === to) return;
      files.splice(to, 0, ...files.splice(i, 1));
    }
    this.edit({ 'editor.files': albumFiles(files) });
  },
  async onCloseEditor() {
    const { editor, saving, busy } = this.data;
    if (!editor || saving || busy || this.data.receiptBusy) return;
    if (editor.touched) {
      const epoch = this.epoch;
      this.setData({ saving: true });
      const { confirmed } = await confirmSensitive(this.data.receipt ? {
        title: '关闭编辑器', content: '原提交结果仍可在库存中核对。关闭后，未写入的内容无法恢复。', confirmText: '关闭'
      } : { title: '放弃本次修改', content: '还没有保存的内容会丢失。', confirmText: '放弃' });
      if (this.__authOk) this.setData({ saving: false });
      if (!confirmed || !this.active(epoch)) return;
    }
    this.merge = null;
    this.$warnOnLeave();
    this.setData({ editor: null });
    if (editor.conflict || this.resumeAfterEditor) return this.readRecord();
  },
  onSave() {
    const { id, editor, busy, saving, privacy } = this.data;
    if (!editor || saving || busy || editor.conflict || !this.active()) return;
    if (privacy && (editor.kind === 'price' || editor.changes?.cost !== undefined)) return this.$toast('请先显示金额再核对');
    try { return this.runChange(saveAction(id, editor)); }
    catch (error) { this.setData({ 'editor.error': error.message }); }
  }
};

module.exports = { editorMethods, saveAction, albumFiles };
