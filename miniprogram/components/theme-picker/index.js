const theme = require('../../utils/theme');

Component({
  data: {
    current: 'light',
    themes: [{ key: 'light', label: '浅色' }, { key: 'dark', label: '深色' }, { key: 'retail', label: '零售绿' }]
  },
  lifetimes: {
    attached() {
      this.setData({ current: theme.get() });
      this.unlisten = theme.onChange(({ theme: current }) => {
        this.setData({ current });
        this.triggerEvent('change', { current });
      });
    },
    detached() { this.unlisten?.(); }
  },
  methods: {
    choose(e) {
      const next = e.currentTarget.dataset.value;
      if (next !== this.data.current) theme.set(next);
    }
  }
});
