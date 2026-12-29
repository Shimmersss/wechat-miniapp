/** 对比只保留本次浏览的 3 个编号、名称、公开规格摘要与缩略图。价格和参数进入对比页时重新读。 */
const api = require('../api/index');
const channel = require('./channel');
const auth = require('./auth');
const events = require('./events');
const theme = require('./theme');
const { render } = require('./shop-render');
const { ROUTES } = require('./router');

const LIMIT = 3;
let scope = '';
let tray = [];
const pending = new Map();

// 一次生命周期内同步读取一次身份和渠道，不跨事件缓存。
function context() {
  const user = auth.getCachedUser();
  const shareId = channel.getHeaderValue();
  return { key: [user?.id || '', user?.role || '', shareId].join('|'), shareId };
}
function identity() { return context().key; }
function current(next = identity()) {
  if (scope !== next) {
    // 访客首次用微信收藏时保留本次已选的普通零售商品，换账号、同行或进入分享均清空。
    const preserveGuest = scope === '||' && /^[^|]+\|(customer|agent)\|$/.test(next);
    scope = next;
    if (!preserveGuest) tray = [];
  }
  return tray;
}
function setTray(rows) {
  current();
  tray = rows;
  events.emit('shop:compare', rows);
}
function clear() { setTray([]); }
function remove(id) { setTray(current().filter(u => u.id !== id)); }
function card(unit) {
  if (unit.unavailable) return { id: unit.id, name: '', hint: '', cover: '' };
  const hint = [unit.storage, unit.color, unit.grade].filter(Boolean).join(' ');
  return { id: unit.id, name: unit.name || '', hint, cover: unit.thumbUrl || unit.posterUrl || unit.cover || '' };
}
function valid(unit) { return unit?.id && !unit.unavailable && unit.priceType !== 'agent'; }
function add(items) {
  if (channel.getHeaderValue()) return false;
  const next = current().slice();
  for (const item of items) {
    if (!valid(item)) return false;
    if (!next.some(v => v.id === item.id))
      next.push(card(item));
  }
  if (next.length > LIMIT) return false;
  setTray(next);
  return true;
}

// 继续挑选第四台时直接替换一列。「和本机比」需要同时保留两台新设备时，让用户挑一列留下。
async function choose(page, items) {
  if (page._choosing || page._shopHidden || !items.length || items.length > 2 || channel.getHeaderValue() || !items.every(valid)) return false;
  if (add(items)) return true;
  const before = current();
  const scope = identity();
  const fixed = new Set(items.map(unit => unit.id));
  const added = [...new Map(items.map(item => [item.id, item])).values()].filter(unit => !before.some(row => row.id === unit.id));
  const choices = before.filter(row => !fixed.has(row.id));
  const keepOne = added.length + before.length - LIMIT > 1;
  if (!choices.length || !wx.showActionSheet) {
    page.$toast('最多对比 3 台，可先移除一台');
    return false;
  }
  page._choosing = true;
  try {
    const index = await new Promise(resolve => wx.showActionSheet({
      alertText: keepOne ? '加入这两台后，还想保留哪一台？' : '已选满 3 台，想换掉哪一台？',
      itemList: choices.map(row => (keepOne ? '保留 ' : '替换 ') + (before.indexOf(row) + 1) + ' · ' +
        (row.name ? [row.name, row.hint].filter(Boolean).join(' ') : '暂不可售')),
      success: result => resolve(result.tapIndex), fail: () => resolve(-1)
    }));
    const picked = choices[index];
    if (!picked || !page._selectionListeners || page._shopHidden || identity() !== scope) return false;
    if (current() !== before || !items.every(unit => valid(findUnit(page, { detail: { id: unit.id } })))) {
      page.$toast('可选设备已变化，请重新选择');
      return false;
    }
    setTray(keepOne ? [picked, ...added.map(card)] : before.map(row => row === picked ? card(added[0]) : row));
    return true;
  } finally { page._choosing = false; }
}

// 对比页核验后只替换当前托盘里的缩略图。已失效的设备保留移除入口，不沿用旧图。
function updateTray(list) {
  const byId = new Map(list.map(row => [row.id, row]));
  const next = current().map(row => {
    const unit = byId.get(row.id);
    if (!unit) return row;
    return card(unit);
  });
  setTray(next);
}

