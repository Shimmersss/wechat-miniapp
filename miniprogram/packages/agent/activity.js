const api = require('../../api/index');
const { ROUTES } = require('../../utils/router');
const { AGENT_ORDER_STATUS, SETTLEMENT_STATUS } = require('../../constants/status');
const { storeTime } = require('../../utils/format');
const theme = require('../../utils/theme');

const PAGE_SIZE = 20;
const isOrderId = id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
const shortNo = id => String(id || '').replace(/-/g, '').slice(-8).toUpperCase();

function orderRow(item) {
  const reversed = item.earningStatus === 'reversed';
  const hint = item.reversalStatus === 'settled' ? '退货已抵扣'
    : item.reversalStatus === 'pending' ? '退货待抵扣'
      : reversed ? '退货已冲回' : SETTLEMENT_STATUS[item.earningStatus]?.label || '查看收益';
  return {
    ...item, shortNo: shortNo(item.id), hint,
    specs: [item.storage, item.ram && '运行内存 ' + item.ram].filter(Boolean).join(' · '),
    createdText: storeTime(item.createdAt), lockText: storeTime(item.lockExpiresAt, 'MM-DD HH:mm')
  };
}

function earningRow(item) {
  const reversal = item.kind === 'reversal';
  const cancelled = item.status === 'reversed';
  return {
    ...item, shortNo: shortNo(item.orderId), cancelled, reversal,
    createdText: storeTime(item.createdAt), settledText: storeTime(item.settledAt),
    kindText: reversal ? '退货抵扣' : cancelled ? '退货冲回' : '成交收益',
    statusText: reversal ? item.status === 'settled' ? '已抵扣' : '待抵扣'
      : SETTLEMENT_STATUS[item.status]?.label || '待核实'
  };
}

function activity(income) {
  const statusMap = income ? SETTLEMENT_STATUS : AGENT_ORDER_STATUS;
  const filters = [{ value: '', label: '全部' }, ...Object.keys(statusMap).map(value => ({ value, label: statusMap[value].label }))];
  return {
    requireAgent: true,
    data: {
      list: [], summary: null, counts: null, page: 0, total: null, hasMore: false, loading: true, error: '',
      orderId: '', shortNo: '', status: '', dark: false, income, filters, statusMap
    },
    onLoad(query = {}) {
      this.revision = 0;
      const orderId = query.orderId || '';
      const status = filters.some(f => f.value === query.status) ? query.status : '';
      this.setData({ status, orderId, shortNo: shortNo(orderId) });
    },
    onShow() {
      this.setData({ dark: theme.get() === 'dark' });
      return this.load(true);
    },
    onHide() { this.stop(); },
    onUnload() { this.stop(); },
    stop() {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
      this.revision++;
    },
    onPullDownRefresh() { return this.load(true).finally(() => wx.stopPullDownRefresh()); },
    onReachBottom() { if (this.data.hasMore && !this.data.loading && !this.data.error) return this.load(false); },
    onRetry() { if (!this.data.loading) return this.load(this.retryReset); },
    onFilter(e) {
      const status = e.currentTarget.dataset.value;
      if (!filters.some(f => f.value === status) || status === this.data.status) return;
      this.setData({ status, list: [], page: 0, total: null, hasMore: false });
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      return this.load(true);
    },
    onAll() {
      this.setData({ list: [], page: 0, total: null, counts: null, hasMore: false, status: '', orderId: '', shortNo: '' });
      return this.load(true);
    },
    onRelated(e) {
      const orderId = e.currentTarget.dataset.id;
      if (!isOrderId(orderId) || !this.data.list.some(row =>
        income ? row.orderId === orderId : row.id === orderId && row.status === 'sold')) return;
      // 从关联记录打开后，返回即可回到原筛选，避免订单与收益之间堆叠重复页面。
      if (this.data.orderId) {
        const stack = getCurrentPages();
        const last = stack[stack.length - 2];
        if (last && '/' + last.route === (income ? ROUTES.AGENT_ORDERS : ROUTES.AGENT_COMMISSION) &&
            last.data.list?.some(row => (income ? row.id : row.orderId) === orderId)) return this.$back();
      }
      return this.$go(income ? ROUTES.AGENT_ORDERS : ROUTES.AGENT_COMMISSION, { orderId });
    },
    async load(reset) {
      this.stop();
      const revision = this.revision;
      const { status, orderId } = this.data;
      if (orderId && !isOrderId(orderId)) return this.setData({ error: '订单编号无效，请查看全部记录', loading: false });
      const pageSize = reset ? Math.min(100, Math.max(1, this.data.page) * PAGE_SIZE) : PAGE_SIZE;
      const page = reset ? 1 : this.data.page + 1;
      this.setData({ loading: true, error: '' });
      this.retryReset = reset;
      try {
        const params = { status: status || undefined, orderId: orderId || undefined, page, pageSize };
        const result = await (income ? api.agent.commissions(params) : api.agent.orders(params));
        if (revision !== this.revision || !this.__authOk) return;
        const current = reset ? [] : this.data.list;
        const seen = new Set(current.map(item => item.id));
        const rows = result.list.filter(item => !seen.has(item.id)).map(income ? earningRow : orderRow);
        const list = current.concat(rows);
        const counts = result.counts || {};
        const next = reset ? Math.max(1, Math.ceil(rows.length / PAGE_SIZE)) : page;
        this.setData({
          list, page: next, summary: result.summary || null, total: result.total,
          counts: { ...counts, all: Object.values(counts).reduce((total, n) => total + n, 0) },
          hasMore: result.list.length === pageSize && page * pageSize < result.total
        });
        if (!income) this.refreshAtExpiry(list, result.serverTime);
      } catch (error) {
        if (revision === this.revision && this.__authOk) this.setData({ error: error.message || '暂时无法加载，请重试' });
      } finally {
        if (revision === this.revision && this.__authOk) this.setData({ loading: false });
      }
    },
    refreshAtExpiry(list, serverTime) {
      const deadlines = list.filter(row => row.status === 'locked').map(row => Date.parse(row.lockExpiresAt)).filter(Number.isFinite);
      const now = Date.parse(serverTime);
      if (!deadlines.length || !Number.isFinite(now)) return;
      const delay = Math.max(5000, Math.min(...deadlines) - now + 1000);
      this.expiryTimer = setTimeout(() => {
        if (this.__visible && this.__authOk) this.load(true);
      }, delay);
    }
  };
}

module.exports = { activity, orderRow, earningRow };
