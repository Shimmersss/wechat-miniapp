const { createPage } = require('../../utils/page');
const auth = require('../../utils/auth');
const { ROUTES, redirect } = require('../../utils/router');

/**
 * 员工登录；后端校验管理员已绑定的微信。
 * 登录成功后回跳 redirect 参数页面，默认进入经营工作台。
 */
createPage({
  trackView: false,
  data: { submitting: false, error: '', redirect: '', bindingId: '' },

  onLoad(query) {
    let target = query.redirect || '';
    try { target = decodeURIComponent(target); } catch (e) { target = ''; }
    this.setData({ redirect: Object.values(ROUTES).includes(target.split('?')[0]) ? target : '' });
  },

  onUnload() {
    this.unloaded = true;
    clearTimeout(this.redirectTimer);
  },

  submit() {
    if (this.data.submitting) return;
    this.setData({ submitting: true, error: '', bindingId: '' });
    return auth.staffLogin()
      .then((user) => {
        if (this.unloaded) return;
        if (!user.staffNo) {
          this.setData({ bindingId: user.id, error: '此微信暂无员工权限，请联系管理员核实在职状态或绑定微信。' });
          return;
        }
        wx.showToast({ title: '登录成功', icon: 'success' });
        this.redirectTimer = setTimeout(() => redirect(this.data.redirect || ROUTES.DASHBOARD), 400);
      }).catch(error => { if (!this.unloaded) this.setData({ error: error.message || '登录失败，请重试' }); })
      .finally(() => { if (!this.unloaded) this.setData({ submitting: false }); });
  },

  copyBindingId() {
    if (this.data.bindingId) wx.setClipboardData({ data: this.data.bindingId });
  }
});