function sync(page, state = context()) {
  const compareRows = current(state.key);
  const comparing = {};
  for (const item of compareRows) comparing[item.id] = true;
  render(page, { comparing, compareRows, scoped: !!state.shareId, shopDark: theme.get() === 'dark' });
  return state;
}

function walk(page, fn) {
  for (const key of page._shopKeys || []) {
    const v = page.data[key];
    if (Array.isArray(v)) v.forEach((item, i) => fn(item, key + '[' + i + ']'));
    else if (v) fn(v, key);
  }
}
function findUnit(page, e) {
  const id = e.detail?.id || e.currentTarget?.dataset?.id;
  let match;
  walk(page, item => { if (item.id === id) match = item; });
  return match;
}

function attach(page, keys = ['list']) {
  page._shopKeys = keys;
  const state = context();
  page._shopIdentity = state.key;
  page._selectionListeners = [
    events.on('shop:compare', () => sync(page)),
    events.on('auth:changed', () => {
      const next = context();
      if (page._shopIdentity === next.key) return;
      page._shopIdentity = next.key;
      sync(page, next);
      render(page, { favoriteCount: 0 });
      page.onShopIdentityChanged?.();
    }),
    events.on('shop:favorite', change => {
      if (identity() !== change.scope || page.data.scoped) return;
      page._favoriteRevision = (page._favoriteRevision || 0) + 1;
      const update = { favoriteCount: change.favoriteCount };
      walk(page, (item, key) => {
        if (item.id === change.unitId) update[key + '.favorite'] = change.active;
      });
      render(page, update);
      page.onFavoriteChanged?.(change);
    })
  ];
  return sync(page, state);
}
function detach(page) {
  page._selectionListeners?.forEach(off => off());
  page._selectionListeners = null;
}

async function favorite(page, item) {
  if (!item || channel.getHeaderValue() || item.priceType === 'agent' || (item.unavailable && !item.favorite)) return;
  const active = !item.favorite;
  const operation = { scope: identity() };
  if (pending.get(item.id)?.scope === operation.scope) return;
  pending.set(item.id, operation);
  const currentWrite = () => pending.get(item.id) === operation && operation.scope === identity();
  try {
    const before = auth.getCachedUser();
    await auth.ensureWechatSession();
    if (pending.get(item.id) !== operation) return;
    const user = auth.getCachedUser();
    if (channel.getHeaderValue() || !user || !page._selectionListeners ||
        (before && (before.id !== user.id || before.role !== user.role)) || (!before && user.role === 'peer')) {
      if (page._selectionListeners) page.$toast('身份已更新，请重新核对商品');
      return;
    }
    operation.scope = identity();
    const result = await api.shop.setFavorite(item.id, active);
    if (!currentWrite()) return;
    events.emit('shop:favorite', { ...result, scope: operation.scope });
    if (page._selectionListeners && !page._shopHidden) page.$toast(result.active ? '已加入收藏' : '已取消收藏');
  } catch (error) {
    if (!page._selectionListeners || page._shopHidden || !currentWrite()) return;
    page.$toast(error.message || '收藏未同步，请重试');
    if (error.code === 404) page.onSelectionUnavailable?.();
  } finally { if (pending.get(item.id) === operation) pending.delete(item.id); }
}

const methods = {
  onFavorite(e) { return favorite(this, findUnit(this, e)); },
  onCompare(e) {
    const unit = findUnit(this, e);
    if (!unit || channel.getHeaderValue()) return;
    if (current().some(v => v.id === unit.id)) return remove(unit.id);
    return choose(this, [unit]);
  },
  onViewCompare() {
    if (current().length && !channel.getHeaderValue()) this.$go(ROUTES.COMPARE);
  },
  onClearCompare() { clear(); },
  onOpenFavorites() { if (!channel.getHeaderValue()) this.$go(ROUTES.FAVORITES); }
};

const defaults = { comparing: {}, compareRows: [], favoriteCount: 0, scoped: false, shopDark: false };
module.exports = { LIMIT, methods, defaults, attach, sync, detach, context, identity, current, clear, add, choose, remove, updateTray };
