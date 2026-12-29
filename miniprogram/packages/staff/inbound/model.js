const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { CONDITION_TYPE, CONDITION_TYPE_DEVICE } = require('../../../constants/status');
const { initialValues, validateValues } = require('../../../utils/template');
const { confirmSensitive } = require('../../../utils/confirm');
const { accessKey } = require('../../../utils/permission');
const { date } = require('../../../utils/format');
const { blankCodes, row } = require('./identity');
const repeat = require('./repeat');
const drafts = require('./draft');
const { channels } = require('./pricing');

function templateData(model, template, costPresets) {
  const fields = template?.fields || [];
  const mode = template?.identifierMode || model?.identifierMode || 'imei';
  const parameters = fields.filter(field => field.type !== 'image' && field.key !== 'supplier');
  return {
    model: model ? { id: model.id, name: template?.modelName || model.name, category: template?.category || model.category,
      brandLabel: model.brandLabel || '', series: model.series || '' } : null,
    templateId: template?.id || '', templateVersion: template?.version || 0, templateFields: fields,
    requiredFields: parameters.filter(f => f.required), optionalFields: parameters.filter(f => !f.required),
    supplierRequired: !!fields.find(f => f.key === 'supplier')?.required,
    imageFields: fields.filter(field => field.type === 'image'),
    rowFields: fields.filter(field => repeat.PER_UNIT_KEYS.includes(field.key) && field.type !== 'image')
      .map(f => ({ ...f, required: false })),
    descriptionPresets: template?.descriptionPresets || { peer: [], customer: [] },
    costPresets, identifierMode: mode,
    conditionOptions: mode === 'imei' ? CONDITION_TYPE : CONDITION_TYPE_DEVICE
  };
}
function supplierData(suppliers, chosen) {
  return {
    suppliers: [{ id: '', name: '请选择供应商' }, ...suppliers],
    supplierIndex: chosen ? suppliers.indexOf(chosen) + 1 : 0
  };
}
async function loadSuppliers(user) {
  if (!repeat.supplierAllowed(user)) return [];
  const list = [];
  for (let page = 1; ; page++) {
    const response = await api.supplier.list({ active: true, view: 'options', page, pageSize: 100 });
    list.push(...response.list.map(({ id, name }) => ({ id, name })));
    if (list.length >= response.total || !response.list.length) return list;
  }
}
async function setup(model, user) {
  if (!model) return { template: null, patch: templateData(null, null, []), suppliers: [] };
  const [template, costPresets, suppliers] = await Promise.all([
    api.template.modelForm(model.id),
    user.visibleFields?.includes('cost') ? api.inbound.costPresets({ modelId: model.id }) : [],
    loadSuppliers(user)
  ]);
  return { template, patch: templateData(model, template, costPresets), suppliers };
}
function methods() {
  return {
    onChooseModel() {
      if (!this.locked() && !this.uploadingFiles()) this.$go(ROUTES.TEMPLATES, { select: '1', category: this.data.model?.category });
    },
    async selectModel(model) {
      if (this.locked() || !model?.id) return;
      const { user, rows, activeIndex, form } = this.data;
      const changing = this.data.model && model.id !== this.data.model.id;
      if (changing && this.dirty) {
        const { confirmed } = await confirmSensitive({ title: '切换到 ' + model.name.slice(0, 17),
          content: '将重新填写机况、价格和展示资料。串码规则相同会保留已录入的串码。', confirmText: '切换' });
        if (!confirmed || !this.active() || this.locked()) return;
      }
      this.setData({ modelLoading: true, problem: '' });
      try {
        const { template, patch, suppliers } = await setup(model, user);
        if (this.destroyed || this.data.accessBlocked) return;
        const sameMode = patch.identifierMode === this.data.identifierMode;
        const sameModel = this.data.model?.id === model.id;
        const sameCategory = this.data.model?.category === patch.model.category;
        let saved = {};
        try { saved = wx.getStorageSync(repeat.keyFor(user, patch.model.category)) || {}; } catch (_) {}
        const attributes = initialValues(template.fields);
        const oldFields = Object.fromEntries(this.data.templateFields.map(f => [f.key, f.type]));
        const preferences = sameCategory ? repeat.preferences(this.data.attributes, form.flags, form.supplierId, user) : saved;
        for (const field of template.fields) {
          const value = sameModel && oldFields[field.key] === field.type
            ? this.data.attributes[field.key] : preferences.attributes?.[field.key];
          if (value !== undefined && !validateValues([{ ...field, required: false }], { [field.key]: value })) {
            attributes[field.key] = value;
          }
        }
        const supplier = suppliers.find(s => s.id === preferences.supplierId);
        if (template.fields.some(f => f.key === 'supplier')) attributes.supplier = supplier?.name || '';
        const next = changing ? this.emptyForm() : { ...form };
        if (!sameModel && preferences.flags) next.flags = { ...next.flags, ...preferences.flags };
        next.supplierId = supplier?.id || '';
        if (changing) {
          this.priceTouched = {};
          this.priceRevision++;
          clearTimeout(this.suggestTimer);
        }
        const updated = rows.map(item => {
          const values = { ...item, ...(!sameMode && blankCodes()) };
          if (changing) Object.assign(values, { attributes: {}, cost: '' });
          if (sameModel) values.attributes = Object.fromEntries(patch.rowFields.filter(f =>
            oldFields[f.key] === f.type && item.attributes[f.key] !== undefined &&
            !validateValues([f], item.attributes)).map(f => [f.key, item.attributes[f.key]]));
          return values;
        });
        this.updateRows(updated, activeIndex, {
          ...patch, ...supplierData(suppliers, supplier), attributes, form: next, parameterError: null,
          editingOverrides: false, optionalOpen: false, step: 0,
          ...(changing && { quoting: false, automatic: {}, quoteError: '' }),
          ...(!sameMode && { quantity: '1', batchNoSerial: false, batchReason: '' })
        });
        this.edited();
        if (!sameMode && rows.some(item => item.imei1 || item.serialNo)) this.$toast('串码规则已变化，请重新核对');
      } catch (error) {
        if (!this.destroyed) this.setData({ problem: error.message || '型号资料加载失败，请重新选择' });
      } finally { if (!this.destroyed) this.setData({ modelLoading: false }); }
    },
    onSupplier(e) {
      if (this.locked() || !this.data.canSupplier) return;
      const supplierIndex = Number(e.detail.value), supplier = this.data.suppliers[supplierIndex];
      this.setData({ supplierIndex, 'form.supplierId': supplier?.id || '', 'attributes.supplier': supplier?.id ? supplier.name : '' });
      this.edited();
    },
    readRecent() {
      try {
        const entries = wx.getStorageSync(this.recentKey);
        return Array.isArray(entries) ? entries.filter(item => item?.id && item.name).slice(0, 4) : [];
      } catch (_) { return []; }
    },
    onRecent(e) {
      const model = this.data.recent[Number(e.currentTarget.dataset.index)];
      if (model && !this.data.model && !this.locked()) return this.selectModel(model);
    },
    rememberCommon() {
      const { user, model, attributes, form } = this.data;
      const key = repeat.keyFor(user, model?.category);
      if (!key) return;
      try {
        wx.setStorageSync(key, repeat.preferences(attributes, form.flags, form.supplierId, user));
        const recent = this.readRecent().filter(m => m.id !== model.id);
        wx.setStorageSync(this.recentKey, [{ id: model.id, name: model.name }, ...recent].slice(0, 4));
      }
      catch (_) { this.$toast('入库成功，常用值未能保存'); }
    },
    refreshDraft() {
      try {
        const savedAt = wx.getStorageSync(this.draftKey)?.savedAt;
        this.setData({ hasDraft: !!savedAt, draftTime: savedAt ? date(savedAt, 'MM-DD HH:mm') : '' });
      } catch (_) { this.setData({ hasDraft: false }); }
    },
    async onSaveDraft() {
      if (!this.active() || this.locked() || this.uploadingFiles()) return;
      try {
        const prior = wx.getStorageSync(this.draftKey);
        if (prior?.savedAt && prior.savedAt !== this.activeDraftSavedAt) {
          const ok = await confirmSensitive({ title: '替换本机草稿', content: '此账号的同类入库草稿将由当前内容替换。', confirmText: '替换' });
          if (!ok.confirmed || !this.active() || this.locked() || wx.getStorageSync(this.draftKey)?.savedAt !== prior.savedAt) return;
        }
        const draft = drafts.snapshot(this.data, this.priceTouched);
        draft.access = accessKey(this.data.user);
        wx.setStorageSync(this.draftKey, draft);
        this.activeDraftSavedAt = draft.savedAt;
        this.setDirty(false);
        this.refreshDraft();
        this.$toast('已保存到本机');
      } catch (_) { this.$toast('保存失败，请检查本机存储空间'); }
    },
    async onRestoreDraft() {
      if (!this.active() || this.locked() || this.uploadingFiles()) return;
      if (this.dirty && !(await confirmSensitive({ title: '恢复入库草稿', content: '将替换页面当前内容。', confirmText: '恢复' })).confirmed) return;
      if (this.active()) return this.restoreDraft();
    },
    async restoreDraft() {
      if (this.locked() || !this.draftKey) return;
      this.setData({ restoringDraft: true, problem: '' });
      try {
        const saved = wx.getStorageSync(this.draftKey);
        const { user } = this.data;
        if (!saved?.savedAt || !saved.rows?.length || saved.rows.length > 100) throw Error('没有可恢复的草稿');
        if (saved.access && saved.access !== accessKey(user)) throw Error('该草稿保存后账号权限已变化，无法恢复');
        const { template, patch, suppliers } = await setup(saved.model, user);
        const values = drafts.restoredValues(saved, template, patch.rowFields);
        const supplier = suppliers.find(s => s.id === saved.form.supplierId ||
          (!saved.form.supplierId && s.name === values.attributes.supplier));
        if (template?.fields.some(f => f.key === 'supplier')) values.attributes.supplier = supplier?.name || '';
        const fileGroups = [saved.form.publicImages, ...patch.imageFields.map(field => values.attributes[field.key])];
        const fileFailed = await drafts.refreshFiles(fileGroups, api.file.detail);
        if (this.destroyed || this.data.accessBlocked) return;
        clearTimeout(this.suggestTimer);
        this.priceRevision++;
        this.priceTouched = { ...saved.priceTouched };
        this.activeDraftSavedAt = saved.savedAt;
        const same = (saved.identifierMode || 'imei') === patch.identifierMode;
        const rows = values.rows.map(item => row({ ...item, ...(!same && blankCodes()) }));
        const form = { ...drafts.restoredForm(saved.form, this.emptyForm()), supplierId: supplier?.id || '' };
        const cover = form.publicImages.findIndex(file => file.mediaType !== 'video');
        form.publicImages = form.publicImages.map((file,i) => ({ ...file, cover: i === cover }));
        const priceMode = saved.priceMode === 'margin' ? 'margin' : 'profit';
        for (const c of channels) {
          if (form[c.key] !== '' && this.priceTouched[c.key] === undefined && !form[c[priceMode]]) this.priceTouched[c.key] = true;
        }
        const notices = [];
        if (!same) notices.push('串码方式已变，请重新填写');
        if (values.changed) notices.push('模板已更新，请补核参数');
        if (fileFailed) notices.push('部分附件暂不可预览');
        if (saved.form.supplierId && !supplier) notices.push('原供应商不可用，请重新选择');
        this.updateRows(rows, saved.activeIndex || 0, {
          ...patch, ...supplierData(suppliers, supplier), attributes: values.attributes, form, priceMode,
          quantity: same && saved.quantity ? String(saved.quantity) : '1',
          batchNoSerial: same && !!saved.batchNoSerial, batchReason: same ? saved.batchReason || '' : '',
          step: same && !values.changed && saved.model ? Number(saved.step || 0) : 0,
          editingOverrides: false, optionalOpen: false, parameterError: null, problem: notices.join('。')
        });
        this.queueSuggest();
        this.setDirty(false);
        this.$toast('已恢复入库草稿');
      } catch (error) {
        if (!this.destroyed) this.setData({ problem: error.message || '草稿恢复失败，请重试' });
      } finally { if (!this.destroyed) this.setData({ restoringDraft: false }); }
    },
    async onDeleteDraft() {
      if (!this.active() || this.locked()) return;
      const savedAt = wx.getStorageSync(this.draftKey)?.savedAt;
      const choice = await confirmSensitive({ title: '删除草稿', content: '只删除本机上的这份草稿，页面内容会保留。', confirmText: '删除' });
      if (choice.confirmed && this.active() && !this.locked()) {
        if (savedAt === this.activeDraftSavedAt) this.setDirty(true);
        this.clearDraft(savedAt);
      }
    },
    clearDraft(at) {
      if (!at) return;
      try {
        if (wx.getStorageSync(this.draftKey)?.savedAt === at) wx.removeStorageSync(this.draftKey);
        if (this.activeDraftSavedAt === at) this.activeDraftSavedAt = 0;
        if (!this.destroyed) this.refreshDraft();
      } catch (_) { this.$toast('草稿未能清除，请手动删除'); }
    }
  };
}

module.exports = { methods, templateData };
