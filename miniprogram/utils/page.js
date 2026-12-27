/**
 * 页面工厂：所有页面都用 createPage 代替 Page。
 *
 * 额外选项：
 *   requireStaff  {boolean}         仅员工可进入，未登录跳转员工登录页
 *   requireAgent  {boolean}         仅审核通过的代理可进入，否则跳转申请页
 *   permission    {string|string[]} 需要的权限点（constants/roles.js PERM）
 *   trackView     {boolean}         是否上报 PV，默认 true
 *
 * 注入的 data：user, privacy, brand
 * 注入的方法：$go(path, query, onFailure)、$back()、$toast(title)、$warnOnLeave(message)、togglePrivacy()
 */
const config = require('../config/index');
const auth = require('./auth');
const router = require('./router');
const track = require('./track');
const theme = require('./theme');
const events = require('./events');
const network = require('./network');
const leave = require('./leave-guard');
const { isStaff, isAgent, can, accessKey } = require('./permission');
const { PERM } = require('../constants/roles');

function stopCheck(page) {
  clearInterval(page.__sessionTimer);
  clearTimeout(page.__redirectTimer);
}

// 栈底页立即撤下视图，只有栈顶页负责跳转。转场中的页面等 onReady。
function exitWhenActive(page, delay = 0) {
  if (!page.__guardRedirect || !page.__ready || !page.__visible) return;
  clearTimeout(page.__redirectTimer);
  page.__redirectTimer = setTimeout(() => {
    const stack = getCurrentPages();
    if (page.__visible && stack[stack.length - 1] === page) page.__guardRedirect();
  }, delay);
}

function blockAccess(page, requireStaff, reason) {
  if (!page.__authOk) return;
  page.__authOk = false;
  leave.release(page);
  stopCheck(page);
  page.setData({ accessBlocked: true, user: null, privacy: true });
  page.__guardRedirect = () => {
    const user = auth.getCachedUser();
    const { MINE, LOGIN, AGENT_LANDING, DASHBOARD, STAFF_PROFILE } = router.ROUTES;
    if (reason === 'logout' && !user) return router.relaunch(MINE);
    if (!requireStaff) return router.relaunch(AGENT_LANDING);
    if (!isStaff(user)) return router.relaunch(LOGIN);
    router.relaunch(can(user, PERM.DASHBOARD_VIEW) ? DASHBOARD : STAFF_PROFILE);
  };
  exitWhenActive(page);
}

// 断网期间隐藏过的受限页面，要等新身份核实后才可以显示或执行原来的 onShow。
// 栈顶断线时仍可看本次表单。恢复只读，失败保留输入和手动重试入口。
async function resume(page, refresh) {
  if (!page.__authOk || !page.__visible || page.__resuming || network.offline()) return;
  const visit = page.__visit;
  const epoch = network.epoch();
  const active = () => page.__authOk && page.__visible && page.__visit === visit && !network.changed(epoch);
  if (page.__needsVerification) {
    page.__resuming = true;
    page.setData({ sessionState: 'checking' });
    let verified;
    try { verified = await auth.verifySession(true); } catch (_) { /* 在当前页提供重试 */ }
    if (!active()) return;
    page.__resuming = false;
    if (!verified || accessKey(verified) !== page.__access) {
      page.setData({ sessionState: 'failed' });
      return;
    }
    page.__needsVerification = false;
    page.setData({ sessionState: '', privacy: getApp().globalData.privacy });
    events.emit('session:resumed');
  }
  const read = page.__resumeShow || refresh;
  page.__resumeShow = null;
  try { if (read && active()) await read.call(page); }
  catch (_) { if (active()) page.$toast('未能刷新，请联网后再试'); }
}

