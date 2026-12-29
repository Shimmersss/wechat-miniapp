const { createPage } = require('../../utils/page');
const { ROUTES } = require('../../utils/router');
const auth = require('../../utils/auth');
const { can } = require('../../utils/permission');
const { PERM } = require('../../constants/roles');
const theme = require('../../utils/theme');
const { openAgentCenter } = require('../../utils/agent-entry');
const { profile, signOut, staffEntry } = require('../../utils/account');
const selection = require('../../utils/shop-selection');

createPage({
  ...selection.methods,
  data: {
    ...selection.defaults, ...profile(null), loginBusy: false, checkingAgent: false, issue: '',
    services: [
      { icon: 'chat', label: '咨询门店', url: ROUTES.CONSULT },
      { icon: 'calendar', label: '预约到店', url: ROUTES.CONSULT, mode: 'appointment' },
      { icon: 'record', label: '服务记录', url: ROUTES.MY_REQUESTS }
    ]
  },
  onLoad() { selection.attach(this, []); },
  onShow() {
    this.refresh();
    if (this.data.user) auth.verifySession().catch(() => {
      if (this.__visible) this.setData({ issue: '暂时无法核对账号，请稍后重试' });
    });
  },
  onUnload() { selection.detach(this); },
  onUserChanged() { this.refresh(); },
  refresh() {
    selection.sync(this);
    const user = auth.getCachedUser();
    this.setData({ user, ...profile(user), showShares: !!user && (!user.staffNo || can(user, PERM.SHARE)), issue: '' });
  },
  async onLogin() {
    if (this.data.loginBusy || this.data.user) return;
    this.setData({ loginBusy: true, issue: '' });
    try { await auth.silentLogin(); }
    catch (e) { if (this.__visible) this.setData({ issue: e.message || '微信登录未完成，请重试' }); }
    finally { if (this.__authOk) this.setData({ loginBusy: false }); }
  },
  onService(e) {
    const item = this.data.services[e.currentTarget.dataset.index];
    if (item) this.$go(item.url, item.mode ? { mode: item.mode } : undefined);
  },
  onComparison() {
    if (this.data.scoped) return;
    this.$go(this.data.compareRows.length ? ROUTES.COMPARE : ROUTES.SEARCH);
  },
  goShares() { this.$go(ROUTES.SHARES); },
  goStaff() { this.$go(staffEntry(auth.getCachedUser())); },
  goAgent() {
    if (this.data.agent) return openAgentCenter(this, () => this.refresh());
    this.$go(ROUTES.AGENT_LANDING);
  },
  onThemeChange() { this.setData({ shopDark: theme.get() === 'dark' }); },
  onLogout: signOut
});
