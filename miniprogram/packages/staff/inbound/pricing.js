const api = require('../../../api/index');
const channels = [
  { key: 'retail', label: '零售价', profit: 'retailProfit', margin: 'retailMargin', flag: 'showInShop', audience: '商城展示' },
  { key: 'wholesale', label: '同行价', profit: 'wholesaleProfit', margin: 'wholesaleMargin', flag: 'sharePeer', audience: '同行分享' },
  { key: 'agentBase', label: '代理底价', profit: 'agentProfit', margin: 'agentMargin', flag: 'shareAgent', audience: '允许代理转发' }
];
const amount = value => /^\d{1,12}(\.\d{1,2})?$/.test(String(value).trim());
const hasValue = value => value !== undefined && value !== null && value !== '';
function methods() {
  return {
    onPriceMode(e) {
      const mode = e.currentTarget.dataset.mode;
      if (this.locked() || this.data.priceMode === mode) return;
      this.setData({ priceMode: mode });
      this.edited();
      this.queueSuggest();
    },
    onCostPreset(e) {
      if (this.locked()) return;
      this.setData({ 'form.cost': String(e.currentTarget.dataset.cost) });
      this.edited();
      this.queueSuggest();
    },
    onPriceInput(e) {
      if (this.locked()) return;
      const { field } = e.currentTarget.dataset;
      const patch = { ['form.' + field]: e.detail.value };
      for (const c of channels) {
        if (c.key === field) {
          // 手动金额优先于进价变动、另一渠道的目标和已经发出的报价。
          this.priceTouched[c.key] = true;
          patch['form.' + c.profit] = '';
          patch['form.' + c.margin] = '';
        } else if (c.profit === field || c.margin === field) this.priceTouched[c.key] = false;
      }
      this.setData(patch);
      this.edited();
      this.queueSuggest();
    },
    onFollowPeer() {
      if (this.locked()) return;
      this.priceTouched.agentBase = false;
      this.setData({ 'form.agentProfit': '', 'form.agentMargin': '' });
      this.edited();
      this.queueSuggest();
    },
    queueSuggest() {
      const { form, priceMode } = this.data;
      clearTimeout(this.suggestTimer);
      const revision = ++this.priceRevision;
      const input = { cost: form.cost }, clear = {};
      const automatic = {};
      for (const c of channels) {
        const target = c[priceMode];
        if (hasValue(form[target]) && !this.priceTouched[c.key]) input[target] = form[target];
        if (this.priceTouched[c.key]) continue;
        clear['form.' + c.key] = '';
        automatic[c.key] = hasValue(input[target]) ||
          (c.key === 'agentBase' && hasValue(input[channels[1][priceMode]]));
      }
      this.setData({ ...clear, automatic, quoting: false, quoteError: '' });
      if (!hasValue(form.cost) || Object.keys(input).length === 1) return;
      const invalid = Object.keys(input).some(k => !amount(input[k]) || (k.endsWith('Margin') && Number(input[k]) >= 100));
      if (invalid) {
        this.setData({ quoteError: '金额最多两位小数，目标毛利率应低于 100%' });
        return;
      }
      this.setData({ quoting: true });
      this.suggestTimer = setTimeout(() => this.getSuggestion(input, revision), 280);
    },
    async getSuggestion(input, revision) {
      try {
        const result = await api.inbound.suggestPrice(input);
        if (this.destroyed || this.data.accessBlocked || revision !== this.priceRevision) return;
        const patch = {};
        for (const { key } of channels) {
          if (this.priceTouched[key] || !this.data.automatic[key]) continue;
          if (!amount(result[key])) throw Error('未能取得完整建议价，请重试');
          patch['form.' + key] = String(result[key]);
        }
        this.setData(patch);
      } catch (error) {
        if (revision === this.priceRevision && !this.destroyed) this.setData({ quoteError: error.message || '建议价暂不可用' });
      } finally {
        if (revision === this.priceRevision && !this.destroyed) this.setData({ quoting: false });
      }
    },
    onRetryPrice() { if (!this.locked()) this.queueSuggest(); }
  };
}
module.exports = { amount, channels, methods };
