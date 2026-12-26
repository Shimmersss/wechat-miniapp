const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const events = require('../../../utils/events');
const { renderLabelPreview } = require('./label-pdf');
const {
  FIELDS, PREFIX_KEYS, SIZE_OPTIONS, ALIGN_OPTIONS, FONT_OPTIONS, ROW_TYPES, LIMITS, DEFAULT_LABEL_TEMPLATE,
  mergeLabelTemplate, prepareForSave
} = require('./label-template-config');

const clone = value => JSON.parse(JSON.stringify(value));
const FIELD_LABELS = Object.fromEntries(FIELDS.map(field => [field.key, field.label]));
const ALIGN_LABELS = Object.fromEntries(ALIGN_OPTIONS.map(option => [option.value, option.label]));
const ALIGN_ORDER = { left: 0, center: 1, right: 2 };

/** 行列表的显示数据：每行一句摘要，文字行的格子按左中右排序并标出已选内容。 */
function rowViews(config) {
  return config.rows.map((row) => {
    if (row.type === 'divider') return { type: 'divider', title: '分隔线', summary: '一条横线' };
    if (row.type === 'barcode') return { type: 'barcode', title: '条形码', summary: row.showText ? '下方印号码' : '不印号码', showText: row.showText };
    const cells = row.cells
      .map((cell, index) => ({ ...cell, index, picked: Object.fromEntries(cell.fields.map((key, order) => [key, order + 1])) }))
      .sort((a, b) => ALIGN_ORDER[a.align] - ALIGN_ORDER[b.align]);
    const summary = cells.map(cell => `${ALIGN_LABELS[cell.align]}：${cell.fields.map(key => (key === 'text' && cell.text ? `“${cell.text}”` : FIELD_LABELS[key])).join('+') || '未选内容'}`).join('　');
    return { type: 'text', title: '文字行', summary, cells, canAddCell: row.cells.length < LIMITS.cells };
  });
}

