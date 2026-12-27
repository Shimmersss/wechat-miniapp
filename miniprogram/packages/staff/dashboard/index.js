const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const config = require('../../../config/index');
const { can } = require('../../../utils/permission');
const { PERM, ROLE_LABELS } = require('../../../constants/roles');
const tools = require('./tools');
const todoState = require('../../../utils/dashboard-todos');
const events = require('../../../utils/events');

const { ROW_SIZE } = tools;
const { ROUTES } = require('../../../utils/router');
const theme = require('../../../utils/theme');
const { money, storeTime } = require('../../../utils/format');
const { today } = require('../../../utils/store-dates');
const CELL_RPX = 168; // 编辑网格的行高，与 index.wxss 的 .edit-tool 保持一致
const DRAG_START = 6; // 手指移动超过这个距离才算拖动，避免点删除时误触发

/** 给编辑网格的工具算出所在格子，位置变化由 CSS 过渡完成动画 */
const placed = (list, order) => list.map((t) => {
  const index = order.indexOf(t.key);
  return { ...t, col: index % ROW_SIZE, row: Math.floor(index / ROW_SIZE) };
});

createPage({
  requireStaff: true,
  permission: PERM.DASHBOARD_VIEW,
  data: {
    canLookup:false, roleLabel: '', greeting: '', dateText: '', displayName: '',
    focus: null, stats: null, agenda: [], todos: [], urgent: [], todoKinds: 0, badges: {}, loading: false, error: '',
    amountSize: '', updatedAt: '', taskCount: 0, stockFocus: false, canViewSales: false, canViewInventory: false,
    pinned: [], more: [], moreOpen: false, groups: [], toolWord: '', dark: false, expanded: false, shownTodos: [],
    // 编辑模式：editItems 只增减不换位，顺序记在 this.order，这样格子能平滑移动
    editing: false, editItems: [], editMore: [], editRows: 0,
    dragKey: '', dragCol: 0, dragRow: 0, dragX: 0, dragY: 0
  },

  onLoad() {
    const { user } = this.data;
    this.tools = tools.forUser(user);
    this.storageKey = `${config.storageKeys.workbenchTools}:${user.id}`;
    // 核对回执可能晚于返回工作台。只在当前账号的可见页面重读，隐藏后由 onShow 补读。
    this.offPending = ['inbound:pending', 'sales:pending', 'work:pending'].map(name =>
      events.on(name, id => {
        if (this.__visible && this.__authOk && !this.data.sessionState && id === this.data.user.id)
          this.readLocalTodos();
      }));
    this.setData({
      canLookup:this.tools.some(t=>t.key==='lookup'),
      roleLabel: ROLE_LABELS[user.role],
      focus: tools.workFocus(user, perm => can(user,perm)),
      displayName: user.name || user.nickname || ROLE_LABELS[user.role],
      stockFocus: can(user, PERM.INVENTORY_VIEW) && !can(user, [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW]),
      canViewSales: can(user, [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW]),
      canViewInventory: can(user, PERM.INVENTORY_VIEW),
      ...tools.resolveLayout(this.tools, this.readSaved())
    });
  },

  onShow() {
    this.openingLookup = false;
    const dark = theme.get() === 'dark';
    if (dark !== this.data.dark) this.setData({ dark });
    return this.load(this.day !== today());
  },
  onHide() { clearTimeout(this.refreshTimer); },
  schedule() {
    clearTimeout(this.refreshTimer);
    if (!this.__visible || !this.__authOk || this.data.offline) return;
    const untilMidnight = 86400000 - ((Date.now()+28800000)%86400000);
    this.refreshTimer = setTimeout(() => {
      if (!this.__visible || !this.__authOk) return;
      if (this.data.editing || this.data.moreOpen || this.data.loading) this.schedule();
      else this.load(true, true);
    }, Math.min(60000,untilMidnight+500));
  },
  onRefresh() { if (!this.data.loading) return this.load(true); },
  onHeroTap() { return this.data.stockFocus ? this.onAvailable() : this.onReport(); },
  onInventoryStatus(e) {
    if (this.data.canViewInventory) this.$go(ROUTES.INVENTORY, { status: e.currentTarget.dataset.status });
  },
  onLookup(e) {
    if (!this.data.canLookup || this.openingLookup) return;
    this.openingLookup = true;
    this.$go(ROUTES.STAFF_LOOKUP,e.currentTarget.dataset.scan==='1'?{scan:'1'}:undefined,()=>{
      this.openingLookup = false;
      if (this.__authOk && this.__visible) this.$toast('未能打开，请重试');
    });
  },
  onReport() { this.$go(ROUTES.STATS); },
  onVisits() { this.$go(ROUTES.STATS,{section:'visits', range:'day'}); },
  onDailyOrders(e) {
    if (this.data.canViewSales) this.$go(ROUTES.SALES_LIST, {
      mode: e?.currentTarget?.dataset?.mode === 'events' ? 'events' : 'orders',
      from: this.day || today(), to: this.day || today()
    });
    else this.onReport();
  },
  onAvailable() {
    if (this.data.canViewInventory) this.$go(ROUTES.INVENTORY, { status: 'in_stock' });
    else this.onReport();
  },
  onStore() { this.$go(ROUTES.SHOP); },
  onVerify(e) {
    const before = this.data.urgent;
    tools.verify(this,e);
    // 点击前的复核发现记录已变化时，同步校正工具角标和底栏总数。
    if (before !== this.data.urgent) this.readLocalTodos();
  },
  onGuide() {
    this.setData({ moreOpen:false });
    this.$go(ROUTES.STAFF_GUIDE);
  },

  onDisconnect() { clearTimeout(this.refreshTimer); },
  onReconnect() { return this.load(true); },
  onPullDownRefresh() {
    this.load(true).finally(() => wx.stopPullDownRefresh());
  },

  onUnload() {
    this.requestId = null;
    clearTimeout(this.refreshTimer);
    this.offPending.forEach(off => off());
  },
  readLocalTodos() {
    // 手存入库草稿没有事件。即使经营快照命中缓存，返回时也要逐项核对一次。
    const local = todoState.withDrafts([], this.data.user);
    if (JSON.stringify(local) === JSON.stringify(this.localTodos)) return;
    this.localTodos = local;
    this.updateTodos();
  },
  updateTodos(patch = {}) {
    const { stats = this.data.stats } = patch;
    const remote = todoState.fromCounts(stats?.counts);
    const todos = tools.pendingTodos(this.localTodos.concat(remote));
    const regular = todos.filter(t => !t.urgent);
    if (patch.stats !== undefined) {
      const length = money(stats?.sales?.amount, 2).length;
      patch.amountSize = length > 14 ? 'fine' : length > 10 ? 'compact' : '';
      patch.agenda = todoState.agenda(stats?.counts).filter(item=>!this.data.focus?.cells.some(c=>c.key===item.key));
      events.emit('dashboard:todos', { userId: this.data.user.id, todos: remote });
    }
    if (JSON.stringify(regular) !== JSON.stringify(this.data.todos)) {
      patch.todos = regular;
      patch.shownTodos = this.data.expanded ? regular : regular.slice(0,5);
      patch.todoKinds = regular.length;
    }
    this.setData({ ...patch, urgent: todos.filter(t => t.urgent),
      taskCount: todoState.total(todos), badges: tools.toolBadges(todos) });
  },
  onExpand() {
    const expanded = !this.data.expanded;
    this.setData({ expanded, shownTodos:expanded ? this.data.todos : this.data.todos.slice(0,5) });
  },
  async load(refresh = false, background = false) {
    if (!this.__authOk) return;
    clearTimeout(this.refreshTimer);
    const id = this.requestId = (this.requestId || 0) + 1;
    const actor = this.data.user;
    const day = today();
    const changed = this.day !== day;
    this.day = day;
    const current = () => id === this.requestId && this.__authOk && actor.id === this.data.user?.id;
    let indicator;
    if (changed) {
      this.localTodos = todoState.withDrafts([], actor);
      this.snapshot = null;
      this.updateTodos({ stats:null, loading:true, error:'', dateText:tools.dateText(new Date(day + 'T12:00:00')) });
    } else {
      this.readLocalTodos();
      if (!background) {
        if (refresh || !this.data.stats) this.setData({ loading:true, error:'' });
        // 命中缓存时没有等待，不让“正在更新”闪现。
        else indicator = setTimeout(() => {
          if (current() && this.__visible) this.setData({ loading:true });
        }, 100);
      }
    }
    try {
      const stats = await api.dashboard.overview({ refresh: refresh === true });
      // 只认请求层返回的同一份快照，时效、切人、断网和业务失效仍由请求层判断。
      if (current() && this.snapshot !== stats) {
        this.day = stats.day;
        this.snapshot = stats;
        this.updateTodos({ stats, loading:false, error:'',
          dateText:tools.dateText(new Date(stats.day + 'T12:00:00')), updatedAt:storeTime(stats.asOf,'HH:mm') });
      }
    } catch (e) {
      if (current()) {
        this.snapshot = null;
        this.updateTodos({ stats:null, loading:false, error:e.message || '经营数据加载失败' });
      }
    } finally {
      clearTimeout(indicator);
      if (current()) {
        if (this.data.loading) this.setData({ loading: false });
        this.schedule();
      }
    }
  },

  /** 布局按账号存在本机，换手机后回到默认布局 */
  readSaved() {
    try { return wx.getStorageSync(this.storageKey) || null; } catch (e) { return null; }
  },

  onToggleMore() {
    if (this.data.moreOpen) return this.setData({ moreOpen:false });
    this.setData({ moreOpen:true, toolWord:'', groups:tools.groups(this.tools) });
  },
  onToolSearch(e) {
    const toolWord=e.detail.value;
    this.setData({toolWord, groups:tools.groups(this.tools,toolWord)});
  },
  onChooseTool(e) {
    const target=this.tools.find(t=>t.key===e.currentTarget.dataset.key);
    if (!target) return;
    this.setData({moreOpen:false});
    this.$go(target.url);
  },
  keepOpen() {},

  // ---------- 编辑常用工具 ----------

  applyDraft(order, more) {
    this.order = order;
    this.$warnOnLeave(order.join() !== this.savedOrder.join() || this.useDefault ? '工具顺序还没保存，确定离开？' : '');
    const pinned = order.map((key) => this.tools.find((t) => t.key === key));
    this.setData({ editItems: placed(pinned, order), editMore: more, editRows: Math.ceil(order.length / ROW_SIZE) });
  },

  onStartEdit() {
    this.useDefault = false;
    this.savedOrder = this.data.pinned.map(t=>t.key);
    this.applyDraft(this.data.pinned.map((t) => t.key), this.data.more);
    this.setData({ editing: true, moreOpen: false }, () => this.measure());
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },

  /** 量出格子尺寸，用来把手指位移换算成行列 */
  measure() {
    const { windowWidth } = wx.getWindowInfo();
    this.cellHeight = (CELL_RPX * windowWidth) / 750;
    wx.createSelectorQuery().select('.edit-area').boundingClientRect((rect) => {
      this.cellWidth = rect ? rect.width / ROW_SIZE : windowWidth / ROW_SIZE;
    }).exec();
  },

  onCancelEdit() {
    this.drag = null;
    this.$warnOnLeave();
    this.setData({ editing: false, dragKey: '' });
  },

  onSaveEdit() {
    const saved = this.order.slice();
    try {
      // 恢复默认后不存具体顺序，以后默认布局调整时才能跟上
      if (this.useDefault) wx.removeStorageSync(this.storageKey);
      else wx.setStorageSync(this.storageKey, saved);
    } catch (e) {
      return this.$toast('保存失败，请重试');
    }
    this.$warnOnLeave();
    this.setData({ editing: false, dragKey: '', ...tools.resolveLayout(this.tools, saved) });
    return this.$toast('已保存');
  },

  onResetEdit() {
    const { pinned, more } = tools.resolveLayout(this.tools, null);
    this.useDefault = true;
    this.applyDraft(pinned.map((t) => t.key), more);
    this.$toast('已恢复，点完成后生效');
  },

  onRemoveTool(e) {
    const { key } = e.currentTarget.dataset;
    const order = this.order.filter((k) => k !== key);
    const more = this.tools.filter((t) => !order.includes(t.key));
    this.useDefault = false;
    this.applyDraft(order, more);
  },

  onAddTool(e) {
    const { key } = e.currentTarget.dataset;
    if (this.order.includes(key) || !this.data.editMore.some(t=>t.key===key)) return;
    const order = this.order.concat(key);
    this.useDefault = false;
    this.applyDraft(order, this.data.editMore.filter((t) => t.key !== key));
  },

  onDragStart(e) {
    const touch = e.touches[0];
    const { key } = e.currentTarget.dataset;
    const index = this.order.indexOf(key);
    this.drag = { key, startX: touch.clientX, startY: touch.clientY, col: index % ROW_SIZE, row: Math.floor(index / ROW_SIZE), active: false, at: 0 };
  },

  onDragMove(e) {
    const drag = this.drag;
    if (!drag) return;
    const touch = e.touches[0];
    const x = touch.clientX - drag.startX;
    const y = touch.clientY - drag.startY;
    if (!drag.active) {
      if (Math.abs(x) + Math.abs(y) < DRAG_START) return;
      drag.active = true;
      this.setData({ dragKey: drag.key, dragCol: drag.col, dragRow: drag.row });
    }
    const now = Date.now();
    if (now - drag.at < 16) return;
    drag.at = now;
    const col = drag.col + Math.round(x / this.cellWidth);
    const row = drag.row + Math.round(y / this.cellHeight);
    const to = tools.indexAt(col, row, this.order.length);
    const patch = { dragX: x, dragY: y };
    if (to !== this.order.indexOf(drag.key)) {
      this.order = tools.moveKey(this.order, drag.key, to);
      this.useDefault = false;
      patch.editItems = placed(this.data.editItems, this.order);
      wx.vibrateShort({ type: 'light' });
    }
    this.setData(patch);
  },

  onDragEnd() {
    this.drag = null;
    this.$warnOnLeave(this.order.join() !== this.savedOrder.join() || this.useDefault ? '工具顺序还没保存，确定离开？' : '');
    this.setData({ dragKey: '', dragX: 0, dragY: 0 });
  }
});
