const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const events = require('../../../utils/events');
const { renderLabelPreview, writeLabelsPdf } = require('./label-pdf');
const { mergeLabelTemplate } = require('./label-template-config');

/** 单台设备标签：按全店标签样式预览并导出 60 × 40 毫米 PDF。 */
createPage({
  requireStaff: true,
  permission: PERM.LABEL_PRINT,
  data: { label: null, config: null, loading: false, exporting: false, previewSrc: '', previewError: '', error: '', canEditTemplate: false },

  onLoad(query) {
    this.unitId = query.id;
    this.setData({ canEditTemplate: this.data.user?.role === 'boss' });
    this.offTemplate = events.on('label-template:changed', ({ config }) => {
      this.setData({ config: mergeLabelTemplate(config) });
      this.renderPreview();
    });
    return this.loadLabel();
  },

  onUnload() { if (this.offTemplate) this.offTemplate(); },

  async loadLabel() {
    if (this.data.loading) return;
    if (!this.unitId) return this.setData({ error: '缺少设备编号' });
    this.setData({ loading: true, error: '' });
    try {
      const [label, template] = await Promise.all([api.inventory.label(this.unitId), api.inventory.labelTemplate()]);
      this.setData({ label, config: mergeLabelTemplate(template.config) });
      this.renderPreview();
    } catch (error) {
      this.setData({ error: error.message || '设备标签加载失败' });
    } finally {
      this.setData({ loading: false });
    }
  },

  renderPreview() {
    const { label, config } = this.data;
    if (!label || !config) return;
    try {
      this.setData({ previewSrc: renderLabelPreview(label, config, this.data.brand.name), previewError: '' });
    } catch (error) {
      this.setData({ previewSrc: '', previewError: error.message || '标签预览失败' });
    }
  },

  onEditTemplate() { this.$go(ROUTES.LABEL_TEMPLATE, { unitId: this.unitId }); },

  async onPrint() {
    const { label, config, exporting } = this.data;
    if (!label || !config || exporting) return;
    this.setData({ exporting: true });
    try {
      const filePath = await writeLabelsPdf([label], this.data.brand.name, config);
      await new Promise((resolve, reject) => wx.openDocument({
        filePath, fileType: 'pdf', showMenu: true, success: resolve, fail: reject
      }));
    } catch (error) {
      this.$toast(error.message || 'PDF 打开失败，请重试');
    } finally {
      this.setData({ exporting: false });
    }
  }
});
