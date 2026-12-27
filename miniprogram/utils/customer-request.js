const { PERM } = require('../constants/roles');
const { LABELS, KIND_LABELS } = require('../constants/customer-requests');
const { storeTime } = require('./format');
const { shortNo, expiryDelay } = require('./agent-order');
const theme = require('./theme');
const sources = { natural: '自然访问', customer: '顾客分享', peer: '同行分享', agent: '代理分享' };
const saleLabels = { sold: '已成交', adjusted: '已退差价', partial_return: '部分退货', returned: '已退货' };
const actions = { contacted: '标记已联系', confirmed: '确认预约', completed: '标记已到店', closed: '结束跟进', cancelled: '取消记录' };
const roles = internal => internal ? { requireStaff: true, permission: PERM.CONSULT_MANAGE } : {};

function slotText(value) {
  return String(value || '').replace(/^(上午|下午|晚间)（门店确认）$/, '$1');
}

function display(row, internal) {
  const order = row.agentOrder;
  const booked = row.kind === 'appointment';
  const title = row.unit?.name || (booked ? '到店预约' : '门店咨询');
  const icon = booked ? 'calendar' : order ? 'record' : 'chat';
  const specs = row.unit ? [row.unit.storage, row.unit.ram && '运行内存 ' + row.unit.ram, row.unit.color].filter(Boolean).join(' · ') : '';
  const slot = slotText(row.timeSlot);
  const progress = row.saleProgress;
  const sold = row.saleRecorded || order?.status === 'sold';
  const status = sold ? progress?.state || 'sold' : row.status;
  const label = sold ? saleLabels[status] || saleLabels.sold : status === 'new' && booked ? '待确认预约'
    : status === 'new' && !internal ? '等待门店联系' : LABELS[status] || '请查看进度';
  const tone = ['closed', 'cancelled', 'returned'].includes(status) ? 'gray' : status === 'new' ? 'orange'
    : ['contacted', 'adjusted', 'partial_return'].includes(status) ? 'blue' : 'green';
  const lockText = order?.status === 'locked' ? storeTime(order.lockExpiresAt, 'MM-DD HH:mm') : '';
  const hint = order?.status === 'released' && !['cancelled', 'closed'].includes(status) ? '保留已结束，请联系门店核实库存' : '';
  return {
    ...row, slot, label, tone, title, icon, specs, lockText, hint,
    lastSale: progress?.latestAt ? (progress.state === 'sold' ? '成交登记' : '退款登记') + ' · ' + storeTime(progress.latestAt) : '',
    shortNo: shortNo(row.id),
    kindLabel: KIND_LABELS[row.kind], sourceLabel: sources[row.source] || '',
    createdLabel: storeTime(row.createdAt), priceLabel: order ? '代理分享价' : '提交时价格',
    amount: order?.sharePrice ?? row.unit?.price ?? null
  };
}

// 顾客退出或切换账号后，旧的时间线、搜索、备注草稿及异步回复均失效。
function lifecycle(internal) {
  return {
    ...roles(internal),
    startIdentity() {
      this.identity = 0;
      this.revision = 0;
      this.viewer = this.data.user;
    },
    onUserChanged(user) {
      if (internal) return;
      const former = this.viewer;
      this.viewer = user;
      if (former?.id === user?.id && former?.role === user?.role) return;
      if (!former && user && this.data.loading) return;
      this.identity++;
      this.stopReading();
      this.resetAccount();
      if (user && this.__visible) return this.reload();
    },
    onShow() {
      this.setData({ dark: theme.get() === 'dark' });
      if (!this.data.saving && !this.data.pending) return this.reload();
    },
    onHide() { this.stopReading(); },
    onUnload() {
      this.identity++;
      this.stopReading();
    },
    stopReading() {
      this.revision++;
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
      this.cleanup?.();
    },
    nextRefresh(list, serverTime) {
      clearTimeout(this.expiryTimer);
      if (!this.__visible || !this.__authOk) return;
      const orders = list.map(item => item.agentOrder).filter(Boolean);
      const end = expiryDelay(orders, serverTime);
      const now = Date.parse(serverTime);
      const midnight = Number.isFinite(now) ? 86400000 - (now + 28800000) % 86400000 + 1500 : null;
      const deltas = [end, midnight].filter(Number.isFinite);
      if (!deltas.length) return;
      this.expiryTimer = setTimeout(() => {
        if (this.__visible && this.__authOk && !this.data.saving && !this.data.pending) this.reload();
      }, Math.min(...deltas));
    },
    onPullDownRefresh() {
      return (this.data.saving || this.data.pending ? Promise.resolve() : this.reload()).finally(() => wx.stopPullDownRefresh());
    },
    top() { if (this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 0 }); }
  };
}
module.exports = { display, lifecycle, actions, slotText };
