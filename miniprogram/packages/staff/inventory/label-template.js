const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const events = require('../../../utils/events');
const { renderLabelPreview, barcodeSpan, cellText } = require('./label-pdf');
const {
  PAPER, FIELDS, ALIGN_OPTIONS, LIMITS, DEFAULT_LABEL_TEMPLATE,
  itemHeight, clampItem, mergeLabelTemplate, prepareForSave, newItemId
} = require('./label-template-config');

const clone = value => JSON.parse(JSON.stringify(value));
const FIELD_LABELS = Object.fromEntries(FIELDS.map(field => [field.key, field.label]));
const KIND_LABELS = { text: '文字', barcode: '条形码', line: '横线' };
const SNAP = 0.5;
const SNAP_RANGE = 1;
const PREVIEW_INTERVAL = 120;

/** 没有在库设备时用示例数据预览，号码为演示值。 */
const DEMO_LABEL = {
  unitId: 'demo', qrcodeText: 'demo', name: '示例型号 Pro', storage: '256G', ram: '8G', color: '黑色', grade: '99新',
  battery: '95', shopWarranty: '30', system: '17.2', version: '国行', retail: 3999, wholesale: 3600,
  imei1: '860000000000000', imeiMasked: '86****0000'
};

const fixed = value => Math.round(value * 10) / 10;

/** 松手吸附：网格 0.5 毫米；靠近左右边距或水平中线时贴齐。 */
function snapItem(item) {
  const next = { ...item, y: Math.round(item.y / SNAP) * SNAP };
  if (next.kind === 'barcode') return clampItem(next);
  const center = next.x + next.w / 2;
  if (Math.abs(center - PAPER.w / 2) < SNAP_RANGE) next.x = PAPER.w / 2 - next.w / 2;
  else if (Math.abs(next.x - PAPER.margin) < SNAP_RANGE) next.x = PAPER.margin;
  else if (Math.abs(next.x + next.w - (PAPER.w - PAPER.margin)) < SNAP_RANGE) next.x = PAPER.w - PAPER.margin - next.w;
  else next.x = Math.round(next.x / SNAP) * SNAP;
  return clampItem(next);
}

