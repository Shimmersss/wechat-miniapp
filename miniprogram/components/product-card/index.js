/** 仅展示当前渠道已裁剪的商品，长型号允许换行，规格只展示一次。 */
Component({
  properties: {
    unit: { type: Object, value: {} }, actions: { type: Boolean, value: false },
    pair: { type: Boolean, value: false },
    comparing: { type: Boolean, value: false }, dark: { type: Boolean, value: false }
  },
  data: { placeholder: '/assets/images/device-placeholder.png', imageFailed: false, spec: '', batteryLabel: '' },
  observers: {
    unit(unit) {
      if (!unit) return;
      const battery = String(unit.battery ?? '').trim().replace(/%$/, '');
      this.setData({
        imageFailed: false,
        spec: [[unit.ram, unit.storage].filter(Boolean).join('+'), unit.color].filter(Boolean).join(' · '),
        batteryLabel: battery && Number.isFinite(Number(battery)) ? battery + '%' : ''
      });
    }
  },
  methods: {
    onImageError() { this.setData({ imageFailed: true }); },
    onFavorite() { this.triggerEvent('favorite', { id: this.data.unit.id }); },
    onCompare() { this.triggerEvent('compare', { id: this.data.unit.id }); },
    onTap() { this.triggerEvent('select', { id: this.data.unit.id }); }
  }
});
