const assert = require('node:assert/strict');
const {openPage, tap} = require('./page-driver');

module.exports = async function gallery(test, {app, call, customer, id, publicVideo}) {
  const d = await openPage(test, {app, call, token:customer.token, route:'packages/shop/product/index', query:{id}});
  const p = d.page, unit = p.data.unit;
  assert.ok(unit, p.data.error);
  assert.equal(unit.images.length, 2);
  assert.equal(unit.imagePreviews.length, 2);
  const image = new URL(unit.images[1]), thumb = new URL(unit.imagePreviews[1]);
  assert.equal(thumb.pathname, image.pathname);
  assert.equal(thumb.searchParams.get('thumb'), '1');
  const preview = await app.inject(thumb.pathname + thumb.search);
  assert.equal(preview.statusCode, 200);
  assert.match(preview.headers['content-type'], /image/);
  p.onThumb(tap({index:1}));
  assert.equal(p.data.current, 1);
  await p.onPreview(tap({src:unit.images[1]}));
  assert.equal(d.previews.length, 1);
  assert.equal(d.previews[0].current, unit.images[1]);
  assert.deepEqual(Array.from(d.previews[0].urls), unit.images);
  p.onMediaError(tap({src:unit.imagePreviews[0], index:0, kind:'imagePreviews'}));
  assert.equal(p.data.broken.thumb0, true);
  assert.equal(p.data.broken.images0, undefined);
  p.onMediaError(tap({src:unit.images[1], index:1, kind:'images'}));
  assert.equal(p.data.broken.images1, true);
  await p.onRetryMedia();
  assert.equal(p.data.current, 1);
  assert.equal(p.data.broken.images1, undefined);
  const current = p.data.unit;
  assert.notEqual(current.images[1], unit.images[1]);
  await p.onMediaError(tap({src:unit.images[1], index:1, kind:'images'}));
  assert.equal(p.data.broken.images1, undefined);

  // 跨过客户端提前复核阈值。实际五分钟签名失效另由独立 HTTP 验证。
  p.photoReadAt -= 241000;
  await p.onPreview(tap({src:current.images[1]}));
  const renewed = p.data.unit;
  assert.notEqual(renewed.images[1], current.images[1]);
  assert.equal(d.previews[1].current, renewed.images[1]);
  if (publicVideo) {
    await p.onPane(tap({pane:'videos'}));
    assert.equal(p.data.pane, 'videos');
    p.onVideoTime({currentTarget:{dataset:{index:0,src:renewed.videos[0]}},detail:{currentTime:4.6,duration:8}});
    p.photoReadAt -= 241000;
    await p.onMediaError(tap({src:renewed.videos[0], index:0, kind:'videos'}));
    assert.equal(p.data.movieTimes[0], 4);
    assert.equal(p.data.pane, 'videos');
    assert.notEqual(p.data.unit.videos[0], renewed.videos[0]);
    assert.equal(p.data.broken.videos0, undefined);
    p.onThumb(tap({index:0}));
    assert.equal(p.data.pane, 'images');
  }
  const contact = await call('GET', '/shop/units/'+id, {view:'contact'}, customer.token);
  assert.equal(contact.price, unit.price);
  assert.equal(contact.contactVersion, unit.contactVersion);
  assert.ok(contact.cover);
  assert.equal(contact.images, undefined);
  assert.equal(contact.imagePreviews, undefined);
  assert.equal(contact.publicFields, undefined);
  assert.equal(contact.imeiMasked, undefined);
  await d.idle();
};