/** 全店标签样式：老板在标签上拖动摆放各元素，所有员工按同一样式导出 60 × 40 毫米标签。 */
createPage({
  requireStaff: true,
  permission: PERM.LABEL_PRINT,
  data: {
    tab: 'layout',
    tabs: [{ value: 'layout', label: '摆放元素' }, { value: 'prefix', label: '文字前缀' }],
    fields: FIELDS, alignOptions: ALIGN_OPTIONS, limits: LIMITS, kindLabels: KIND_LABELS,
    prefixFields: FIELDS.filter(field => field.prefix),
    config: null, boxes: [], selected: '', current: null, shown: {}, currentPicked: {}, hasBarcode: false,
    paperH: 0, version: 0, canEdit: false, dirty: false, loading: true, saving: false, error: '',
    sample: null, demo: false, previewSrc: '', previewError: ''
  },

  onLoad(query) {
    this.unitId = query.unitId || '';
    this.scale = 0;
    this.flip = false;
    this.setData({ canEdit: this.data.user?.role === 'boss' });
    return this.load();
  },

  onUnload() { clearTimeout(this.previewTimer); },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const [template, sample] = await Promise.all([api.inventory.labelTemplate(), this.loadSample()]);
      this.setData({ version: template.version, sample: sample || DEMO_LABEL, demo: !sample, dirty: false, selected: '' });
      this.setData({ loading: false });
      // 先渲染出标签画布，再量尺寸生成拖动框。
      this.commit(mergeLabelTemplate(template.config));
      this.measurePaper();
    } catch (error) {
      this.setData({ loading: false, error: error.message || '标签样式加载失败' });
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

  /** 标签画布宽度随屏幕变化，量出实际像素后换算毫米。 */
  measurePaper() {
    wx.nextTick(() => {
      this.createSelectorQuery().select('.lt-paper').boundingClientRect((rect) => {
        if (!rect || !rect.width) return;
        this.scale = rect.width / PAPER.w;
        this.setData({ paperH: PAPER.h * this.scale });
        this.commit(this.config);
      }).exec();
    });
  },

  /** 拖动框：位置与尺寸换算成像素；flip 让同值重设也能把拖偏的框拉回吸附位置。 */
  boxesOf(config) {
    const s = this.scale;
    this.flip = !this.flip;
    const jitter = this.flip ? 0.001 : 0;
    const span = barcodeSpan(this.data.sample);
    return config.items.map((item) => {
      const x = item.kind === 'barcode' ? span.x : item.x;
      const w = item.kind === 'barcode' ? span.w : item.w;
      const h = item.kind === 'line' ? 1.6 : itemHeight(item);
      const y = item.kind === 'line' ? item.y - 0.6 : item.y;
      const empty = item.kind === 'text' && !cellText(this.data.sample, item, config, this.data.brand.name);
      return {
        id: item.id, kind: item.kind, empty,
        hint: item.kind === 'text' ? (item.fields.map(key => FIELD_LABELS[key]).join('+') || '未选内容') : '',
        x: x * s + jitter, y: Math.max(0, y) * s + jitter, w: w * s, h: h * s,
        direction: item.kind === 'barcode' ? 'vertical' : 'all'
      };
    });
  },

  /** 整体替换样式：刷新拖动框、选中项工具条与打印预览。 */
  commit(config, dirty) {
    this.config = config;
    const current = config.items.find(item => item.id === this.data.selected) || null;
    this.setData({
      config, boxes: this.scale ? this.boxesOf(config) : [], current,
      shown: current ? { size: fixed(current.size || 0), w: fixed(current.w || 0), h: fixed(current.h || 0) } : {},
      currentPicked: current && current.kind === 'text' ? Object.fromEntries(current.fields.map((key, i) => [key, i + 1])) : {},
      selected: current ? current.id : '',
      hasBarcode: config.items.some(item => item.kind === 'barcode'),
      ...(dirty ? { dirty: true } : {})
    });
    this.renderPreview(config);
  },

  renderPreview(config) {
    const { sample } = this.data;
    if (!sample || !config) return;
    try {
      this.setData({ previewSrc: renderLabelPreview(sample, config, this.data.brand.name), previewError: '' });
    } catch (error) {
      this.setData({ previewError: error.message || '标签预览失败' });
    }
  },

  /** 修改选中元素：在副本上改完整体替换。 */
  editCurrent(mutate) {
    if (!this.data.canEdit || this.data.saving || !this.data.selected) return;
    const config = clone(this.config);
    const index = config.items.findIndex(item => item.id === this.data.selected);
    if (index < 0) return;
    const item = config.items[index];
    if (mutate(item, config) === false) return;
    config.items[index] = clampItem(item);
    this.commit(config, true);
  },

  onTab(e) { this.setData({ tab: e.currentTarget.dataset.value }); },
  onPick(e) {
    const { id } = e.currentTarget.dataset;
    if (id === this.data.selected) return;
    this.setData({ selected: id });
    this.commit(this.config);
  },
  onBlank() {
    if (!this.data.selected) return;
    this.setData({ selected: '' });
    this.commit(this.config);
  },

  /** 拖动中只记位置并节流刷新预览，松手时再吸附、写回。 */
  onDrag(e) {
    if (!this.data.canEdit || e.detail.source !== 'touch' || !this.scale) return;
    const { id } = e.currentTarget.dataset;
    this.drag = { id, x: e.detail.x / this.scale, y: e.detail.y / this.scale };
    if (this.data.selected !== id) this.setData({ selected: id });
    if (this.previewTimer) return;
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      const moved = this.movedConfig();
      if (moved) this.renderPreview(moved);
    }, PREVIEW_INTERVAL);
  },
  movedConfig() {
    if (!this.drag) return null;
    const config = clone(this.config);
    const item = config.items.find(entry => entry.id === this.drag.id);
    if (!item) return null;
    if (item.kind !== 'barcode') item.x = this.drag.x;
    item.y = item.kind === 'line' ? this.drag.y + 0.6 : this.drag.y;
    return config;
  },
  onDragEnd() {
    const moved = this.movedConfig();
    const id = this.drag && this.drag.id;
    this.drag = null;
    clearTimeout(this.previewTimer);
    this.previewTimer = null;
    if (!moved) return;
    moved.items = moved.items.map(item => (item.id === id ? snapItem(item) : item));
    this.commit(moved, true);
  },

  onNudge(e) {
    const dx = Number(e.currentTarget.dataset.dx || 0);
    const dy = Number(e.currentTarget.dataset.dy || 0);
    this.editCurrent((item) => {
      if (item.kind !== 'barcode') item.x += dx;
      item.y += dy;
    });
  },
  onCenter() {
    this.editCurrent((item) => {
      if (item.kind === 'barcode') return false;
      item.x = PAPER.w / 2 - item.w / 2;
    });
  },
  onResize(e) {
    const { key } = e.currentTarget.dataset;
    const delta = Number(e.currentTarget.dataset.delta);
    this.editCurrent((item) => {
      if (key === 'w') {
        // 加宽时保持对齐边不动：靠右的向左长，居中的两边长。
        const before = item.w;
        item.w = Math.min(PAPER.w, Math.max(LIMITS.width, item.w + delta));
        const grow = item.w - before;
        if (item.align === 'right') item.x -= grow;
        else if (item.align === 'center') item.x -= grow / 2;
      } else {
        item[key] = fixed(item[key] + delta);
      }
    });
  },
  onAlign(e) {
    const { value } = e.currentTarget.dataset;
    this.editCurrent((item) => { item.align = value; });
  },
  onBold() { this.editCurrent((item) => { item.bold = !item.bold; }); },
  onCodeText() { this.editCurrent((item) => { item.showText = !item.showText; }); },
  /** 点一次加入（排在已选内容后面），再点一次移除。 */
  onField(e) {
    const { key } = e.currentTarget.dataset;
    let full = false;
    this.editCurrent((item) => {
      if (item.fields.includes(key)) item.fields = item.fields.filter(entry => entry !== key);
      else if (item.fields.length >= LIMITS.fields) { full = true; return false; }
      else item.fields.push(key);
    });
    if (full) this.$toast(`一个文字框最多放 ${LIMITS.fields} 项内容`);
  },
  onText(e) {
    const { value } = e.detail;
    this.editCurrent((item) => { item.text = value; });
  },
  onRemove() {
    if (!this.data.canEdit || !this.data.selected) return;
    const config = clone(this.config);
    config.items = config.items.filter(item => item.id !== this.data.selected);
    this.setData({ selected: '' });
    this.commit(config, true);
  },
  onDuplicate() {
    const { current } = this.data;
    if (!this.data.canEdit || !current || current.kind === 'barcode') return;
    if (this.config.items.length >= LIMITS.items) return this.$toast(`最多 ${LIMITS.items} 个元素`);
    const config = clone(this.config);
    const id = newItemId(config.items);
    config.items.push(clampItem({ ...clone(current), id, y: current.y + 3 }));
    this.setData({ selected: id });
    this.commit(config, true);
  },

  /** 新元素放在标签上半部，选中后可直接拖动。 */
  onAdd(e) {
    const { kind } = e.currentTarget.dataset;
    if (!this.data.canEdit || this.data.saving) return;
    if (this.config.items.length >= LIMITS.items) return this.$toast(`最多 ${LIMITS.items} 个元素`);
    if (kind === 'barcode' && this.data.hasBarcode) return this.$toast('条形码只能有一条');
    const config = clone(this.config);
    const id = newItemId(config.items);
    const item = kind === 'text'
      ? { id, kind, x: PAPER.margin, y: 2, w: 30, size: 3.2, align: 'left', bold: true, fields: ['text'], text: '' }
      : kind === 'barcode' ? { id, kind, y: 14, h: 9, showText: true }
        : { id, kind, x: PAPER.margin, y: 12, w: PAPER.w - PAPER.margin * 2 };
    config.items.push(clampItem(item));
    this.setData({ selected: id, tab: 'layout' });
    this.commit(config, true);
  },

  onPrefix(e) {
    if (!this.data.canEdit || this.data.saving) return;
    const config = clone(this.config);
    config.prefixes[e.currentTarget.dataset.key] = e.detail.value;
    this.commit(config, true);
  },
  onReset() {
    if (!this.data.canEdit || this.data.saving) return;
    this.setData({ selected: '' });
    this.commit(clone(DEFAULT_LABEL_TEMPLATE), true);
  },

  async onSave() {
    const { version, canEdit, saving, dirty } = this.data;
    if (!canEdit || saving || !dirty) return;
    const { config, error } = prepareForSave(this.config);
    if (error) return this.$toast(error);
    this.setData({ saving: true });
    try {
      const res = await api.inventory.saveLabelTemplate({ config, version });
      this.setData({ version: res.version, dirty: false });
      this.commit(mergeLabelTemplate(res.config));
      events.emit('label-template:changed', res);
      this.$toast('标签样式已保存', 'success');
    } catch (err) {
      this.$toast(err.message || '保存失败，请重试');
    } finally {
      this.setData({ saving: false });
    }
  }
});
