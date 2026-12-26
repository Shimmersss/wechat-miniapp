const { createPage } = require('../../utils/page');
const api = require('../../api/index');
const auth = require('../../utils/auth');
const { ROUTES } = require('../../utils/router');
const { openAgentCenter, applicationState } = require('../../utils/agent-entry');
const { isStaff } = require('../../utils/permission');
const { staffEntry } = require('../../utils/account');
const theme = require('../../utils/theme');

createPage({
  data: {
    state: applicationState(), error: '', loading: false, checkingAgent: false, dark: false, expanded: -1,
    links: [
      { icon: 'record', label: '我的订单', path: ROUTES.AGENT_ORDERS },
      { icon: 'agent', label: '收益明细', path: ROUTES.AGENT_COMMISSION },
      { icon: 'chat', label: '邀请代理', path: ROUTES.AGENT_INVITE }
    ],
    steps: [
      { label: '选择现货', note: '审核通过后，挑选门店允许代理转发的在库设备。' },
      { label: '设置加价并分享', note: '在每台上限内设置加价，确认分享价后再转发给顾客。' },
      { label: '成交后对账', note: '门店确认收款后，加价部分记为你的收益，按单线下转账。' }
    ],
    questions: [
      { label: '顾客提交订单后，设备会保留多久？', note: '下单会暂时锁定设备，具体截止时间看订单详情。超时未成交会释放库存。' },
      { label: '顾客退款会影响收益吗？', note: '差价退款不扣收益。整机退货会冲回对应收益，已转账的部分会从后续收益中抵扣。' },
      { label: '可以邀请朋友一起做吗？', note: '可以分享自己的邀请码。只记录直属邀请关系，朋友仍须单独申请并通过门店审核。' }
    ]
  },
  onLoad() { this.revision = 0; },
  onShow() {
    this.setData({ dark: theme.get() === 'dark' });
    return this.loadAgentStatus();
  },
  onPullDownRefresh() { return this.loadAgentStatus().finally(() => wx.stopPullDownRefresh()); },
  onUnload() { this.revision++; },
  onUserChanged(user) {
    if (user?.id === this.accountId && !isStaff(user)) return;
    this.revision++;
    this.setData({ state: applicationState(isStaff(user) ? { status: 'staff' } : {}), error: '', loading: false });
  },
  async loadAgentStatus() {
    const revision = ++this.revision;
    const user = auth.getCachedUser();
    this.accountId = user?.id;
    if (!user || isStaff(user)) {
      this.setData({ state: applicationState(user ? { status: 'staff' } : {}), loading: false, error: '' });
      return;
    }
    this.setData({ loading: true, error: '' });
    try {
      const record = await api.agent.me();
      if (revision !== this.revision || this.accountId !== auth.getCachedUser()?.id) return;
      this.setData({ state: applicationState(record, this.data.privacy) });
      if ((user.agentStatus || 'none') !== record.status) auth.verifySession(true).catch(() => null);
    } catch (error) {
      if (revision === this.revision) this.setData({ error: error.message || '暂时无法确认申请进度，请重试' });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
  onQuestion(e) {
    const index = e.currentTarget.dataset.index;
    this.setData({ expanded: index === this.data.expanded ? -1 : index });
  },
  onShortcut(e) {
    const item = this.data.links[e.currentTarget.dataset.index];
    if (item && !this.data.loading && !this.data.error) return openAgentCenter(this, () => this.loadAgentStatus(), item.path);
  },
  onPrimaryTap() {
    if (this.data.loading || this.data.checkingAgent) return;
    const status = this.data.state.status;
    if (this.data.error || status === 'pending') return this.loadAgentStatus();
    if (status === 'active') return openAgentCenter(this, () => this.loadAgentStatus());
    if (status === 'disabled') return this.$go(ROUTES.CONSULT);
    if (status === 'staff') return this.$go(staffEntry(auth.getCachedUser()));
    this.$go(ROUTES.AGENT_APPLY);
  }
});
