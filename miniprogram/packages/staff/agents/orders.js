const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { AGENT_ORDER_STATUS } = require('../../../constants/status');
const { can } = require('../../../utils/permission');
const { orderRow, shortNo, expiryDelay } = require('../../../utils/agent-order');
const { adminList } = require('./admin-list');

const directory = adminList({
  placeholder: '搜索设备、代理或订单尾号',
  filters: [
    { value: 'locked', label: '锁定中' }, { value: 'sold', label: '已成交' },
    { value: 'released', label: '已释放' }, { value: '', label: '全部' }
  ],
  fetch: params => api.adminAgent.orders(params),
  display: item => ({
    ...orderRow(item), agentNo: shortNo(item.agentId),
    customerTail: item.customerPhone ? '手机尾号 ' + String(item.customerPhone).slice(-4) : ''
  })
});

createPage({
  ...directory, requireStaff: true,
  permission: [PERM.AGENT_REVIEW, PERM.AGENT_SETTLE, PERM.SALES_CREATE],
  data: {
    ...directory.data, statusMap: AGENT_ORDER_STATUS,
    canFollow: false, canLedger: false, canSale: false
  },
  onLoad(query = {}) {
    const { user } = this.data;
    const agentId = query.agentId || '', orderId = query.orderId || '';
    this.initList(query, '');
    this.setData({
      agentId, orderId, orderNo: shortNo(orderId),
      canFollow: can(user, PERM.CONSULT_MANAGE),
      canLedger: can(user, [PERM.AGENT_REVIEW, PERM.AGENT_SETTLE]),
      canSale: can(user, [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW])
    });
  },
  reload() { return this.load(true); },
  onLoaded(list, result) {
    const delay = expiryDelay(list, result.serverTime);
    if (delay === null) return;
    this.expiryTimer = setTimeout(() => {
      if (this.__visible && this.canLoad()) this.reload();
    }, delay);
  },
  onAll() {
    if (this.data.agentId || this.data.orderId || this.data.keyword) return this.onReset();
    return this.filterBy({ status: '' });
  },
  onAgent(e) {
    const row = this.row(e);
    if (row) return this.filterBy({
      keyword: '', draft: '', status: '', counts: {},
      agentId: row.agentId, agentName: row.agentName, orderId: '', orderNo: ''
    });
  },
  onFollow(e) {
    const row = this.row(e);
    if (row && this.data.canFollow) return this.$go(ROUTES.CUSTOMER_REQUEST_DETAIL, { id: row.id });
  },
  onSale(e) {
    const row = this.row(e);
    if (row?.saleOrderId && this.data.canSale) return this.$go(ROUTES.SALES_DETAIL, { id: row.saleOrderId });
  },
  onLedger(e) {
    const row = this.row(e);
    if (row?.status !== 'sold' || !this.data.canLedger) return;
    if (this.data.orderId) {
      const stack = getCurrentPages();
      const last = stack[stack.length - 2];
      if (last && '/' + last.route === ROUTES.AGENT_SETTLEMENT && last.data.list.some(item => item.orderId === row.id))
        return this.$back();
    }
    return this.$go(ROUTES.AGENT_SETTLEMENT, { orderId: row.id });
  }
});
