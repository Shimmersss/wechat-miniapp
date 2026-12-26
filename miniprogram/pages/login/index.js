const { createPage } = require('../../utils/page');
const auth = require('../../utils/auth');
const { ROUTES, redirect } = require('../../utils/router');
const { isStaff } = require('../../utils/permission');
const { staffEntry, loginTarget } = require('../../utils/account');

createPage({
  trackView: false,
  data: { submitting: false, error: '', bindingId: '', success: false },

  onLoad(query) { this.destination = loginTarget(query.redirect); },
  onShow() {
    if (this.data.success) this.enter();
  },
  onUnload() { clearTimeout(this.redirectTimer); },

  enter() {
    const user = auth.getCachedUser();
    if (!this.__visible || !this.data.success) return;
    if (!isStaff(user) || user.id !== this.authenticatedId) {
      this.setData({ success: false, error: '登录状态已变化，请重试' });
      return;
    }
    redirect(this.destination || staffEntry(user));
  },
  async submit() {
    if (this.data.submitting || this.data.success) return;
    this.setData({ submitting: true, error: '', bindingId: '' });
    try {
      const user = await auth.staffLogin();
      if (!this.__authOk) return;
      if (!isStaff(user) || !user.staffNo) {
        this.setData({ bindingId: user.id, error: '此微信尚未绑定在职员工。把绑定编号发给门店管理员，绑定后重新登录。' });
        return;
      }
      this.authenticatedId = user.id;
      this.setData({ success: true });
      this.redirectTimer = setTimeout(() => this.enter(), 300);
    } catch (e) {
      if (this.__authOk) this.setData({ error: e.message || '登录失败，请重试' });
    } finally {
      if (this.__authOk) this.setData({ submitting: false });
    }
  },
  copyBindingId() {
    if (this.data.bindingId) wx.setClipboardData({ data: this.data.bindingId });
  },
  goShopping() { this.$go(ROUTES.SHOP); }
});
