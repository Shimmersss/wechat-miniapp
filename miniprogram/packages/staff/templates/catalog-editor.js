const api = require('../../../api/index');
const { confirmSensitive } = require('../../../utils/confirm');
const { supportsRam, validateSpecs, RAM_OPTIONS } = require('../../../utils/template');
const { IDENTIFIER_MODES } = require('../../../constants/status');
const { brandRank } = require('../../../constants/shop-brands');

const CUSTOM = { brand: '', brandLabel: '填写新品牌' };
const MANUAL = '填写新系列';
const labels = ['基本信息','容量与颜色','识别码'];
function lines(text) {
  return String(text || '').split(/[\n,，、;；]+/).map(item => item.trim()).filter(Boolean);
}
function modeIndex(value) { return Math.max(0, IDENTIFIER_MODES.findIndex(m => m.value === value)); }
function initial() {
  return {
    categoryEditor: null, categoryIndex: 0, modelEditor: null, profileLoading: false,
    editTab: 0, editTabs: labels, brandOptions: [], modelSeries: [], identifierModes: IDENTIFIER_MODES,
    baseTemplates: [], saving: false, editError: '', optionsLoading: false, optionsError: '',
    ramOptions: RAM_OPTIONS, storageOptions: ['32G','64G','128G','256G','512G','1T','2T'],
    colorOptions: ['黑色','白色','银色','金色','蓝色','紫色','绿色','粉色','灰色'],
    selectedSpecs: {}
  };
}
function specsOf(form) {
  return {
    storage: lines(form.storageText), color: lines(form.colorText),
    ...(form.ramSupported && { ram: lines(form.ramText) })
  };
}
function selections(form) {
  const result = {};
  for (const [key, list] of Object.entries(specsOf(form))) {
    result[key] = Object.fromEntries(list.map(label => [label,true]));
  }
  return result;
}
function payloadOf(model) {
  return {
    ...(model.id && { version: model.version }), category: model.category, name: model.name.trim(),
    brandLabel: model.brandLabel.trim(), ...(model.brandId && { brandId: model.brandId }), series: model.series.trim(),
    specs: specsOf(model), tacSource: model.tacSource.trim(), tacs: model.tacsText.split(/[\s,，、;；]+/).filter(Boolean)
  };
}
function issue(payload) {
  if (![payload.name,payload.brandLabel,payload.series].every(Boolean)) return { tab: 0, text: '请填写品牌、系列和型号' };
  const error = validateSpecs(payload.specs);
  if (error) return { tab: 1, text: error };
  const { tacs, tacSource } = payload;
  if (tacs.length > 100 || tacs.some(t => !/^\d{8}$/.test(t)) || new Set(tacs).size !== tacs.length) {
    return { tab: 2, text: '识别码须为 8 位数字，最多 100 个且不可重复' };
  }
  if (tacs.length && !tacSource) return { tab: 2, text: '请记录实机核验来源' };
  return null;
}