/** 全店标签样式：老板按行编排标签内容与位置，所有员工按同一样式导出 60 × 40 毫米标签。 */
createPage({
  requireStaff: true,
  permission: PERM.LABEL_PRINT,
  data: {
    tab: 'layout',
    tabs: [{ value: 'layout', label: '内容与位置' }, { value: 'style', label: '字号与前缀' }],
    fields: FIELDS, sizeOptions: SIZE_OPTIONS, alignOptions: ALIGN_OPTIONS, fontOptions: FONT_OPTIONS, rowTypes: ROW_TYPES, limits: LIMITS,
    prefixFields: PREFIX_KEYS.map(key => ({ key, label: key === 'warranty' ? '店保期限' : FIELDS.find(field => field.key === key).label })),
    config: null, rows: [], active: -1, hasBarcode: false, version: 0, canEdit: false, dirty: false, loading: true, saving: false, error: '',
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
      this.setData({ version: template.version, sample, dirty: false, active: -1 });
      this.setConfig(mergeLabelTemplate(template.config));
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

  setConfig(config) {
    this.setData({ config, rows: rowViews(config), hasBarcode: config.rows.some(row => row.type === 'barcode') });
    this.renderPreview();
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

  /** 所有修改都在副本上进行，改完整体替换并刷新预览。 */
  edit(mutate) {
    if (!this.data.canEdit || this.data.saving) return;
    const config = clone(this.data.config);
    if (mutate(config) === false) return;
    this.setData({ dirty: true });
    this.setConfig(config);
  },
  cellOf(config, e) {
    const { row, cell } = e.currentTarget.dataset;
    return config.rows[Number(row)].cells[Number(cell)];
  },

  onTab(e) { this.setData({ tab: e.currentTarget.dataset.value }); },
  onSelectRow(e) {
    const index = Number(e.currentTarget.dataset.row);
    this.setData({ active: this.data.active === index ? -1 : index });
  },

  onAddRow(e) {
    const { type } = e.currentTarget.dataset;
    if (this.data.config.rows.length >= LIMITS.rows) return this.$toast(`最多 ${LIMITS.rows} 行`);
    if (type === 'barcode' && this.data.hasBarcode) return this.$toast('条形码只能有一条');
    const row = type === 'text'
      ? { type, cells: [{ align: 'left', size: 'm', fields: [], text: '' }] }
      : type === 'barcode' ? { type, showText: true } : { type };
    this.edit((config) => { config.rows.push(row); });
    this.setData({ active: this.data.config.rows.length - 1 });
  },
  onMoveRow(e) {
    const index = Number(e.currentTarget.dataset.row);
    const target = index + Number(e.currentTarget.dataset.delta);
    this.edit((config) => {
      if (target < 0 || target >= config.rows.length) return false;
      [config.rows[index], config.rows[target]] = [config.rows[target], config.rows[index]];
    });
    if (this.data.active === index) this.setData({ active: target });
  },
  onRemoveRow(e) {
    const index = Number(e.currentTarget.dataset.row);
    this.edit((config) => { config.rows.splice(index, 1); });
    this.setData({ active: -1 });
  },
  onBarcodeText(e) {
    const index = Number(e.currentTarget.dataset.row);
    this.edit((config) => { config.rows[index].showText = !config.rows[index].showText; });
  },

  /** 新格子放在还空着的位置：先右、再中、最后左。 */
  onAddCell(e) {
    const index = Number(e.currentTarget.dataset.row);
    this.edit((config) => {
      const row = config.rows[index];
      const used = row.cells.map(cell => cell.align);
      const align = ['right', 'center', 'left'].find(value => !used.includes(value));
      if (!align) return false;
      row.cells.push({ align, size: 's', fields: [], text: '' });
    });
  },
  onRemoveCell(e) {
    const { row, cell } = e.currentTarget.dataset;
    this.edit((config) => {
      const cells = config.rows[Number(row)].cells;
      if (cells.length <= 1) return false;
      cells.splice(Number(cell), 1);
    });
  },
  /** 换到已被占用的位置时，两格互换位置。 */
  onCellAlign(e) {
    const { row, value } = e.currentTarget.dataset;
    this.edit((config) => {
      const cell = this.cellOf(config, e);
      const other = config.rows[Number(row)].cells.find(item => item !== cell && item.align === value);
      if (other) other.align = cell.align;
      cell.align = value;
    });
  },
  onCellSize(e) {
    const { value } = e.currentTarget.dataset;
    this.edit((config) => { this.cellOf(config, e).size = value; });
  },
  /** 点一次加入（排在已选内容后面），再点一次移除。 */
  onCellField(e) {
    const { key } = e.currentTarget.dataset;
    let full = false;
    this.edit((config) => {
      const cell = this.cellOf(config, e);
      if (cell.fields.includes(key)) cell.fields = cell.fields.filter(item => item !== key);
      else if (cell.fields.length >= LIMITS.fields) { full = true; return false; }
      else cell.fields.push(key);
    });
    if (full) this.$toast(`一格最多放 ${LIMITS.fields} 项内容`);
  },
  onCellText(e) {
    const { value } = e.detail;
    this.edit((config) => { this.cellOf(config, e).text = value; });
  },

  onFont(e) {
    const { value } = e.currentTarget.dataset;
    this.edit((config) => { config.fontSize = value; });
  },
  onPrefix(e) {
    const { key } = e.currentTarget.dataset;
    const { value } = e.detail;
    this.edit((config) => { config.prefixes[key] = value; });
  },
  onReset() {
    this.edit(config => { Object.assign(config, clone(DEFAULT_LABEL_TEMPLATE)); });
    this.setData({ active: -1 });
  },

  async onSave() {
    const { version, canEdit, saving, dirty } = this.data;
    if (!canEdit || saving || !dirty) return;
    const { config, error } = prepareForSave(this.data.config);
    if (error) return this.$toast(error);
    this.setData({ saving: true });
    try {
      const res = await api.inventory.saveLabelTemplate({ config, version });
      this.setData({ version: res.version, dirty: false });
      this.setConfig(mergeLabelTemplate(res.config));
      events.emit('label-template:changed', res);
      this.$toast('标签样式已保存', 'success');
    } catch (err) {
      this.$toast(err.message || '保存失败，请重试');
    } finally {
      this.setData({ saving: false });
    }
  }
});
