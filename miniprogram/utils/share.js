const { brand } = require('../config/index');
const { ROUTES } = require('./router');

const channelNames = { customer: '顾客零售', peer: '同行批发', agent: '代理分享' };

function revokeQuestion(id, channel, count) {
  return { title: '撤销分享', confirmText: '撤销', needReason: true,
    content: channelNames[channel] + ' · ' + count + ' 台 · 尾号 ' + id.slice(-6) +
      '\n原卡片与海报中的小程序码将无法打开。已保存的图片与文字不会被收回。' };
}

function card(link) {
  // 同行或无实拍时明确指定不带业务信息的本地封面，避免微信默认使用带价格的当前页截图。
  const fallback = '/assets/images/share-cover.png';
  if (!link || !/^[A-Za-z0-9_-]{16}$/.test(link.shareId || '')) return { title: brand.name, path: ROUTES.SHOP, imageUrl: fallback };
  const target = (link.unitCount || link.units.length) === 1 ? ROUTES.PRODUCT : ROUTES.COLLECTION;
  return { title: link.channel === 'peer' ? brand.name + ' · 同行选机' : link.title, path: target + '?s=' + link.shareId,
    imageUrl: link.channel === 'peer' ? fallback : link.imageUrl || fallback };
}

function message(link) {
  if (!link) return card(null);
  const api = require('../api/index');
  // 微信等待异步结果超时时仍使用原渠道，详情入口会再次判权。
  return { ...card(link), promise: api.share.resolve(link.shareId, true).then(card).catch(() => card(link)) };
}

module.exports = { channelNames, revokeQuestion, card, message };
