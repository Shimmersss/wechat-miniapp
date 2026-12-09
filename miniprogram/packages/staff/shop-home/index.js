const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const media = require('../../../utils/media');
const { LIMITS, POSITION_OPTIONS, TONE_OPTIONS, newTextBlock, newImageBlock, prepareForSave } = require('./config');

const POSITION_LABELS = Object.fromEntries(POSITION_OPTIONS.map(option => [option.value, option.label]));

/** 顾客端首页自定义内容（仅老板）：编排文字块、图片块，保存后顾客打开首页即可看到。 */
createPage({
  requireStaff: true,
  permission: PERM.SHARE,
  data: {
    limits: LIMITS, positionOptions: POSITION_OPTIONS, toneOptions: TONE_OPTIONS, positionLabels: POSITION_LABELS,
    blocks: [], version: 0, active: -1, loaded: false, loading: true, saving: false, uploading: false, dirty: false, error: ''
  },

  onLoad() {
    if (this.data.user?.role !== 'boss') {
      this.setData({ loading: false, error: '仅老板账号可以设置首页内容' });
      return;
    }
    return this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const res = await api.inventory.shopHome();
      this.setData({ blocks: res.config?.blocks || [], version: res.version, dirty: false, active: -1, loaded: true });
    } catch (error) {
      this.setData({ error: error.message || '首页内容加载失败' });
    } finally {
      this.setData({ loading: false });
    }
  },

  edit(index, patch) {
    if (this.data.saving) return;
    this.setData({ [`blocks[${index}]`]: { ...this.data.blocks[index], ...patch }, dirty: true });
  },
  setBlocks(blocks, active = this.data.active) {
    this.setData({ blocks, active, dirty: true });
  },

  onSelect(e) {
    const index = Number(e.currentTarget.dataset.index);
    this.setData({ active: this.data.active === index ? -1 : index });
  },
  onAddText() {
    if (this.data.blocks.length >= LIMITS.blocks) return this.$toast(`最多 ${LIMITS.blocks} 块内容`);
    const blocks = this.data.blocks.concat(newTextBlock());
    this.setBlocks(blocks, blocks.length - 1);
  },
  async onAddImage() {
    if (this.data.uploading || this.data.saving) return;
    if (this.data.blocks.length >= LIMITS.blocks) return this.$toast(`最多 ${LIMITS.blocks} 块内容`);
    this.setData({ uploading: true });
    try {
      const files = await media.pickAndUpload({ count: 1, scope: 'public', purpose: 'shop_home' });
      if (!files.length) return;
      const blocks = this.data.blocks.concat(newImageBlock(files[0]));
      this.setBlocks(blocks, blocks.length - 1);
    } catch (error) {
      if (!/cancel/.test(error.errMsg || '')) this.$toast(error.message || error.errMsg || '图片未上传成功，请重试');
    } finally {
      this.setData({ uploading: false });
    }
  },
  /** 换图：上传新图后替换，原有说明与显示位置保留。 */
  async onReplaceImage(e) {
    const index = Number(e.currentTarget.dataset.index);
    if (this.data.uploading || this.data.saving) return;
    this.setData({ uploading: true });
    try {
      const files = await media.pickAndUpload({ count: 1, scope: 'public', purpose: 'shop_home' });
      if (files.length) this.edit(index, { fileId: files[0].fileId, imageUrl: files[0].url || '' });
    } catch (error) {
      if (!/cancel/.test(error.errMsg || '')) this.$toast(error.message || error.errMsg || '图片未上传成功，请重试');
    } finally {
      this.setData({ uploading: false });
    }
  },
  onMove(e) {
    const index = Number(e.currentTarget.dataset.index);
    const target = index + Number(e.currentTarget.dataset.delta);
    if (target < 0 || target >= this.data.blocks.length) return;
    const blocks = this.data.blocks.slice();
    [blocks[index], blocks[target]] = [blocks[target], blocks[index]];
    this.setBlocks(blocks, this.data.active === index ? target : this.data.active);
  },
  onRemove(e) {
    const index = Number(e.currentTarget.dataset.index);
    this.setBlocks(this.data.blocks.filter((_, i) => i !== index), -1);
  },
  onToggle(e) {
    const index = Number(e.currentTarget.dataset.index);
    this.edit(index, { enabled: !this.data.blocks[index].enabled });
  },
  onPick(e) {
    const { index, key, value } = e.currentTarget.dataset;
    this.edit(Number(index), { [key]: value });
  },
  onInput(e) {
    const { index, key } = e.currentTarget.dataset;
    this.edit(Number(index), { [key]: e.detail.value });
  },

  async onSave() {
    const { version, saving, dirty, uploading } = this.data;
    if (saving || uploading || !dirty) return;
    const { blocks, error } = prepareForSave(this.data.blocks);
    if (error) return this.$toast(error);
    this.setData({ saving: true });
    try {
      const res = await api.inventory.saveShopHome({ config: { blocks }, version });
      this.setData({ blocks: res.config?.blocks || [], version: res.version, dirty: false });
      this.$toast('首页内容已保存', 'success');
    } catch (err) {
      this.$toast(err.message || '保存失败，请重试');
    } finally {
      this.setData({ saving: false });
    }
  }
});
