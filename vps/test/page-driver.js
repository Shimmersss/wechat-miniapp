// 在隔离上下文执行真实小程序控制器、鉴权和请求层。仅替换微信宿主，所有业务请求交给同一个 Fastify / PostgreSQL 测试实例。
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const { setImmediate: nextTurn } = require("node:timers/promises");
// --test-vps 指向仅含本地中性编译结果的临时目录。选中它以后不能回退到源码。
const ROOT = process.env.TEST_MINIPROGRAM_ROOT || path.resolve(__dirname, "../../miniprogram");
const tap = (dataset = {}, value) => ({ currentTarget: { dataset }, detail: { value } });

// 每次 openPage 对应一个独立微信客户端。该客户端内的首次鉴权、所有页面和后续导航共享限流窗口。
let clientId = 0;
async function openPage(t, { app, token, route, query = {}, privacy = false, parents = [], children = [], events, storage = new Map(), platform = {} }) {
  const client = clientId++;
  const remoteAddress = "127.4." + Math.floor(client / 250) + "." + (1 + client % 250);
  const inject = options => app.inject({ ...options, remoteAddress });
  const modules = new Map(), pending = new Set();
  if (events) modules.set("utils/events", { exports: events });
  const requests = [], modals = [], navigation = [], toasts = [], previews = [], copied = [];
  const application = { globalData: { privacy }, setPrivacy(value) { this.globalData.privacy = value; } };
  let definition, error, component;
  const stack = [], transitions = [], specs = new Map(), definitions = new Map();
  function routeEvent(type, options = {}) {
    navigation.push(type === "back" ? "back" : options.url);
    transitions.push({ type, options });
  }
  const wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, data) => storage.set(key, structuredClone(data)),
    removeStorageSync: key => storage.delete(key),
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 752 }),
    setNavigationBarTitle() {}, pageScrollTo() {}, stopPullDownRefresh() {}, hideKeyboard() {}, showLoading() {}, hideLoading() {},
    showModal: options => modals.push(options), showToast: ({ title }) => toasts.push(title),
    navigateTo: options => routeEvent("push", options), redirectTo: options => routeEvent("replace", options),
    navigateBack: options => routeEvent("back", options), switchTab: options => routeEvent("tab", options),
    reLaunch: options => routeEvent("launch", options),
    previewMedia: options => previews.push(options), previewImage: options => previews.push(options),
    setClipboardData: ({ data }) => copied.push(data),
    request({ method, url, header, data, success, fail }) {
      const target = new URL(url);
      assert.equal(target.origin, process.env.PUBLIC_ORIGIN);
      assert.ok(target.pathname.startsWith("/api/v1/"));
      const info = { method, url: target.pathname };
      requests.push(info);
      const input = method === "GET" ? { query: new URLSearchParams(data).toString() } : { payload: JSON.parse(JSON.stringify(data)) };
      const action = inject({ method, url: info.url, headers: { ...header }, ...input }).then(res => {
        info.status = res.statusCode;
        success({ statusCode: res.statusCode, data: res.json() });
      }).catch(err => { error = err; fail(err); }).finally(() => pending.delete(action));
      pending.add(action);
    }
  };
  Object.assign(wx, platform);
  const context = vm.createContext({
    wx, getApp: () => application, getCurrentPages: () => [...parents, ...stack.map(entry => entry.page), ...children],
    setTimeout, setInterval, clearTimeout, clearInterval,
    Component(spec) { component = spec; },
    Page(spec) { definition = spec; }
  });
  function setData(patch, done) {
    for (const [key, value] of Object.entries(patch)) {
      const parts = key.replace(/\[(\d+)]/g, ".$1").split(".");
      let target = this.data;
      for (const part of parts.slice(0, -1)) target = target[part] ??= {};
      target[parts.at(-1)] = structuredClone(value);
    }
    if (done) queueMicrotask(() => done.call(this));
  }
  function load(id) {
    const file = path.posix.normalize(id.replace(/\.js$/, ""));
    if (file === "config/vps.local") return { httpBaseUrl: process.env.PUBLIC_ORIGIN };
    if (file.endsWith(".local")) return null;
    assert.match(file, /^(?:@babel\/runtime\/helpers\/)?[\w/-]+$/);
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
  function mount(page, widgets, key, file, properties, handlers = {}) {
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
  // 一个会话复用微信宿主、模块缓存和存储，保留上页实例；同一路由再次入栈有独立 data。
  async function enter(path, options) {
    if (!definitions.has(path)) {
      definition = null;
      load(path);
      assert.ok(definition, path);
      definitions.set(path, definition);
    }
    const spec = definitions.get(path);
    const widgets = new Map();
    const page = { ...spec, data: structuredClone(spec.data), route: path, options,
      selectComponent: key => widgets.get(key), setData };
    const frame = { page, wx, load, idle, storage, modals, confirm, navigation, requests, previews, toasts, copied, follow,
      mount: (...args) => mount(page, widgets, ...args),
      dispose() {
        for (const widget of widgets.values()) widget.detach();
        page.onUnload?.();
      }
    };
    stack.push(frame);
    const task = page.onLoad(options);
    const show = page.onShow?.();
    page.onReady?.();
    await Promise.all([task, show]);
    await idle();
    return frame;
  }
  // 只跟随页面自己发出的导航，路由、查询参数和返回深度均来自原控制器。
  async function follow(expectedRoute) {
    await idle();
    assert.equal(transitions.length, 1, "应有且仅有一次导航");
    const {type, options} = transitions.shift();
    const top = stack.at(-1).page;
    if (type === "back") {
      const distance = options.delta ?? 1;
      assert.ok(Number.isInteger(distance) && distance > 0 && distance < stack.length);
      for (let i=0; i<distance; i++) stack.pop().dispose();
      assert.equal(stack.at(-1).page.route, expectedRoute);
      await stack.at(-1).page.onShow?.();
    } else {
      const target = new URL(options.url, "https://miniprogram.invalid");
      const path = target.pathname.slice(1);
      assert.equal(path, expectedRoute);
      if (type === "push") {
        assert.ok(stack.length < 10);
        top.onHide?.();
      } else if (type === "replace") stack.pop().dispose();
      else if (type === "launch") while (stack.length) stack.pop().dispose();
      else if (type === "tab") {
        while (stack.length > 1) stack.pop().dispose();
        if (stack[0].page.route !== path) stack.pop().dispose();
      }
      if (type === "tab" && stack.length) await stack[0].page.onShow?.();
      else await enter(path, Object.fromEntries(target.searchParams));
    }
    options.success?.({});
    options.complete?.({});
    await idle();
    return stack.at(-1);
  }
  const login = await inject({ method: "GET", url: "/api/v1/auth/me", headers: { Authorization: "Bearer " + token } });
  assert.equal(login.statusCode, 200, "页面测试会话应有效");
  const { code, data: user } = login.json();
  assert.equal(code, 0);
  load("utils/auth").saveSession({ token, user });
  t.after(async () => {
    while (stack.length) stack.pop().dispose();
    await idle();
  });
  return enter(route, query);
}
module.exports = { openPage, tap };
