const { createPage } = require('../../../utils/page');
const { ROUTES, relaunch } = require('../../../utils/router');
const { profile, signOut } = require('../../../utils/account');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const tools = require('../dashboard/tools');
const todoState = require('../../../utils/dashboard-todos');
const theme = require('../../../utils/theme');
const events = require('../../../utils/events');

createPage({
  requireStaff: true,
  data: {
    roleLabel: '', displayName: '', groups: [], dark: false, canGuide: false,
    toolWord: '', searchable: false, urgent: [], badges: {}
  },
  onLoad() {
    this.updateProfile(this.data.user);
    const update = id => {
      if (this.__authOk && this.__visible && this.data.user?.id === id) this.updateReceipts();
    };
    this.detach = ['inbound:pending','sales:pending','work:pending'].map(event => events.on(event,update));
  },
  onShow() {
    this.onThemeChange();
    this.updateReceipts();
  },
  onUnload() { this.detach?.forEach(off => off()); },
  onUserChanged(user) { this.updateProfile(user); },
  updateProfile(user) {
    this.tools = tools.forUser(user);
    this.setData({
      ...profile(user), groups: tools.groups(this.tools,this.data.toolWord), searchable: this.tools.length > 8,
      canGuide: can(user,Object.values(PERM))
    });
  },
  updateReceipts() {
    const local = todoState.withDrafts([],this.data.user);
    this.setData({ urgent: tools.pendingTodos(local).filter(item => item.urgent), badges: tools.toolBadges(local) });
  },
  onVerify(e) { tools.verify(this,e); },
  onGuide() { if (this.data.canGuide) this.$go(ROUTES.STAFF_GUIDE); },
  onToolSearch(e) {
    const toolWord = e.detail.value;
    this.setData({ toolWord, groups: tools.groups(this.tools,toolWord) });
  },
  onClear() { this.setData({ toolWord:'', groups:tools.groups(this.tools) }); },
  onChooseTool(e) {
    const tool = this.tools.find(t => t.key === e.currentTarget.dataset.key);
    if (tool) this.$go(tool.url);
  },
  onThemeChange() { this.setData({ dark: theme.get() === 'dark' }); },
  onCustomerView() { relaunch(ROUTES.SHOP); },
  onLogout: signOut
});
