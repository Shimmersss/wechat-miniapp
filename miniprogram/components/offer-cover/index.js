/** 失效地址自动续签一次，之后保留手动重试。列表项重用、切后台和退出时不接受旧响应。 */
const { renew } = require('../../utils/shop-covers');

Component({
  properties: {
    unitId: { type: String, value: '' }, src: { type: String, value: '' },
    kind: { type: String, value: '' }, size: { type: String, value: 'card' }
  },
  data: { replacement: '', state: '' },
  observers: {
    'unitId, src, kind'(id, src, kind) {
      this.version = (this.version || 0) + 1;
      this.attempted = false;
      const state = !src && kind === 'photo' ? 'failed' : '';
      if (this.data.replacement || this.data.state !== state) this.setData({ replacement: '', state });
    }
  },
  lifetimes: {
    attached() { this.visible = true; this.version = this.version || 0; },
    detached() { this.visible = false; this.version++; }
  },
  pageLifetimes: {
    hide() { this.visible = false; this.version++; },
    show() {
      this.visible = true;
      if (this.data.state === 'pending') this.retry();
    }
  },
  methods: {
    onImageError(e) {
      if (e.currentTarget.dataset.src !== (this.data.replacement || this.data.src) || this.data.state) return;
      if (this.attempted) return this.setData({ state: 'failed' });
      return this.retry();
    },
    onRetry() { if (this.data.state === 'failed') return this.retry(); },
    async retry() {
      if (!this.data.unitId) return this.setData({state:'failed'});
      this.setData({ state: 'pending' });
      if (!this.visible) return;
      this.attempted = true;
      const version = ++this.version;
      const result = await renew(this.data.unitId);
      if (!this.visible || version !== this.version) return;
      if (result?.cover) this.setData({ replacement: result.cover, state: '' });
      else this.setData({ state: result?.unavailable ? 'unavailable' : 'failed' });
    }
  }
});
