const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const events = require('../../../utils/events');
const { renderLabelPreview, writeLabelsPdf } = require('./label-pdf');
const { mergeLabelTemplate } = require('./label-template-config');
const { confirmSensitive } = require('../../../utils/confirm');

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

  onUnload() { this.destroyed = true; if (this.offTemplate) this.offTemplate(); },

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
      const { confirmed, reason } = await confirmSensitive({
        title: '导出设备标签', content: '请核对设备和标签内容，导出记录将写入操作日志。', needReason: true, confirmText: '导出'
      });
      if (!confirmed || this.destroyed) return;
      const { labels } = await api.inventory.exportLabels([this.unitId], reason);
      if (this.destroyed) return;
      const fresh = labels[0];
      if (Object.keys(fresh).length !== Object.keys(label).length || Object.keys(fresh).some(k => fresh[k] !== label[k])) {
        this.setData({ label: labels[0] });
        this.renderPreview();
        return this.$toast('设备资料有变化，请核对新预览');
      }
      const filePath = await writeLabelsPdf(labels, this.data.brand.name, config);
      await new Promise((resolve, reject) => wx.openDocument({
        filePath, fileType: 'pdf', showMenu: true, success: resolve, fail: reject
      }));
    } catch (error) {
      this.$toast(error.message || 'PDF 打开失败，请重试');
    } finally {
      if (!this.destroyed) this.setData({ exporting: false });
    }
  }
});