const methods = {
  markEditor(dirty) {
    if (this.editorDirty === dirty) return;
    this.editorDirty = dirty;
    if (dirty) wx.enableAlertBeforeUnload?.({ message: '还有未保存的资料，离开将丢失修改。' });
    else wx.disableAlertBeforeUnload?.();
  },
  edit(patch) {
    if (this.data.saving || !this.canEdit()) return;
    this.markEditor(true);
    this.setData({ ...patch, editError: '' });
  },
  startCategory(category) {
    if (this.editing() || !this.canEdit()) return;
    const baseTemplates = this.data.filters.filter(c => c.templateId).map(c => ({
      id: c.templateId, name: c.label + ' · ' + c.templateName
    }));
    const baseIndex = Math.max(0, baseTemplates.findIndex(t => t.id === this.data.categoryInfo?.templateId));
    this.editRevision++;
    this.setData({ editError: '', baseTemplates, categoryEditor: {
      id: category?.value || '', version: category?.version || '', label: category?.label || '', baseIndex,
      modeIndex: modeIndex(category?.identifierMode || 'serial'), locked: !!category?.hasUnits
    } });
  },
  onAddCategory() { this.startCategory(); },
  onRenameCategory() { if (this.data.categoryInfo) this.startCategory(this.data.categoryInfo); },
  onCategoryInput(e) { this.edit({ 'categoryEditor.label': e.detail.value }); },
  onModePick(e) {
    if (!this.data.categoryEditor.locked) this.edit({ 'categoryEditor.modeIndex': Number(e.currentTarget.dataset.index) });
  },
  onBasePick(e) { this.edit({ 'categoryEditor.baseIndex': Number(e.detail.value) }); },
  async onSaveCategory() {
    const draft = this.data.categoryEditor;
    if (!this.canEdit() || this.data.saving || !draft) return;
    const base = this.data.baseTemplates[draft.baseIndex];
    const label = draft.label.trim(), identifierMode = IDENTIFIER_MODES[draft.modeIndex].value;
    if (!label) return this.setData({ editError: '请填写分类名称' });
    if (!draft.id && !base) return this.setData({ editError: '请选择需要复制的基础模板' });
    this.setData({ saving: true, editError: '' });
    try {
      const result = draft.id
        ? await api.template.updateCategory(draft.id, { label, identifierMode, version: draft.version })
        : await api.template.createCategory({ label, identifierMode, copyTemplateId: base.id });
      if (!this.enabled || this.data.accessBlocked) return;
      this.finishEditing();
      this.$toast(draft.id ? '分类已保存' : '分类与模板已创建');
      await this.reload({ category: result.value, brand: '', series: '', keyword: '', categoryInfo: null });
    } catch (error) {
      if (this.enabled) this.setData({ editError: error.message || '保存失败，请重新核对' });
    } finally { if (this.enabled) this.setData({ saving: false }); }
  },
  async readProfile(id) {
    if (!this.canEdit() || this.editing()) return;
    const revision = ++this.editRevision;
    this.setData({ profileLoading: true });
    try {
      const item = await api.template.profile(id);
      if (!this.canEdit() || revision !== this.editRevision) return;
      return this.openModel(item);
    } catch (error) {
      if (this.canEdit() && revision === this.editRevision) this.$toast(error.message || '型号加载失败，请刷新');
    } finally { if (this.enabled) this.setData({ profileLoading: false }); }
  },
  onAddModel() {
    if (this.canEdit() && !this.editing() && this.data.filters.length) return this.openModel();
  },
  openModel(model) {
    const category = model?.category || this.data.category || this.data.filters[0].value;
    const brand = model ? { brand: model.brand, brandLabel: model.brandLabel } : this.data.activeBrand;
    const specs = model?.specs || {};
    const form = {
      id: model?.id || '', linked: !!model?.linked, version: model?.version || '', originalName: model?.name || '',
      name: model?.name || '', category, brandId: brand?.brand || '', brandLabel: brand?.brandLabel || '',
      brandIndex: brand ? 1 : 0, series: model?.series || this.data.series || '', seriesIndex: 0,
      tacSource: model?.tacSource || '', tacsText: (model?.tacs || []).join('\n'), ramSupported: supportsRam(category),
      ramText: (specs.ram || []).join('\n'), storageText: (specs.storage || []).join('\n'), colorText: (specs.color || []).join('\n')
    };
    this.editRevision++;
    this.setData({ editTab: 0, editError: '', modelEditor: form, selectedSpecs: selections(form),
      categoryIndex: Math.max(0,this.data.filters.findIndex(item => item.value === category)),
      brandOptions: brand ? [CUSTOM,brand] : [CUSTOM], modelSeries: [MANUAL] });
    return this.loadModelOptions(true);
  },
  async loadModelOptions(allBrands = false) {
    const revision = ++this.optionsRevision;
    const { category, brandId, series } = this.data.modelEditor;
    this.setData({ optionsLoading: true, optionsError: '' });
    try {
      const [brands, seriesNames] = await Promise.all([
        allBrands ? api.template.modelBrands() : null,
        brandId ? api.template.modelSeries({ category, brand: brandId }) : []
      ]);
      if (revision !== this.optionsRevision || !this.enabled || this.data.accessBlocked) return;
      const brandOptions = !brands ? this.data.brandOptions : [CUSTOM, ...brands.slice().sort((a,b) =>
        brandRank(a.brand,a.brandLabel) - brandRank(b.brand,b.brandLabel) || b.count - a.count)];
      const brandIndex = Math.max(0,brandOptions.findIndex(item => item.brand === brandId));
      this.setData({ brandOptions, modelSeries: [MANUAL,...seriesNames], 'modelEditor.brandIndex': brandIndex,
        'modelEditor.brandId': brandOptions[brandIndex].brand, 'modelEditor.seriesIndex': seriesNames.indexOf(series) + 1,
        ...(brandIndex && { 'modelEditor.brandLabel': brandOptions[brandIndex].brandLabel }) });
    } catch (error) {
      if (revision === this.optionsRevision && this.enabled) this.setData({ optionsError: error.message || '选项加载失败' });
    } finally { if (revision === this.optionsRevision && this.enabled) this.setData({ optionsLoading: false }); }
  },
  onReloadOptions() { return this.loadModelOptions(true); },
  onEditTab(e) { this.setData({ editTab: Number(e.currentTarget.dataset.index) }); },
  onModelInput(e) {
    const { field } = e.currentTarget.dataset;
    if (this.data.optionsLoading && ['brandLabel','series'].includes(field)) return;
    const update = { ['modelEditor.' + field]: e.detail.value };
    if (['storageText','ramText','colorText'].includes(field)) {
      update.selectedSpecs = selections({ ...this.data.modelEditor, [field]: e.detail.value });
    }
    this.edit(update);
  },
  onCategoryPick(e) {
    if (this.data.saving || this.data.modelEditor.linked || this.data.optionsLoading) return;
    const index = Number(e.detail.value), category = this.data.filters[index].value;
    if (category === this.data.modelEditor.category) return;
    this.edit({ categoryIndex: index, 'modelEditor.category': category, 'modelEditor.ramSupported': supportsRam(category) });
    return this.resetSeries();
  },
  onBrandPick(e) {
    if (this.data.saving || this.data.optionsLoading) return;
    const index = Number(e.detail.value), brand = this.data.brandOptions[index];
    if (index === this.data.modelEditor.brandIndex) return;
    this.edit({ 'modelEditor.brandIndex': index, 'modelEditor.brandId': brand.brand,
      'modelEditor.brandLabel': index ? brand.brandLabel : '' });
    return this.resetSeries();
  },
  resetSeries() {
    this.edit({ modelSeries: [MANUAL], 'modelEditor.series': '', 'modelEditor.seriesIndex': 0 });
    return this.loadModelOptions();
  },
  onSeriesPick(e) {
    const index = Number(e.detail.value);
    if (index !== this.data.modelEditor.seriesIndex) {
      this.edit({ 'modelEditor.seriesIndex': index, 'modelEditor.series': index ? this.data.modelSeries[index] : '' });
    }
  },
  onSpec(e) {
    const { label, key } = e.currentTarget.dataset;
    const field = key + 'Text', list = lines(this.data.modelEditor[field]);
    const text = (list.includes(label) ? list.filter(item => item !== label) : list.concat(label)).join('\n');
    this.onModelInput({ currentTarget: { dataset: { field } }, detail: { value: text } });
  },
  onDuplicate() {
    const old = this.data.modelEditor;
    if (!old?.id || !this.canEdit() || this.data.saving) return;
    this.edit({ editTab: 0, modelEditor: {
      ...old, id: '', version: '', name: '', originalName: '', linked: false, tacsText: '', tacSource: ''
    } });
    this.$toast('已复制规格，请填写新型号');
  },
  async onSaveModel() {
    const { modelEditor: draft, saving, optionsLoading, optionsError } = this.data;
    if (!this.canEdit() || saving || optionsLoading || optionsError || !draft) return;
    const payload = payloadOf(draft), error = issue(payload);
    if (error) return this.setData({ editTab: error.tab, editError: error.text });
    this.setData({ saving: true, editError: '' });
    try {
      const result = draft.id ? await api.template.updateModel(draft.id, payload) : await api.template.createModel(payload);
      if (!this.enabled || this.data.accessBlocked) return;
      this.finishEditing();
      this.$toast(draft.id ? '已保存型号' : '型号已添加');
      await this.reload({ category: result.category, brand: result.brand, series: '', keyword: result.name.slice(0,80),
        activeBrand: null, categoryInfo: null });
    } catch (error) {
      if (this.enabled) this.setData({ editError: error.message || '保存失败，请重新核对' });
    } finally { if (this.enabled) this.setData({ saving: false }); }
  },
  async onDeleteModel() {
    const draft = this.data.modelEditor;
    if (!this.canEdit() || this.data.saving || !draft?.id || draft.linked) return;
    const visibility = this.visibility;
    this.setData({ saving: true, editError: '' });
    try {
      const answer = await confirmSensitive({ title: '删除型号', confirmText: '删除',
        content: '删除「' + draft.originalName + '」及其识别码。已有关联业务的型号不能删除。' });
      if (!answer.confirmed || !this.canEdit() || this.visibility !== visibility) return;
      await api.template.deleteModel(draft.id, draft.version);
      if (!this.enabled || this.data.accessBlocked) return;
      this.finishEditing();
      this.$toast('型号已删除');
      await this.reload({ keyword: '' });
    } catch (error) {
      if (this.enabled) this.setData({ editError: error.message || '未能删除型号' });
    } finally { if (this.enabled) this.setData({ saving: false }); }
  },
  finishEditing() {
    this.markEditor(false);
    this.optionsRevision++;
    this.editRevision++;
    this.setData({ modelEditor: null, categoryEditor: null, optionsLoading: false, optionsError: '', editError: '' });
  },
  async onCloseEditor() {
    if (this.data.saving) return;
    if (this.editorDirty && !(await confirmSensitive({
      title: '放弃此次修改', content: '退出后将丢失未保存的内容。', confirmText: '放弃'
    })).confirmed) return;
    if (this.canEdit() && !this.data.saving) this.finishEditing();
  }
};
module.exports = { methods, initial, payloadOf, issue };
