const api = require('../../api/index');
const theme = require('../../utils/theme');
const { ROUTES } = require('../../utils/router');
const { confirmSensitive } = require('../../utils/confirm');
const { money } = require('../../utils/format');
const { windowFor, resultPatch } = require('../../utils/shop-page');

const filters = [
  { id: '', text: '全部' }, { id: 'custom', text: '已加价' }, { id: 'default', text: '未加价' },
  { id: 'above', text: '高于零售' }, { id: 'blocked', text: '需调整' }
];

function withSpecs(unit) {
  const memory = [unit.ram, unit.storage].filter(Boolean).join('+');
  const battery = String(unit.battery ?? '').trim().replace(/%$/, '');
  return { ...unit, specs: [memory, unit.color, unit.grade, battery ? '电池 ' + battery + '%' : ''].filter(Boolean).join(' · ') };
}

function amountError(value, max) {
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(value)) return '请输入非负金额，最多两位小数';
  if (Number(value) > max) return '超过每台上限 ¥' + money(max);
  return '';
}

function catalog(manage) {
  return {
    requireAgent: true,
    data: {
      manage, dark: false, filters, filter: '', keyword: '', focusId: '',
      overview: null, overviewError: '', list: [], page: 1, total: null, blocked: 0,
      loading: true, hasMore: false, error: '', notice: '', editor: null, input: '', problem: '',
      quote: null, quoting: false, saving: false, retryQuote: false,
      entries: [
        { text: '我的订单', url: ROUTES.AGENT_ORDERS, icon: 'record' },
        { text: '收益明细', url: ROUTES.AGENT_COMMISSION, icon: 'agent' },
        { text: '加价管理', url: ROUTES.AGENT_MARKUP, icon: 'compare' },
        { text: '邀请代理', url: ROUTES.AGENT_INVITE, icon: 'chat' }
      ]
    },
    onLoad(query = {}) {
      this.revision = this.preview = this.overviewRevision = 0;
      this.setData({ focusId: manage ? query.unitId || '' : '' });
    },
    onShow() {
      this.setData({ dark: theme.get() === 'dark' });
      if (this.data.saving) return;
      if (this.data.editor) return this.previewPrice();
      return this.refresh(true);
    },
    onHide() { this.invalidate(); },
    onUnload() { this.invalidate(); },
    invalidate() {
      this.revision++;
      this.preview++;
      this.overviewRevision++;
      clearTimeout(this.searchTimer);
      clearTimeout(this.previewTimer);
    },
    onPullDownRefresh() {
      if (this.data.editor) return wx.stopPullDownRefresh();
      return this.refresh(false).finally(() => wx.stopPullDownRefresh());
    },
    onShares() { this.$go(ROUTES.SHARES, { channel: 'agent' }); },
    onReachBottom() {
      if (this.data.hasMore && !this.data.editor && !this.data.loading && !this.data.error) return this.load(false);
    },
    refresh(keep) {
      return Promise.all([manage ? null : this.loadOverview(), this.load(true, keep)]);
    },
    async loadOverview() {
      const rev = ++this.overviewRevision;
      this.setData({ overviewError: '' });
      try {
        const overview = await api.agent.overview();
        if (rev === this.overviewRevision) this.setData({ overview });
      } catch (e) {
        if (rev === this.overviewRevision) this.setData({ overview: null, overviewError: e.message || '收益读取失败' });
      }
    },
    async load(reset = true, keep = false) {
      clearTimeout(this.searchTimer);
      const rev = ++this.revision;
      const { focusId, keyword, filter, page } = this.data;
      const params = { keyword: keyword.trim(), filter, unitId: focusId };
      const key = JSON.stringify(params);
      const same = key === this.searchKey;
      this.searchKey = key;
      const request = windowFor(page, reset, same && keep);
      this.setData({ error: '', loading: true, ...(!same ? { list: [], total: null, blocked: 0, hasMore: false } : {}) });
      try {
        const res = await api.agent.units({ ...params, ...request });
        if (rev !== this.revision) return;
        const result = { ...res, list: res.list.map(withSpecs) };
        this.setData({ ...resultPatch(this.data.list, result, request, reset), blocked: res.blocked });
        if (focusId && !this.opened && result.list.length && !this.data.privacy) {
          this.opened = true;
          this.openEditor(result.list[0]);
        }
      } catch (e) {
        if (rev === this.revision) this.setData({ error: e.message || '无法加载库存',
          ...(reset ? { list: [], total: null, hasMore: false } : {}) });
      } finally { if (rev === this.revision) this.setData({ loading: false }); }
    },
    onSearchInput(e) {
      this.revision++;
      clearTimeout(this.searchTimer);
      this.setData({ keyword: e.detail.value, focusId: '', loading: true, error: '' });
      this.searchTimer = setTimeout(() => this.load(), 300);
    },
    onSearch() { wx.hideKeyboard(); return this.load(); },
    onRetry() { return this.load(true, true); },
    onReset() { this.setData({ focusId: '', keyword: '', filter: '' }); return this.load(); },
    onFilter(e) {
      this.setData({ focusId: '', filter: e.currentTarget.dataset.id });
      return this.load();
    },
    onImageError(e) {
      const { index, id } = e.currentTarget.dataset;
      if (this.data.list[index]?.id === id) this.setData({ ['list[' + index + '].cover']: '' });
    },
    onEdit(e) {
      if (this.data.privacy) return this.$toast('请先显示金额再核价');
      const unit = this.data.list[e.currentTarget.dataset.index];
      if (unit && !this.data.loading) this.openEditor(unit);
    },
    openEditor(unit) {
      wx.hideKeyboard();
      this.setData({ notice: '', editor: unit, input: String(unit.markup), quote: null, quoting: false,
        problem: unit.blocked ? '原加价超出新上限，请重新设置' : '', retryQuote: false });
    },
    onClose() {
      if (this.data.saving) return;
      this.preview++;
      clearTimeout(this.previewTimer);
      this.setData({ editor: null, input: '', quote: null, quoting: false, problem: '' });
    },
    onDraft(e) { this.setDraft(e.detail.value.trim()); },
    onLimit(e) { this.setDraft(String(e.currentTarget.dataset.value)); },
    setDraft(input) {
      if (this.data.saving || !this.data.editor) return;
      this.preview++;
      clearTimeout(this.previewTimer);
      const problem = amountError(input, this.data.editor.markupMax);
      const changed = Number(input) !== this.data.editor.markup;
      this.setData({ input, problem, quote: null, retryQuote: false, quoting: !problem && changed });
      if (!problem && changed) this.previewTimer = setTimeout(() => this.previewPrice(), 290);
    },
    async previewPrice() {
      clearTimeout(this.previewTimer);
      const { input, editor } = this.data;
      const rev = ++this.preview;
      if (!editor || this.data.saving || amountError(input, editor.markupMax) || Number(input) === editor.markup) return;
      this.setData({ quoting: true, quote: null, retryQuote: false, problem: '' });
      try {
        const quote = await api.agent.quote(editor.id, { markup: input });
        if (rev !== this.preview) return;
        if (quote.id !== editor.id || quote.markup !== Number(input) || !Number.isFinite(quote.sharePrice) || !quote.revision)
          throw new Error('未取得有效分享价，请重新核对');
        this.setData({ quote });
      } catch (e) {
        if (rev !== this.preview) return;
        this.setData({ problem: e.message || '未能取得分享价', retryQuote: true });
      } finally { if (rev === this.preview) this.setData({ quoting: false }); }
    },
    async onSave() {
      const { editor, quote, input, quoting, saving } = this.data;
      if (!editor || !quote || saving || quoting || this.data.privacy || quote.markup !== Number(input)) return;
      this.setData({ saving: true });
      let refresh = false;
      try {
        const check = await confirmSensitive({
          title: '确认代理加价', needReason: true, confirmText: '确认保存',
          content: [editor.name, '加价 ¥' + input, '分享价 ¥' + quote.sharePrice,
            quote.aboveRetail ? '高于门店零售价 ¥' + quote.retail : '', '仅用于新分享'].filter(Boolean).join('\n')
        });
        if (!check.confirmed || !this.__visible || !this.__authOk || quote.revision !== this.data.quote?.revision) return;
        const saved = await api.agent.setMarkup(editor.id, { markup: input }, quote.revision, check.reason);
        if (!this.__authOk) return;
        const index = this.data.list.findIndex(item => item.id === saved.id);
        this.setData({ editor: null, quote: null, input: '',
          ...(index < 0 ? {} : { ['list[' + index + ']']: withSpecs(saved) }) });
        refresh = true;
        if (this.__visible) this.$toast('已保存，新分享按此价格');
      } catch (e) {
        if (!this.__authOk) return;
        const unknown = !e.code || e.code < 0 || e.code >= 500;
        refresh = unknown || e.code === 409;
        if (refresh) {
          const note = unknown ? '未收到保存回执，请核对当前记录，再决定是否修改。' : e.message || '价格已变化，请重新核价。';
          this.setData({ editor: null, quote: null, notice: editor.name + ' · ' + note });
        } else {
          this.setData({ quote: null, retryQuote: true, problem: e.message || '保存失败，请重新核对' });
        }
      } finally {
        if (this.__authOk) {
          this.setData({ saving: false });
          if (refresh && this.__visible) await this.load(true, true);
        }
      }
    },
    onShare(e) {
      if (this.data.loading || this.data.privacy) return this.$toast('请先核对最新分享价');
      const unit = this.data.list[e.currentTarget.dataset.index];
      if (unit && !unit.blocked) this.$go(ROUTES.POSTER, { unitId: unit.id, channel: 'agent' });
    },
    onOpenLocked() { this.$go(ROUTES.AGENT_ORDERS, { status: 'locked' }); },
    swallow() {}
  };
}

module.exports = { catalog, amountError, withSpecs };
