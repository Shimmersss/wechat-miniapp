const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { UNIT_STATUS } = require('../../../constants/status');
const events = require('../../../utils/events');
const { DEFAULT_SHOP_SORT, RULE_META, VIEW_DAY_OPTIONS, PIN_LIMIT, BRAND_LIMIT, mergeShopSort } = require('./config');

const move = (list, index, delta) => {
  const next = list.slice();
  const target = index + delta;
  if (target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target], next[index]];
  return next;
};

/** 商城综合排序设置（仅老板）：规则按优先级排列，置顶设备单独维护并立即生效。 */
createPage({
  requireStaff: true,
  permission: PERM.SHARE,
  data: {
    ruleMeta: RULE_META, viewDayOptions: VIEW_DAY_OPTIONS, pinLimit: PIN_LIMIT, statusMap: UNIT_STATUS,
    config: null, version: 0, brands: [], availableBrands: [], shadowed: [], brandLabels: {}, pins: [], preview: [],
    loading: true, saving: false, pinning: false, dirty: false, error: ''
  },

  onLoad() {
    if (this.data.user?.role !== 'boss') {
      this.setData({ loading: false, error: '仅老板账号可以设置商城排序' });
      return;
    }
    this.offPins = events.on('pin:units-selected', ids => {
      const pages = getCurrentPages();
      if (pages[pages.length - 2] === this) this.addPins(ids);
    });
    return this.load();
  },

  onUnload() { if (this.offPins) this.offPins(); },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const res = await api.inventory.shopSort();
      this.applyServer(res);
      this.setData({ config: mergeShopSort(res.config), version: res.version, dirty: false });
      this.refreshBrands();
      this.loadPreview();
    } catch (error) {
      this.setData({ error: error.message || '排序设置加载失败' });
    } finally {
      this.setData({ loading: false });
    }
  },

  applyServer(res) {
    const brands = res.brands || [];
    this.setData({
      brands,
      brandLabels: Object.fromEntries(brands.map(brand => [brand.value, brand.label])),
      pins: res.pins || []
    });
  },

  /** 顾客端综合排序前 10 台，规则保存后刷新。 */
  async loadPreview() {
    try {
      const res = await api.shop.units({ page: 1, pageSize: 10 });
      this.setData({ preview: res.list || [] });
    } catch (_) {
      this.setData({ preview: [] });
    }
  },

  setConfig(patch) {
    if (this.data.saving) return;
    this.setData({ config: { ...this.data.config, ...patch }, dirty: true });
    this.refreshBrands();
  },
  /**
   * 可添加的品牌 = 全部品牌去掉已排序的。
   * 上架时间几乎每台都不同，排在已启用的“上架时间”之后的规则基本比较不到，标出来提醒。
   */
  refreshBrands() {
    const { config, brands } = this.data;
    const order = config ? config.brandOrder : [];
    const rules = config ? config.rules : [];
    const shadowed = rules.map((rule, i) => rule.enabled && rules.slice(0, i).some(prev => prev.enabled && prev.key === 'newest'));
    this.setData({ availableBrands: brands.filter(brand => !order.includes(brand.value)), shadowed });
  },

  onToggleRule(e) {
    const index = Number(e.currentTarget.dataset.index);
    const rules = this.data.config.rules.map((rule, i) => (i === index ? { ...rule, enabled: !rule.enabled } : rule));
    this.setConfig({ rules });
  },
  onRuleDir(e) {
    const { index, value } = e.currentTarget.dataset;
    // 选了方向就是要用这条规则，顺带启用。
    const rules = this.data.config.rules.map((rule, i) => (i === Number(index) ? { ...rule, dir: value, enabled: true } : rule));
    this.setConfig({ rules });
  },
  onMoveRule(e) {
    const { index, delta } = e.currentTarget.dataset;
    this.setConfig({ rules: move(this.data.config.rules, Number(index), Number(delta)) });
  },
  onAddBrand(e) {
    const { value } = e.currentTarget.dataset;
    const { brandOrder } = this.data.config;
    if (brandOrder.includes(value)) return;
    if (brandOrder.length >= BRAND_LIMIT) return this.$toast(`品牌最多排 ${BRAND_LIMIT} 个`);
    this.setConfig({ brandOrder: [...brandOrder, value] });
  },
  onMoveBrand(e) {
    const { index, delta } = e.currentTarget.dataset;
    this.setConfig({ brandOrder: move(this.data.config.brandOrder, Number(index), Number(delta)) });
  },
  onRemoveBrand(e) {
    const index = Number(e.currentTarget.dataset.index);
    this.setConfig({ brandOrder: this.data.config.brandOrder.filter((_, i) => i !== index) });
  },
  onViewDays(e) { this.setConfig({ viewDays: Number(e.currentTarget.dataset.value) }); },
  onReset() { this.setConfig(JSON.parse(JSON.stringify(DEFAULT_SHOP_SORT))); },

  async onSave() {
    const { config, version, saving, dirty } = this.data;
    if (saving || !dirty) return;
    this.setData({ saving: true });
    try {
      const res = await api.inventory.saveShopSort({ config, version });
      this.setData({ config: mergeShopSort(res.config), version: res.version, dirty: false });
      this.refreshBrands();
      this.$toast('排序规则已保存', 'success');
      this.loadPreview();
    } catch (error) {
      this.$toast(error.message || '保存失败，请重试');
    } finally {
      this.setData({ saving: false });
    }
  },

  /** 置顶变动立即保存：提交完整列表后重新读取，显示设备名称与状态。 */
  async savePins(unitIds, message) {
    if (this.data.pinning) return;
    this.setData({ pinning: true });
    try {
      await api.inventory.saveShopPins(unitIds);
      const res = await api.inventory.shopSort();
      this.applyServer(res);
      this.$toast(message, 'success');
      this.loadPreview();
    } catch (error) {
      this.$toast(error.message || '置顶保存失败，请重试');
    } finally {
      this.setData({ pinning: false });
    }
  },
  onAddPins() {
    if (this.data.pins.length >= PIN_LIMIT) return this.$toast(`最多置顶 ${PIN_LIMIT} 台`);
    this.$go(ROUTES.INVENTORY, { pick: 'pin' });
  },
  inventoryExclusions() { return this.data.pins.map(pin => pin.unitId); },
  addPins(ids) {
    const current = this.data.pins.map(pin => pin.unitId);
    const next = [...current, ...ids.filter(id => !current.includes(id))];
    if (next.length > PIN_LIMIT) return this.$toast(`最多置顶 ${PIN_LIMIT} 台，请先移除一些`);
    if (next.length === current.length) return;
    return this.savePins(next, '已加入置顶');
  },
  onMovePin(e) {
    const { index, delta } = e.currentTarget.dataset;
    const ids = move(this.data.pins.map(pin => pin.unitId), Number(index), Number(delta));
    return this.savePins(ids, '置顶顺序已更新');
  },
  onRemovePin(e) {
    const index = Number(e.currentTarget.dataset.index);
    return this.savePins(this.data.pins.filter((_, i) => i !== index).map(pin => pin.unitId), '已取消置顶');
  }
});
