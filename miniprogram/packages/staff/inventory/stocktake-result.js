const { createPage } = require('../../../utils/page');
const { confirmSensitive } = require('../../../utils/confirm');
const { STOCKTAKE_RESOLUTION } = require('../../../constants/status');
const api = require('../../../api/index');
const { pageOptions } = require('./count-list');
const { shortTime } = require('./count-common');

const choices = type => (type === 'unit' ? ['found', 'pending', 'lost'] : ['handled', 'pending'])
  .map(key => ({ key, label: STOCKTAKE_RESOLUTION[key].label }));

const methods = {
  reviewEntry(row) {
    const type = row.type === 'missing' ? 'unit' : 'extra';
    this.setData({
      selected: row, decisionType: type, options: choices(type), choice: '', note: '', panel: 'decision',
      issue: '', history: [], previous: '', historyTotal: 0, historyPage: 0
    });
    return this.loadHistory();
  },
  onEarlier() { if (!this.data.fetching) return this.loadHistory(false); },
  async loadHistory(reset = true) {
    const { id, decisionType, selected, previous, historyPage } = this.data;
    if (!selected || !this.__authOk || this.data.panel !== 'decision') return;
    const version = this.historyRequest = (this.historyRequest || 0) + 1;
    this.setData({ fetching: true, issue: '' });
    try {
      const page = reset ? 1 : historyPage + 1;
      const res = await api.inventory.stocktakeHistory(id, { type: decisionType, target: selected.target, page, pageSize: 10 });
      if (!this.__authOk || this.historyRequest !== version) return;
      if (!reset && previous !== res.previous) return this.loadHistory();
      const list = res.list.map(x => ({ ...x, label: STOCKTAKE_RESOLUTION[x.resolution].label, time: shortTime(x.at) }));
      const fresh = (selected.latest?.id || 'new') !== res.previous;
      this.setData({
        history: reset ? list : this.data.history.concat(list), previous: res.previous, historyPage: page, historyTotal: res.total,
        ...(reset ? { choice: '', changed: fresh } : {})
      });
    } catch (error) {
      if (this.__authOk && this.historyRequest === version) this.setData({ issue: error.message, previous: '' });
    } finally {
      if (this.__authOk && this.historyRequest === version) this.setData({ fetching: false });
    }
  },
  onChoice(e) {
    const key = e.currentTarget.dataset.key;
    if (!this.idle() || !this.data.previous || this.data.fetching || !this.data.options.some(x => x.key === key)) return;
    this.setData({ choice: key, issue: '' });
  },
  onNote(e) { if (this.idle()) this.setData({ note: e.detail.value }); },
  async onResolve() {
    const { selected, choice, id, fetching, previous, note, decisionType } = this.data;
    if (!selected || !this.idle() || !choice || !previous || fetching) return;
    this.setData({ saving: true, issue: '' });
    try {
      const label = STOCKTAKE_RESOLUTION[choice].label;
      const { confirmed, reason } = await confirmSensitive({
        title: '盘点差异 · ' + label, confirmText: '记录', needReason: true,
        content: '将“' + selected.name + '”登记为“' + label + '”。保留每次处理意见，不会更改库存或生成出入库单。'
      });
      if (!confirmed || !this.__authOk || !this.__visible) return;
      const receipt = await this.execute('records.resolve', request => api.inventory.resolveStocktake(id, {
        ...request, type: decisionType, target: selected.target, previous, resolution: choice, note: note.trim() || reason
      }));
      if (!receipt) return;
      this.setData({ panel: '', note: '', selected: null, history: [], message: '' });
      this.$toast('已记录 · ' + label, 'success');
      await this.load(true, this.data.page);
    } catch (error) {
      if (!this.__authOk) return;
      if (Number(error.code) === 409) {
        this.setData({ choice: '', previous: '' });
        await this.loadHistory();
      } else this.setData({ issue: error.message });
    } finally { if (this.__authOk) this.setData({ saving: false }); }
  }
};
createPage(pageOptions(true, {
  data: { decisionType: '', options: [], history: [], historyTotal: 0, historyPage: 0, fetching: false,
    previous: '', selected: null, note: '', choice: '', changed: false }, methods
}));
