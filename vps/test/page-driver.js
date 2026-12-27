// 在隔离上下文执行真实小程序控制器、鉴权和请求层。仅替换微信宿主，所有业务请求交给同一个 Fastify / PostgreSQL 测试实例。
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const { setImmediate: nextTurn } = require("node:timers/promises");
const ROOT = path.resolve(__dirname, "../../miniprogram");
const tap = (dataset = {}, value) => ({ currentTarget: { dataset }, detail: { value } });

async function openPage(t, { app, call, token, route, query = {}, privacy = false, parents = [], children = [], events, storage = new Map(), platform = {} }) {
  const modules = new Map(), pending = new Set();
  if (events) modules.set("utils/events", { exports: events });
  const requests = [], modals = [], navigation = [], toasts = [], previews = [], copied = [];
  const application = { globalData: { privacy }, setPrivacy(value) { this.globalData.privacy = value; } };
  let page, error;
  const wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, data) => storage.set(key, structuredClone(data)),
    removeStorageSync: key => storage.delete(key),
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 752 }),
    setNavigationBarTitle() {}, pageScrollTo() {}, stopPullDownRefresh() {}, hideKeyboard() {}, showLoading() {}, hideLoading() {},
    showModal: options => modals.push(options), showToast: ({ title }) => toasts.push(title),
    navigateTo: ({ url }) => navigation.push(url), redirectTo: ({ url }) => navigation.push(url),
    navigateBack: () => navigation.push("back"), switchTab: ({ url }) => navigation.push(url), reLaunch: ({ url }) => navigation.push(url),
    previewMedia: options => previews.push(options), previewImage: options => previews.push(options),
    setClipboardData: ({ data }) => copied.push(data),
    request({ method, url, header, data, success, fail }) {
      const target = new URL(url);
      assert.equal(target.origin, process.env.PUBLIC_ORIGIN);
      assert.ok(target.pathname.startsWith("/api/v1/"));
      const info = { method, url: target.pathname };
      requests.push(info);
      const input = method === "GET" ? { query: new URLSearchParams(data).toString() } : { payload: JSON.parse(JSON.stringify(data)) };
      const action = app.inject({ method, url: info.url, headers: { ...header }, ...input }).then(res => {
        info.status = res.statusCode;
        success({ statusCode: res.statusCode, data: res.json() });
      }).catch(err => { error = err; fail(err); }).finally(() => pending.delete(action));
      pending.add(action);
    }
  };
  Object.assign(wx, platform);
  const context = vm.createContext({
    wx, getApp: () => application, getCurrentPages: () => [...parents, page, ...children],
    setTimeout, setInterval, clearTimeout, clearInterval,
    Page(spec) {
      page = { ...spec, route, options: query, setData(patch, done) {
        for (const [key, value] of Object.entries(patch)) {
          const parts = key.replace(/\[(\d+)]/g, ".$1").split(".");
          let target = this.data;
          for (const part of parts.slice(0, -1)) target = target[part] ??= {};
          target[parts.at(-1)] = structuredClone(value);
        }
        if (done) queueMicrotask(() => done.call(this));
      } };
    }
  });
  function load(id) {
    const file = path.posix.normalize(id.replace(/\.js$/, ""));
    if (file === "config/vps.local") return { httpBaseUrl: process.env.PUBLIC_ORIGIN };
    if (file.endsWith(".local")) return null;
    assert.match(file, /^[\w/-]+$/);
    if (modules.has(file)) return modules.get(file).exports;
    const mod = { exports: {} };
    modules.set(file, mod);
    const req = ref => {
      assert.ok(ref.startsWith(".") || ref.startsWith("/"));
      return load(ref.startsWith("/") ? ref.slice(1) : path.posix.join(path.posix.dirname(file), ref));
    };
    const source = fs.readFileSync(path.join(ROOT, file + ".js"), "utf8");
    new vm.Script("(function(require,module,exports){\n" + source + "\n})", { filename: file })
      .runInContext(context)(req, mod, mod.exports);
    return mod.exports;
  }
  async function idle() {
    do {
      await Promise.all(pending);
      await nextTurn();
      if (error) throw error;
    } while (pending.size);
  }
  function confirm(yes = true) {
    const modal = modals.shift();
    assert.ok(modal, "缺少原生确认请求");
    const result = { confirm: yes, cancel: !yes };
    modal.success?.(result);
    modal.complete?.(result);
    return modal;
  }
  load("utils/auth").saveSession({ token, user: await call("GET", "/auth/me", {}, token) });
  load(route);
  assert.ok(page, route);
  t.after(async () => { page.onUnload?.(); await idle(); });
  const task = page.onLoad(query);
  const show = page.onShow?.();
  page.onReady?.();
  await Promise.all([task, show]);
  await idle();
  return { page, wx, load, idle, storage, modals, confirm, navigation, requests, previews, toasts, copied };
}
module.exports = { openPage, tap };
