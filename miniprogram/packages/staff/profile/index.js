const { createPage } = require('../../../utils/page');
const { can } = require('../../../utils/permission');
const { PERM } = require('../../../constants/roles');
const { ROUTES, relaunch } = require('../../../utils/router');
const { profile, signOut } = require('../../../utils/account');
const theme = require('../../../utils/theme');

const sections = [
  { label: '门店业务', items: [
    ['顾客跟进', 'consult', ROUTES.CUSTOMER_REQUESTS, PERM.CONSULT_MANAGE],
    ['销售记录', 'done', ROUTES.SALES_LIST, [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW]],
    ['采购与验收', 'purchase', ROUTES.PURCHASE_LIST, [PERM.PURCHASE_MANAGE, PERM.ACCEPTANCE]],
    ['维修看板', 'repair', ROUTES.REPAIR_BOARD, [PERM.REPAIR_HANDLE, PERM.REPAIR_QUOTE, PERM.REPAIR_CASH]],
    ['出借借入', 'loans', ROUTES.LOANS, PERM.LOAN_MANAGE],
    ['型号模板', 'template', ROUTES.TEMPLATES, PERM.TEMPLATE_MANAGE],
    ['供应商', 'parts', ROUTES.SUPPLIERS, PERM.SUPPLIER_VIEW]
  ] },
  { label: '代理与管理', items: [
    ['代理审核', 'agentReview', ROUTES.AGENT_REVIEW, PERM.AGENT_REVIEW],
    ['代理订单', 'agentOrders', ROUTES.AGENT_ORDERS_ADMIN, [PERM.AGENT_REVIEW, PERM.AGENT_SETTLE, PERM.SALES_CREATE]],
    ['收益转账', 'agentSettle', ROUTES.AGENT_SETTLEMENT, PERM.AGENT_SETTLE],
    ['员工权限', 'staff', ROUTES.STAFF, PERM.STAFF_MANAGE],
    ['操作日志', 'audit', ROUTES.AUDIT, PERM.AUDIT_VIEW]
  ] }
];

createPage({
  requireStaff: true,
  data: { roleLabel: '', displayName: '', sections: [], dark: false },
  onLoad() { this.updateProfile(this.data.user); },
  onShow() { this.onThemeChange(); },
  onUserChanged(user) { this.updateProfile(user); },
  updateProfile(user) {
    const groups = sections.map(section => ({
      label: section.label, items: section.items.filter(item => can(user, item[3]))
        .map(([text, icon, url]) => ({ text, icon, url }))
    })).filter(section => section.items.length);
    this.setData({ ...profile(user), sections: groups });
  },
  onThemeChange() { this.setData({ dark: theme.get() === 'dark' }); },
  onCustomerView() { relaunch(ROUTES.SHOP); },
  onLogout: signOut
});