function createPage(options) {
  const { requireStaff = false, requireAgent = false, permission = null, trackView = true, ...pageOptions } = options;
  const { onLoad, onReady, onShow, onHide, onUnload, onDisconnect, onReconnect } = pageOptions;
  const protectedPage = !!(requireStaff || requireAgent || permission);

  pageOptions.data = { offline: false, sessionState: '', user: null, privacy: false, brand: config.brand, ...(pageOptions.data || {}), accessBlocked: protectedPage };

  pageOptions.onLoad = function (query) {
    const user = auth.getCachedUser();
    // 守卫跳转放到 onReady 之后执行：页面还在转场时跳转（尤其 switchTab 到 tabBar 页）会被挂起，用户看到空白页
    if (requireStaff && !isStaff(user)) {
      const redirect = router.withQuery(`/${this.route}`, query);
      this.__guardRedirect = () => router.redirect(router.ROUTES.LOGIN, { redirect });
      return;
    }
    if (requireAgent && !isAgent(user)) {
      this.__guardRedirect = () => router.redirect(router.ROUTES.AGENT_LANDING);
      return;
    }
    if (permission && !can(user, permission)) {
      wx.showModal({ title: '无权限', content: '当前账号没有该功能的权限，请联系管理员开通。', showCancel: false, complete: () => router.back() });
      return;
    }
    this.__initialized = this.__authOk = true;
    this.__access = accessKey(user);
    this.__offAuth = events.on('auth:changed', (u, reason) => {
      if (!this.__authOk) return;
      if (protectedPage && accessKey(u) !== this.__access) return blockAccess(this, requireStaff, reason);
      this.setData({ user: u });
      if (pageOptions.onUserChanged) pageOptions.onUserChanged.call(this, u, reason);
    });
    this.__offNetwork = network.listen(offline => {
      if (!this.__authOk) return;
      this.setData({ offline });
      if (offline) {
        if (protectedPage) {
          this.__needsVerification = true;
          this.__resuming = false;
          if (!this.__visible || this.data.sessionState) this.setData({ sessionState: 'offline' });
        }
        if (onDisconnect) onDisconnect.call(this);
      } else if (this.__visible) resume(this, onReconnect);
      else if (protectedPage) this.setData({ sessionState: 'checking' });
    });
    this.__needsVerification = protectedPage && network.offline();
    this.setData({ user, offline: network.offline(), privacy: getApp().globalData.privacy, accessBlocked: false });
    if (onLoad) return onLoad.call(this, query);
  };

  pageOptions.onReady = function () {
    this.__ready = true;
    if (this.__guardRedirect) return exitWhenActive(this, 400);
    if (this.__authOk && onReady) onReady.call(this);
  };

  function showContent() {
    if (protectedPage) {
      const check = () => {
        if (!this.__needsVerification) auth.verifySession().catch(() => null);
      };
      clearInterval(this.__sessionTimer);
      this.__sessionTimer = setInterval(check, 90000);
      check();
    }
    const privacy = getApp().globalData.privacy;
    if (privacy !== this.data.privacy) this.setData({ privacy });
    if (trackView) track.pageView(this.route, this.trackExtra ? this.trackExtra() : undefined);
    if (onShow) return onShow.call(this);
  }

  pageOptions.onShow = function () {
    // 新路由和返回栈的原生导航栏分别绘制，换页时也同步状态栏文字和回弹底色。
    theme.syncNativeChrome(theme.get());
    // 顾客端自定义 tabBar：每次显示时按当前路由同步选中项
    const tabBar = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tabBar && tabBar.sync) tabBar.sync(this.route);
    this.__visible = true;
    this.__visit = (this.__visit || 0) + 1;
    if (!this.__authOk) return exitWhenActive(this);
    leave.show(this);
    if (protectedPage) {
      if (this.__access !== accessKey(auth.getCachedUser())) return blockAccess(this, requireStaff);
      if (this.__needsVerification) {
        this.__resumeShow = showContent;
        if (network.offline()) return this.setData({ sessionState: 'offline' });
        return resume(this, onReconnect);
      }
    }
    return showContent.call(this);
  };

  pageOptions.onHide = function () {
    leave.hide(this);
    this.__visible = false;
    this.__resuming = false;
    if (this.__authOk && this.__needsVerification)
      this.setData({ sessionState: network.offline() ? 'offline' : 'checking' });
    stopCheck(this);
    if (this.__initialized && onHide) return onHide.call(this);
  };
  pageOptions.onUnload = function () {
    leave.release(this);
    this.__visible = this.__authOk = false;
    stopCheck(this);
    if (this.__offAuth) this.__offAuth();
    if (this.__offNetwork) this.__offNetwork();
    if (this.__initialized && onUnload) return onUnload.call(this);
  };

  if (protectedPage) {
    pageOptions.onVerifySession = function () {
      if (!this.__visible || !this.__authOk || !this.__needsVerification) return;
      if (network.offline()) return network.retry();
      return resume(this, onReconnect);
    };
    for (const key of ['onPullDownRefresh', 'onReachBottom']) {
      const handler = pageOptions[key];
      if (handler) pageOptions[key] = function (...args) {
        if (this.__authOk && !this.__needsVerification) return handler.apply(this, args);
        if (key === 'onPullDownRefresh') wx.stopPullDownRefresh();
      };
    }
  }

  pageOptions.$warnOnLeave = function (message = '') {
    leave.draft(this, message);
  };
  pageOptions.$go = function (path, query, onFailure) {
    if (this.__authOk && !this.data.sessionState) return router.go(path, query, onFailure);
  };
  pageOptions.$back = function () {
    return router.back();
  };
  pageOptions.$toast = function (title, icon = 'none') {
    wx.showToast({ title, icon });
  };
  /** WXML 中 bindtap="onNavigate" data-url="/packages/..." 直接跳转 */
  pageOptions.onNavigate = function (e) {
    const { url } = e.currentTarget.dataset;
    if (url && this.__authOk && !this.data.sessionState) router.go(url);
  };
  pageOptions.togglePrivacy = function () {
    const next = !this.data.privacy;
    getApp().setPrivacy(next);
    this.setData({ privacy: next });
  };

  return Page(pageOptions);
}

module.exports = { createPage };
