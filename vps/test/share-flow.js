const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

module.exports = async function shares(t, { call, owner, session, fixturePhone }) {
  const staff = await session({ role: "sales" }), other = await session({ role: "sales" });
  const buyer = await session(), peer = await session();
  await owner.query("UPDATE users SET role='peer' WHERE id=$1", [peer.user.id]);
  const { rows: [{ inbound_operator_id }] } = await owner.query("SELECT inbound_operator_id FROM units LIMIT 1");
  const { rows } = await owner.query(`
    INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,serial_no,
                       inbound_operator_id,template_snapshot,attributes,share_flags,customer_desc,peer_desc,internal_note)
    SELECT 'iphone-air','in_stock','used',620,2000+j,1200+j,1600,'S-SHARE-'||j,$1,
      '{"fields":[{"key":"storage","visibility":["peer","customer"]},{"key":"color","visibility":["customer"]},
        {"key":"grade","visibility":["internal"]}]}',
      '{"storage":"选机验证","color":"独有颜色","grade":"内部等级"}',
      jsonb_build_object('showInShop',j<=52,'sharePeer',j>1),'顾客说明','同行说明','内部来源'
    FROM generate_series(1,53) j RETURNING id,price_version,serial_no`, [inbound_operator_id]);
  const selection = (query, token = staff.token, code) => call("GET", "/share/candidates", query, token, code);
  const generate = (data, token = staff.token, code) => call("POST", "/share/links", data, token, code);
  const history = (query = {}, token = staff.token, code) => call("GET", "/share/links", query, token, code);
  const resolve = (id, token, code, q = {}) => call("GET", "/shop/shares/" + id, q, token, code);
  const revoke = (id, token, code) => call("PATCH", "/share/links/" + id + "/revoke", { reason: "撤销分享" }, token, code);
  const unitIds = rows.slice(1, 51).map(r => r.id).sort().reverse();
  const few = unitIds.slice(0, 3);
  const channel = "customer";
  let bundle;
  await t.test("员工分享按渠道查找、翻页、多选，海报、文案和合集保留原顺序并裁剪资料", async () => {
    await call("GET", "/share/candidates", {}, undefined, 401);
    await selection({}, buyer.token, 403);
    await selection({}, peer.token, 403);
    await selection({ channel: "agent" }, staff.token, 400);
    await selection({ ids: rows.map(x => x.id).join(",") }, staff.token, 400);
    const last = await selection({ channel, keyword: "苹果 选机验证", page: 3, pageSize: 20 });
    assert.equal(last.total, 52);
    assert.equal(last.list.length, 12);
    assert.equal((await selection({ keyword: "内部等级" })).total, 0);
    assert.equal((await selection({ channel: "peer", keyword: "独有颜色" })).total, 0);
    const code = { keyword: rows[0].serial_no };
    assert.equal((await selection({ ...code, channel: "peer" })).total, 0);
    const card = (await selection(code)).list[0];
    assert.equal(card.id, rows[0].id);
    assert.equal(card.price, 2001);
    assert.equal(card.desc, "顾客说明");
    assert.equal(card.priceVersion, rows[0].price_version);
    assert.match(card.serialMasked, /\*\*/);
    assert.doesNotMatch(JSON.stringify(card), /S-SHARE|内部来源|内部等级|同行说明|cost|agentBase/);
    const ordered = await selection({ ids: unitIds.join(",") });
    assert.deepEqual(ordered.list.map(r => r.id), unitIds);
    const versions = ordered.list.map(r => r.priceVersion);
    await generate({ unitIds, price: 1 }, staff.token, 400);
    await generate({ unitIds: [few[0], few[0].toUpperCase()] }, staff.token, 400);
    await generate({ unitIds, versions: [1] }, staff.token, 400);
    bundle = await generate({ channel, unitIds, versions });
    assert.equal(bundle.path, "/packages/shop/collection/index?s=" + bundle.shareId);
    assert.deepEqual(bundle.units.map(r => r.id), unitIds);
    assert.equal(bundle.posterAvailable, false);
    assert.equal(bundle.owned, true);
    assert.equal((await resolve(bundle.shareId, staff.customerToken)).owned, false);
    const live = await resolve(bundle.shareId);
    const cards = await resolve(bundle.shareId, buyer.token, 200, { thumbnails: true });
    assert.equal(live.owned, false);
    assert.equal(cards.owned, false);
    const focus = await resolve(bundle.shareId, buyer.token, 200, { unitId: unitIds[7] });
    assert.equal(focus.unitCount, 50);
    assert.equal(focus.stamp, live.stamp);
    assert.equal(focus.path, bundle.path);
    assert.deepEqual(focus.units, [live.units[7]]);
    await resolve(bundle.shareId, buyer.token, 404, { unitId: rows[0].id });
    await resolve(bundle.shareId, buyer.token, 400, { unitId: "wrong" });
    assert.equal(bundle.stamp, live.stamp);
    assert.equal(live.stamp, cards.stamp);
    assert.deepEqual(cards.units.map(r => r.id), unitIds);
    assert.deepEqual(live.units.map(r => r.id), unitIds);
    assert.equal(live.units[0].serialMasked, ordered.list[0].serialMasked);
    const base = "/share/links/" + bundle.shareId;
    const poster = await call("GET", base + "/poster");
    assert.deepEqual(poster.units.map(u => u.id), unitIds);
    assert.equal(poster.qrcode, null);
    assert.equal(poster.qrcodeStatus, "unconfigured");
    const image = await call("GET", base + "/poster", { format: "photo" });
    assert.equal(image.qrcodeStatus, "omitted");
    assert.equal(image.qrcode, null);
    assert.equal(image.stamp, live.stamp);
    await call("GET", base + "/poster", { format: "test" }, buyer.token, 400);
    const copy = await call("GET", base + "/copywriting");
    assert.ok(copy.text.startsWith("1. "));
    assert.ok(copy.text.includes("50. "));
    assert.ok(copy.text.indexOf("¥" + live.units[0].price) < copy.text.indexOf("¥" + live.units[1].price));
    for (const value of [bundle, live, cards, poster, copy]) {
      assert.doesNotMatch(JSON.stringify(value), /S-SHARE|内部来源|内部等级|同行说明|agentBase|staffNo|owner_id|markup/);
    }
  });
  await t.test("同行价不进入转发标题，非同行不能解析、取文案或取海报，撤权后整条失效", async () => {
    const item = rows[12];
    const data = { unitId: item.id, channel: "peer" };
    await generate(data, buyer.token, 403);
    const link = await generate(data);
    assert.equal(link.price, 1213);
    assert.equal(link.imageUrl, "");
    assert.doesNotMatch(link.title, /1213|¥|iPhone|选机验证/);
    assert.equal(link.path, "/packages/shop/product/index?s=" + link.shareId);
    await resolve(link.shareId, buyer.token, 403);
    await resolve(link.shareId, undefined, 403);
    for (const action of ["copywriting", "poster"]) {
      await call("GET", "/share/links/" + link.shareId + "/" + action, {}, buyer.token, 403);
    }
    const offer = await resolve(link.shareId, peer.token);
    assert.equal(offer.price, 1213);
    assert.equal(offer.units[0].desc, "同行说明");
    assert.doesNotMatch(JSON.stringify(offer), /顾客说明|独有颜色|内部来源|S-SHARE/);
    const filter = { channel: "peer" };
    assert.equal((await history(filter)).counts.active, 1);
    const { rows: [old] } = await owner.query("SELECT visible_fields FROM roles WHERE role_key='sales'");
    try {
      await owner.query("UPDATE roles SET visible_fields='[]' WHERE role_key='sales'");
      await selection(filter, staff.token, 403);
      await resolve(link.shareId, peer.token, 410);
      const record = (await history(filter)).list[0];
      assert.equal(record.state, "denied");
      assert.deepEqual(record.names, []);
    } finally {
      await owner.query("UPDATE roles SET visible_fields=$1 WHERE role_key='sales'", [JSON.stringify(old.visible_fields)]);
    }
  });
  await t.test("分享记录只统计本人渠道，访客去重，撤销不能跨账号或切回个人身份操作", async () => {
    const sid = bundle.shareId;
    const h = { "X-Channel": sid };
    const report = visitorId => call("POST", "/visits/batch", { visitorId,
      events: [1, 2].map(() => ({ eventId: randomUUID(), type: "pv", route: "packages/shop/collection/index" }))
    }, buyer.token, 200, h);
    const vid = randomUUID();
    await report(vid);
    await report(vid);
    await report(randomUUID());
    const unit = await call("GET", "/shop/units/" + few[0], {}, buyer.token, 200, h);
    await call("POST", "/shop/consults", { requestKey: randomUUID(), content: "咨询这台设备", phone: fixturePhone,
      name: "联络人", unitId: few[0], contactVersion: unit.contactVersion }, buyer.token, 200, h);
    await call("GET", "/share/links", {}, undefined, 401);
    await history({ owner: staff.user.id }, other.token, 400);
    await history({ scope: "unknown" }, staff.token, 400);
    const query = { channel, keyword: sid.slice(-8).toLowerCase() };
    for (const who of [buyer, other, { token: staff.customerToken }]) {
      assert.equal((await history(query, who.token)).total, 0);
      await revoke(sid, who.token, 404);
    }
    const mine = await history(query);
    assert.deepEqual(mine.counts, { all: 1, active: 1, inactive: 0 });
    const record = mine.list[0];
    assert.equal(record.count, 50);
    assert.equal(record.visitors, 2);
    assert.equal(record.views, 6);
    assert.equal(record.requests, 1);
    assert.equal(record.canRevoke, true);
    assert.doesNotMatch(JSON.stringify(mine), /联络人|咨询这台设备|price|phone|visitorHash|amount|imei|serial/);
    await Promise.all([revoke(sid, staff.token), revoke(sid, staff.token)]);
    const log = await owner.query("SELECT count(*) FROM audit_logs WHERE object_id=$1 AND action='撤销商品分享'", [sid]);
    assert.equal(Number(log.rows[0].count), 1);
    assert.equal((await history({ ...query, scope: "active" })).total, 0);
    const after = (await history({ ...query, scope: "inactive" })).list[0];
    assert.equal(after.state, "revoked");
    assert.equal(after.canRevoke, false);
    await resolve(sid, buyer.token, 404);
  });
  await t.test("改价时拒绝旧版本且不落空链接，记录按过期、下架、改价和活跃分页", async () => {
    const versions = (await selection({ ids: few.join(",") })).list.map(x => x.priceVersion);
    const stale = await generate({ unitIds: [few[0]], versions: versions.slice(0, 1) });
    await owner.query("UPDATE units SET price_version=price_version+1,retail=retail+1 WHERE id=$1", [few[0]]);
    const before = (await history()).total;
    await generate({ unitIds: few, versions }, staff.token, 409);
    await resolve(stale.shareId, buyer.token, 410);
    assert.equal((await history()).total, before);
    const unavailable = await generate({ unitId: few[1] });
    await owner.query("UPDATE units SET share_flags=share_flags||'{\"showInShop\":false}' WHERE id=$1", [few[1]]);
    await generate({ unitIds: few }, staff.token, 409);
    const expired = await generate({ unitId: few[2] });
    await owner.query("UPDATE share_links SET created_at=now()-interval '2 hours', expires_at=now()-interval '1 hour' WHERE id=$1", [expired.shareId]);
    const states = (await history({ scope: "inactive", channel })).list;
    for (const [link, state] of [[stale, "changed"], [unavailable, "unavailable"], [expired, "expired"]]) {
      assert.equal(states.find(row => row.id === link.shareId).state, state);
      await resolve(link.shareId, buyer.token, 410);
    }
    const a = await history({ pageSize: 2 });
    assert.equal(a.total, 5);
    assert.equal(a.list.length, 2);
    assert.equal((await history({ page: 3, pageSize: 2 })).list.length, 1);
    const own = await generate({ unitId: few[2] }, buyer.token);
    assert.equal((await history({}, buyer.token)).list[0].id, own.shareId);
    await revoke(own.shareId, buyer.token);
  });
};
