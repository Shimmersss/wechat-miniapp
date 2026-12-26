Component({
  properties: { checked: Boolean, disabled: Boolean, label: String },
  methods: {
    onToggle() {
      if (!this.data.disabled) this.triggerEvent('change', { value: !this.data.checked });
    }
  }
});
