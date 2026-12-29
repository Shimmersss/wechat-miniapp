/**
 * 商品渠道只保存服务端分享编号。所有访问、咨询、订单仍以服务端复核的渠道和价格为准。
 * 小程序码 scene 仅带 s=<shareId>，代理申请页的同名参数只用于邀请。
 */
const { storageKeys } = require('../config/index');
const ROUTES = require('../constants/routes');
const KEY = storageKeys.channel;
const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16}$/.test(value);

let fallback;
let previews = [];

function parseScene(scene) {
  const out = {};
  let decoded;
  try { decoded = decodeURIComponent(scene || ''); } catch (_) { return out; }
  for (const pair of decoded.split('&')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const k = pair.slice(0, index);
    if (k !== 's' && k !== 'inviteCode') continue;
    out[k] = out[k] === undefined ? pair.slice(index + 1) : '';
  }
  return out;
}

// 明确传入但格式错误的分享不能借用上一次渠道，也不能退回零售价。
function entry(query = {}) {
  const coded = query.scene !== undefined;
  const fromScene = coded ? parseScene(query.scene).s : undefined;
  if (coded && (!valid(fromScene) || query.s !== undefined && query.s !== fromScene)) return null;
  const id = coded ? fromScene : query.s;
  return id === undefined ? '' : valid(id) ? id : null;
}

function captureFromLaunch(options) {
  if (!options) return;
  const path = '/' + String(options.path || '').replace(/^\//, '');
  if ([ROUTES.AGENT_APPLY, ROUTES.POSTER, ROUTES.SHARES].includes(path)) return;
  const shareId = entry(options.query);
  if (!shareId || options.query?.preview === '1') return;
  if (!options.path && previews.length && getHeaderValue() === shareId) return;
  previews = [];
  const record = { shareId, capturedAt: Date.now() };
  try { wx.setStorageSync(KEY, record); fallback = undefined; }
  catch (_) { fallback = record; }
}

// 从员工选机、海报和历史进入的预览只影响这个页面栈，返回后恢复进入前的店铺。
function open(page, query = {}) {
  const id = entry(query);
  if (id === null) return null;
  if (id && query.preview === '1') previews.push({ page, shareId: id });
  else if (id) captureFromLaunch({ query });
  return id || getHeaderValue();
}

function close(page) { previews = previews.filter(item => item.page !== page); }
function isPreview() { return !!previews.length; }
function get() {
  if (previews.length) return { shareId: previews[previews.length - 1].shareId };
  if (fallback !== undefined) return fallback;
  try {
    const record = wx.getStorageSync(KEY);
    return valid(record?.shareId) ? record : null;
  } catch (_) { return null; }
}
function getHeaderValue() { return get()?.shareId || ''; }
function clear() {
  previews = [];
  try { wx.removeStorageSync(KEY); fallback = undefined; }
  catch (_) { fallback = null; }
}

module.exports = { entry, captureFromLaunch, open, close, isPreview, get, getHeaderValue, clear, parseScene };
