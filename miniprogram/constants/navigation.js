/** 路由、亮暗主题图标和各端的默认文字。顾客端顺序与 app.json 同步校验。 */
const ROUTES = require('./routes');
const { PERM } = require('./roles');

const SHOP_TABS = [
  { path: ROUTES.SHOP.slice(1), text: '首页', icon: 'home' },
  { path: ROUTES.CATEGORY.slice(1), text: '分类', icon: 'grid' },
  { path: ROUTES.AGENT_LANDING.slice(1), text: '代理合作', icon: 'agent' },
  { path: ROUTES.MINE.slice(1), text: '我的', icon: 'user' }
];

const STAFF_TABS = [
  { key: 'dashboard', text: '工作台', icon: 'dashboard', url: ROUTES.DASHBOARD, perm: PERM.DASHBOARD_VIEW },
  { key: 'inventory', text: '库存', icon: 'box', url: ROUTES.INVENTORY, perm: PERM.INVENTORY_VIEW },
  { key: 'pos', text: '开单', icon: 'plus', url: ROUTES.POS, perm: PERM.SALES_CREATE },
  { key: 'stats', text: '报表', icon: 'chart', url: ROUTES.STATS, perm: [PERM.STATS_VIEW, PERM.DASHBOARD_VIEW] },
  { key: 'profile', text: '我的', icon: 'user', url: ROUTES.STAFF_PROFILE }
];

module.exports = { SHOP_TABS, STAFF_TABS };
