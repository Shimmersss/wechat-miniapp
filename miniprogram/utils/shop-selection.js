/** 对比只保留本次浏览的 3 个编号、名称与缩略图。价格和参数进入对比页时重新读。 */
const api = require('../api/index');
const channel = require('./channel');
const auth = require('./auth');
const events = require('./events');
const theme = require('./theme');
const { ROUTES } = require('./router');

const LIMIT = 3;
let scope = '';
let tray = [];
const pending = new Set();

function identity() {
  const user = auth.getCachedUser();
  return [user?.id || '', user?.role || '', channel.getHeaderValue()].join('|');
}
function current() {
  const next = identity();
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
function add(items) {
  if (channel.getHeaderValue()) return false;
  const next = current().slice();
  for (const item of items) {
    if (!item?.id || item.unavailable || item.priceType === 'agent') return false;
    if (!next.some(v => v.id === item.id))
      next.push({ id: item.id, name: item.name, cover: item.thumbUrl || item.posterUrl || item.cover || '' });
  }
  if (next.length > LIMIT) return false;
  setTray(next);
  return true;
}

// 对比页核验后只替换当前托盘里的缩略图。已失效的设备保留移除入口，不沿用旧图。
function updateTray(list) {
  const byId = new Map(list.map(row => [row.id, row]));
  const next = current().map(row => {
    const unit = byId.get(row.id);
    if (!unit) return row;
    return { id: row.id, name: unit.name || '', cover: unit.unavailable ? '' : unit.thumbUrl || unit.posterUrl || unit.cover || '' };
  });
  setTray(next);
}

function sync(page) {
  const compareRows = current();
  const comparing = {};
  for (const item of compareRows) comparing[item.id] = true;
  page.setData({ comparing, compareRows, scoped: !!channel.getHeaderValue(), shopDark: theme.get() === 'dark' });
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
  page._shopIdentity = identity();
  page._selectionListeners = [
    events.on('shop:compare', () => sync(page)),
    events.on('auth:changed', () => {
      const next = identity();
      if (page._shopIdentity === next) return;
      page._shopIdentity = next;
      sync(page);
      page.setData({ favoriteCount: 0 });
      page.onShopIdentityChanged?.();
    }),
    events.on('shop:favorite', change => {
      if (identity() !== change.scope || page.data.scoped) return;
      const update = { favoriteCount: change.favoriteCount };
      walk(page, (item, key) => {
        if (item.id === change.unitId) update[key + '.favorite'] = change.active;
      });
      page.setData(update);
      page.onFavoriteChanged?.(change);
    })
  ];
  sync(page);
}
function detach(page) {
  page._selectionListeners?.forEach(off => off());
  page._selectionListeners = null;
}

async function favorite(page, item) {
  if (!item || channel.getHeaderValue() || item.priceType === 'agent' || (item.unavailable && !item.favorite)) return;
  const active = !item.favorite;
  if (pending.has(item.id)) return;
  pending.add(item.id);
  try {
    const before = auth.getCachedUser();
    await auth.ensureWechatSession();
    const user = auth.getCachedUser();
    if (channel.getHeaderValue() || !user || !page._selectionListeners ||
        (before && (before.id !== user.id || before.role !== user.role)) || (!before && user.role === 'peer')) {
      if (page._selectionListeners) page.$toast('身份已更新，请重新核对商品');
      return;
    }
    const requestScope = identity();
    const result = await api.shop.setFavorite(item.id, active);
    if (identity() !== requestScope) return;
    events.emit('shop:favorite', { ...result, scope: requestScope });
    if (page._selectionListeners && !page._shopHidden) page.$toast(result.active ? '已加入收藏' : '已取消收藏');
  } catch (error) {
    if (!page._selectionListeners || page._shopHidden) return;
    page.$toast(error.message || '收藏未同步，请重试');
    if (error.code === 404) page.onSelectionUnavailable?.();
  } finally { pending.delete(item.id); }
}

const methods = {
  onFavorite(e) { return favorite(this, findUnit(this, e)); },
  onCompare(e) {
    const unit = findUnit(this, e);
    if (!unit || channel.getHeaderValue()) return;
    if (current().some(v => v.id === unit.id)) return remove(unit.id);
    if (!add([unit])) this.$toast('最多对比 3 台，可先移除一台');
  },
  onViewCompare() {
    if (current().length && !channel.getHeaderValue()) this.$go(ROUTES.COMPARE);
  },
  onClearCompare() { clear(); },
  onOpenFavorites() { if (!channel.getHeaderValue()) this.$go(ROUTES.FAVORITES); }
};

const defaults = { comparing: {}, compareRows: [], favoriteCount: 0, scoped: false, shopDark: false };
module.exports = { LIMIT, methods, defaults, attach, sync, detach, identity, current, clear, add, remove, updateTray };
