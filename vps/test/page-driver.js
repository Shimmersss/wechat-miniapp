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
  let page, error, component;
  const widgets = new Map(), specs = new Map();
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
    Component(spec) { component = spec; },
    Page(spec) {
      page = { ...spec, route, options: query, selectComponent: key => widgets.get(key), setData(patch, done) {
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
  // 挂载真实组件定义，复用页面的模块缓存、事件总线与 HTTP。属性由测试在页面更新后显式同步。
  function mount(key, file, properties, handlers = {}) {
    if (!specs.has(file)) {
      component = null;
      load(file);
      assert.ok(component, file);
      specs.set(file, component);
    }
    const spec = specs.get(file);
    const props = Object.fromEntries(Object.entries(spec.properties || {}).map(([name, prop]) =>
      [name, properties[name] ?? prop.value]));
    const widget = {
      ...spec.methods, data: structuredClone({ ...spec.data, ...props }), properties: props, setData: page.setData,
      sync(patch) {
        Object.assign(this.properties, patch);
        this.setData(patch);
        for (const [keys, observer] of Object.entries(spec.observers || {})) {
          const names = keys.split(/,\s*/);
          if (names.some(name => Object.hasOwn(patch, name))) observer.call(this, ...names.map(name => this.data[name]));
        }
      },
      triggerEvent(name, detail) {
        if (handlers[name]) this.event = page[handlers[name]]({ detail: structuredClone(detail) });
      },
      detach() { spec.lifetimes?.detached?.call(this); widgets.delete(key); }
    };
    widgets.set(key, widget);
    widget.sync(props);
    spec.lifetimes?.attached?.call(widget);
    return widget;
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
  t.after(async () => {
    for (const widget of widgets.values()) widget.detach();
    page.onUnload?.();
    await idle();
  });
  const task = page.onLoad(query);
  const show = page.onShow?.();
  page.onReady?.();
  await Promise.all([task, show]);
  await idle();
  return { page, wx, load, idle, mount, storage, modals, confirm, navigation, requests, previews, toasts, copied };
}
module.exports = { openPage, tap };
