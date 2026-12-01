const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const events = require('../../../utils/events');
const { renderLabelPreview } = require('./label-pdf');
const {
  DEFAULT_LABEL_TEMPLATE, CONTENT_TOGGLES, PRICE_OPTIONS, FONT_OPTIONS, TEXT_LIMITS, mergeLabelTemplate
} = require('./label-template-config');

/** 全店标签样式：老板编辑后所有员工按同一样式导出 60 × 40 毫米标签。 */
createPage({
  requireStaff: true,
  permission: PERM.LABEL_PRINT,
  data: {
    tab: 'content',
    tabs: [{ value: 'content', label: '标签内容' }, { value: 'style', label: '样式' }, { value: 'extra', label: '添加元素' }],
    toggles: CONTENT_TOGGLES, priceOptions: PRICE_OPTIONS, fontOptions: FONT_OPTIONS, limits: TEXT_LIMITS,
    config: null, version: 0, canEdit: false, dirty: false, loading: true, saving: false, error: '',
    sample: null, previewSrc: '', previewError: ''
  },

  onLoad(query) {
    this.unitId = query.unitId || '';
    this.setData({ canEdit: this.data.user?.role === 'boss' });
    return this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const [template, sample] = await Promise.all([api.inventory.labelTemplate(), this.loadSample()]);
      this.setData({ config: mergeLabelTemplate(template.config), version: template.version, sample, dirty: false });
      this.renderPreview();
    } catch (error) {
      this.setData({ error: error.message || '标签样式加载失败' });
    } finally {
      this.setData({ loading: false });
    }
  },

  /** 预览用一台真实设备：优先传入的设备，否则取第一台在库设备。 */
  async loadSample() {
    let id = this.unitId;
    if (!id) {
      const res = await api.inventory.list({ status: 'in_stock', page: 1, pageSize: 1 });
      id = res.list[0]?.id;
    }
    return id ? api.inventory.label(id) : null;
  },

  renderPreview() {
    const { sample, config } = this.data;
    if (!sample || !config) return this.setData({ previewSrc: '', previewError: '' });
    try {
      this.setData({ previewSrc: renderLabelPreview(sample, config, this.data.brand.name), previewError: '' });
    } catch (error) {
      this.setData({ previewSrc: '', previewError: error.message || '标签预览失败' });
    }
  },

  update(patch) {
    if (!this.data.canEdit || this.data.saving) return;
    this.setData({ config: { ...this.data.config, ...patch }, dirty: true });
    this.renderPreview();
  },

  onTab(e) { this.setData({ tab: e.currentTarget.dataset.value }); },
  onToggle(e) {
    const { key } = e.currentTarget.dataset;
    this.update({ [key]: !this.data.config[key] });
  },
  onPrice(e) {
    const { value } = e.currentTarget.dataset;
    const { config } = this.data;
    const old = PRICE_OPTIONS.find(option => option.value === config.price);
    const next = PRICE_OPTIONS.find(option => option.value === value);
    // 标题仍是默认文字时跟着价格类型切换，用户改过的标题保留。
    const priceLabel = next.defaultLabel && (!old?.defaultLabel || config.priceLabel === old.defaultLabel)
      ? next.defaultLabel : config.priceLabel;
    this.update({ price: value, priceLabel });
  },
  onFont(e) { this.update({ fontSize: e.currentTarget.dataset.value }); },
  onText(e) { this.update({ [e.currentTarget.dataset.key]: e.detail.value }); },
  onReset() { this.update({ ...DEFAULT_LABEL_TEMPLATE }); },

  async onSave() {
    const { config, version, canEdit, saving, dirty } = this.data;
    if (!canEdit || saving || !dirty) return;
    const trimmed = { ...config, priceLabel: config.priceLabel.trim(), systemLabel: config.systemLabel.trim(), customText: config.customText.trim() };
    if (!trimmed.priceLabel) return this.$toast('请填写价格标题');
    if (!trimmed.systemLabel) return this.$toast('请填写系统版本标题');
    this.setData({ saving: true });
    try {
      const res = await api.inventory.saveLabelTemplate({ config: trimmed, version });
      this.setData({ config: mergeLabelTemplate(res.config), version: res.version, dirty: false });
      events.emit('label-template:changed', res);
      this.$toast('标签样式已保存', 'success');
    } catch (error) {
      this.$toast(error.message || '保存失败，请重试');
    } finally {
      this.setData({ saving: false });
    }
  }
});
