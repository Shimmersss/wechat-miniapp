/** 员工导航。只展示本账号有权进入的页面，待办角标在本机核对记录变化时立即更新。 */
const theme = require('../../utils/theme');
const auth = require('../../utils/auth');
const api = require('../../api/index');
const events = require('../../utils/events');
const todoState = require('../../utils/dashboard-todos');
const { can, isStaff } = require('../../utils/permission');
const { PERM } = require('../../constants/roles');
const ROUTES = require('../../constants/routes');
const TABS = [
  { key: 'dashboard', text: '工作台', icon: 'dashboard', url: ROUTES.DASHBOARD, perm: PERM.DASHBOARD_VIEW },
  { key: 'inventory', text: '库存', icon: 'box', url: ROUTES.INVENTORY, perm: PERM.INVENTORY_VIEW },
  { key: 'pos', text: '开单', icon: 'plus', url: ROUTES.POS, perm: PERM.SALES_CREATE },
  { key: 'stats', text: '报表', icon: 'chart', url: ROUTES.STATS, perm: [PERM.STATS_VIEW, PERM.DASHBOARD_VIEW] },
  { key: 'profile', text: '我的', icon: 'user', url: ROUTES.STAFF_PROFILE }
];

Component({
  properties: { dashboardCount: { type: Number, value: 0 }, active: { type: String, value: 'dashboard' } },
  data: { tabs: [], todoCount: 0, dark: false },
  lifetimes: {
    attached() {
      this.setData({ dark: theme.get() === 'dark' });
      this.syncUser();
      this.unsub = [
        theme.onChange(({ theme: name }) => this.setData({ dark: name === 'dark' })),
        events.on('auth:changed', () => this.syncUser()),
        events.on('inbound:pending', id => this.updateBadge(id)),
        events.on('sales:pending', id => this.updateBadge(id)),
        events.on('dashboard:todos', value => this.updateBadge(value.userId, value.todos))
      ];
    },
    detached() {
      this.detached = true;
      this.unsub?.forEach(off => off());
    }
  },
  pageLifetimes: { show() { this.refreshTodos(); } },
  methods: {
    syncUser() {
      const user = auth.getCachedUser();
      this.todos = [];
      this.setData({ tabs: isStaff(user) ? TABS.filter(t => can(user, t.perm)) : [], todoCount: 0 });
      if (user) this.updateBadge(user.id);
    },
    updateBadge(id, remote) {
      const user = auth.getCachedUser();
      if (this.detached || !id || id !== user?.id || !can(user, PERM.DASHBOARD_VIEW)) return;
      if (remote) this.todos = remote;
      const todoCount = todoState.total(todoState.withDrafts(this.todos, user));
      if (todoCount !== this.data.todoCount) this.setData({ todoCount });
    },
    async refreshTodos() {
      const user = auth.getCachedUser();
      if (this.data.active === 'dashboard' || !can(user, PERM.DASHBOARD_VIEW)) return;
      this.updateBadge(user.id);
      try {
        const stats = await api.dashboard.overview();
        this.updateBadge(user.id, stats.todos || []);
      } catch (_) { this.updateBadge(user.id, []); }
    },
    async onTap(e) {
      if (this.switching || this.detached) return;
      const { key } = e.currentTarget.dataset;
      const tab = this.data.tabs.find(t => t.key === key);
      if (!tab || key === this.data.active || !can(auth.getCachedUser(), tab.perm)) return;
      const pages = getCurrentPages();
      const page = pages[pages.length - 1];
      if (!page?.__visible || !page.__authOk) return;
      this.switching = true;
      let navigating = false;
      try {
        if (page.beforeStaffSwitch && !await page.beforeStaffSwitch()) return;
        const stack = getCurrentPages();
        if (this.detached || stack[stack.length - 1] !== page || !page.__visible || !page.__authOk ||
            !can(auth.getCachedUser(), tab.perm)) return;
        wx.redirectTo({ url: tab.url, complete: () => { this.switching = false; }, fail: () => {
          if (page.__visible && page.__authOk) {
            page.onStaffSwitchFailed?.();
            page.$toast('切换失败，请重试');
          }
        } });
        navigating = true;
      } finally { if (!navigating) this.switching = false; }
    }
  }
});
