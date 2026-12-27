/** 仅在顾客看商品时核对版本，离开、换筛选或换渠道时废弃旧请求。 */
const api = require('../api/index');
const channel = require('./channel');
const events = require('./events');
const network = require('./network');
const INTERVAL = 10000;

function stop(page) {
  if (page._watch) {
    clearTimeout(page._watch.timer);
    page._watch.unsubscribe?.();
  }
  page._watch = null;
}
function hide(page) {
  page._shopHidden = true;
  stop(page);
}
function show(page) { page._shopHidden = false; }

function watch(page, stamp, reload, sharedUnit) {
  stop(page);
  if (page._shopHidden || (!stamp && !sharedUnit)) return;
  const shareId = page.data.sourceShareId ?? page.data.shareId ?? channel.getHeaderValue();
  const state = page._watch = { stamp };
  state.unsubscribe = events.on('shop:covers', change => {
    if (page._watch !== state || change.shareId !== shareId) return;
    if (change.unavailable || (stamp && change.stamp && change.stamp !== stamp)) reload();
  });
  const schedule = delay => { state.timer = setTimeout(check, delay); };
  async function check() {
    if (page._watch !== state) return;
    if (network.offline()) return schedule(INTERVAL);
    try {
      const result = await api.shop.availability(shareId);
      if (page._watch !== state) return;
      const changed = (stamp && result.stamp !== stamp) ||
        (sharedUnit && !result.items?.some(item => item.id === sharedUnit.id && item.price === sharedUnit.price));
      if (changed) return reload();
      schedule(INTERVAL);
    } catch (error) {
      if (page._watch !== state) return;
      if ([401, 403, 404, 410].includes(error.code)) return reload();
      // 网络抖动时退避；详情和交易仍须通过后端独立核验。
      schedule(INTERVAL * 2);
    }
  }
  schedule(INTERVAL);
}
module.exports = { hide, show, stop, watch };
