Component({
  properties: {
    rows: { type: Array, value: [] },
    placement: { type: String, value: 'bottom' }
  },
  methods: {
    onClear() { this.triggerEvent('clear'); },
    onView() { this.triggerEvent('view'); }
  }
});
