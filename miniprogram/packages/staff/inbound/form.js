/** 单台与批量入库共用型号、模板、逐台差异和核对入口。 */
const { PERM } = require('../../../constants/roles');
const { ROUTES, redirect } = require('../../../utils/router');
const { can } = require('../../../utils/permission');
const { NO_SERIAL_REASONS, CONDITION_TYPE } = require('../../../constants/status');
const { confirmSensitive } = require('../../../utils/confirm');
const theme = require('../../../utils/theme');
const events = require('../../../utils/events');
const media = require('../../../utils/media');
const auth = require('../../../utils/auth');
const drafts = require('./draft');
const repeat = require('./repeat');
const identity = require('./identity');
const pricing = require('./pricing');
const submission = require('./submission');
const models = require('./model');

function emptyForm() {
  return {
    condition: 'used', supplierId: '', cost: '', wholesale: '', retail: '', agentBase: '',
    retailProfit: '', wholesaleProfit: '', agentProfit: '', retailMargin: '', wholesaleMargin: '', agentMargin: '',
    peerDesc: '', customerDesc: '', internalNote: '', publicImages: [],
    flags: { showInShop: true, sharePeer: true, shareAgent: false }
  };
}

module.exports = function inboundPage(batch) {
  return {
    requireStaff: true, permission: PERM.INBOUND,
    data: {
      batch, steps: ['识别', '机况', '定价', '展示'], step: 0, dark: false, problem: '', parameterError: null,
      model: null, modelLoading: false, identifierMode: 'imei', conditionOptions: CONDITION_TYPE,
      reasonPresets: NO_SERIAL_REASONS, quantity: '1', quantityAllowed: false, itemCount: 1,
      batchNoSerial: false, batchReason: '', rows: [identity.row()], activeIndex: 0, checks: [], cards: [],
      overrides: 0, activeOverrides: 0, editingOverrides: false, validCount: 0, verifying: false, verifyError: '',
      identifying: false, identification: null, pasting: false, pasted: '', pasteError: '',
      templateId: '', templateVersion: 0, templateFields: [], requiredFields: [], optionalFields: [],
      imageFields: [], rowFields: [], attributes: {}, optionalOpen: false,
      suppliers: [], supplierIndex: 0, supplierRequired: false, canSupplier: false,
      channels: pricing.channels, priceMode: 'profit', costPresets: [], quoting: false, automatic: {}, quoteError: '',
      successResult: null, hasDraft: false, restoringDraft: false, pending: null, pendingError: '',
      submitting: false, uploading: false, fieldUploads: 0, descriptionPresets: { peer: [], customer: [] },
      form: emptyForm()
    },
    ...identity.methods(), ...pricing.methods(), ...submission.methods(), ...models.methods(), emptyForm,
    onLoad(query = {}) {
      this.priceRevision = this.identityRevision = this.visibility = 0;
      this.priceTouched = {};
      const { user, rows } = this.data;
      this.draftKey = drafts.keyFor(user, batch);
      this.recentKey = 'recent_models:' + drafts.keyFor(user, false);
      this.updateRows(rows, 0, {
        recent: this.readRecent(),
        canSupplier: repeat.supplierAllowed(user), mayReceive: can(user, PERM.ACCEPTANCE),
        canView: can(user, PERM.INVENTORY_VIEW), canLabel: can(user, PERM.LABEL_PRINT)
      });
      this.refreshDraft();
      this.readPending();
      this.offModel = events.on('inbound:model-selected', model => {
        const pages = getCurrentPages();
        if (pages[pages.length - 2] === this) this.selectedModel = model;
      });
      if (query.restore === '1' && this.data.hasDraft && !this.data.pending) return this.restoreDraft();
    },
    onShow() {
      this.setData({ dark: theme.get() === 'dark' });
      if (!this.data.submitting && !this.data.successResult) this.readPending();
      const picked = this.selectedModel;
      this.selectedModel = null;
      if (picked && this.active() && !this.locked()) return this.selectModel(picked);
    },
    onHide() { this.visibility++; },
    onUnload() {
      this.destroyed = true;
      this.offModel?.();
      clearTimeout(this.suggestTimer);
      this.dirty = false;
    },
    active() {
      return !this.destroyed && this.__visible && !this.data.accessBlocked &&
        !!this.draftKey && this.draftKey === drafts.keyFor(auth.getCachedUser(), batch);
    },
    locked() {
      const d = this.data;
      return this.destroyed || d.accessBlocked || d.submitting || d.modelLoading || d.restoringDraft ||
        !!d.successResult || !!d.pending || !!d.pendingError;
    },
    uploadingFiles() { return this.data.uploading || this.data.fieldUploads > 0; },
    setDirty(value) {
      if (!!this.dirty === value) return;
      this.dirty = value;
      if (value) wx.enableAlertBeforeUnload?.({ message: '还有未保存的入库内容，离开前可先存草稿。' });
      else wx.disableAlertBeforeUnload?.();
    },
    edited() {
      this.setDirty(true);
      if (this.data.problem || this.data.parameterError) this.setData({ problem: '', parameterError: null });
    },
    top() { wx.pageScrollTo({ scrollTop: 0, duration: 0 }); },
    goStep(step) {
      this.setData({ step, problem: '', parameterError: null });
      this.top();
    },
    onStep(e) {
      if (this.locked() || this.uploadingFiles()) return;
      const step = Number(e.currentTarget.dataset.step);
      if (step > 0 && !this.data.model) return this.$toast('请先选择型号');
      if (step >= 0 && step <= 3 && step !== this.data.step) this.goStep(step);
    },
    async onSwitchMode() {
      if (this.locked() || this.uploadingFiles()) return;
      if (this.dirty) {
        const option = await confirmSensitive({ title: '切换入库方式', content: '先在本机保存当前草稿，再切换到另一种方式。', confirmText: '保存切换' });
        if (!option.confirmed || !this.active()) return;
        await this.onSaveDraft();
        if (this.dirty || !this.active()) return;
      }
      redirect(batch ? ROUTES.INBOUND : ROUTES.INBOUND_BATCH);
    },
    onPurchase() {
      if (this.data.mayReceive && !this.locked() && !this.uploadingFiles()) this.$go(ROUTES.PURCHASE_LIST);
    },
    onCondition(e) {
      if (this.locked()) return;
      this.setData({ 'form.condition': e.currentTarget.dataset.value });
      this.edited();
    },
    onOptional() { this.setData({ optionalOpen: !this.data.optionalOpen }); },
    onFieldBusy(e) { this.setData({ fieldUploads: Math.max(0, this.data.fieldUploads + (e.detail.busy ? 1 : -1)) }); },
    onAttributeChange(e) {
      if (this.locked()) return;
      this.setData({ ['attributes.' + e.detail.key]: e.detail.value });
      this.edited();
    },
    onFlagChange(e) {
      if (this.locked()) return;
      this.setData({ ['form.flags.' + e.currentTarget.dataset.flag]: e.detail.value });
      this.edited();
    },
    onDescription(e) {
      if (this.locked()) return;
      this.setData({ ['form.' + e.currentTarget.dataset.field]: e.detail.value });
      this.edited();
    },
    onQuickDescription(e) {
      if (this.locked()) return;
      const { channel, index } = e.currentTarget.dataset;
      const value = this.data.descriptionPresets[channel][index];
      const key = channel === 'peer' ? 'peerDesc' : 'customerDesc';
      const current = this.data.form[key].trim();
      if (current.split('\n').includes(value)) return;
      const next = current ? current + '\n' + value : value;
      if (next.length > 4000) return this.$toast('描述最多 4000 字');
      this.setData({ ['form.' + key]: next });
      this.edited();
    },
    updateAlbum(files) {
      const first = files.findIndex(file => file.mediaType !== 'video');
      this.setData({ 'form.publicImages': files.map((file, i) => ({ ...file, cover: i === first })) });
      this.edited();
    },
    async onChooseMedia() {
      if (this.locked() || this.uploadingFiles() || this.data.form.publicImages.length >= 9) return;
      this.setData({ uploading: true });
      try {
        const files = await media.pickAndUpload({ count: 9 - this.data.form.publicImages.length, allowVideo: true, scope: 'public', purpose: 'unit' });
        if (this.locked()) return;
        if (files.length) this.updateAlbum(this.data.form.publicImages.concat(files));
      } catch (error) {
        if (!this.destroyed && !String(error.errMsg || '').includes('cancel')) this.$toast('上传未完成，请重试');
      } finally { if (!this.destroyed) this.setData({ uploading: false }); }
    },
    onMediaAction(e) {
      if (this.locked() || this.uploadingFiles()) return;
      const { index, action } = e.currentTarget.dataset, list = this.data.form.publicImages.slice(), i = Number(index);
      if (action === 'delete') list.splice(i, 1);
      else if (action === 'preview') {
        if (!list[i]?.url) return this.$toast('预览暂不可用，请重新上传');
        const available = list.filter(item => item.url);
        return wx.previewMedia({
          current: available.indexOf(list[i]),
          sources: available.map(item => ({ url: item.url, type: item.mediaType === 'video' ? 'video' : 'image' }))
        });
      } else if (action === 'cover' && i > 0) list.unshift(list.splice(i, 1)[0]);
      else {
        const target = i + Number(action);
        if (target < 0 || target >= list.length) return;
        [list[i], list[target]] = [list[target], list[i]];
      }
      this.updateAlbum(list);
    },
    onBlockTouch() {}
  };
};
