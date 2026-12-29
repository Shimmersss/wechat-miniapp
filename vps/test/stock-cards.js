const assert = require("node:assert/strict");

const { openPage, tap } = require("./page-driver");
module.exports = async function stockCards(t, { app, call, owner, session, boss }) {
  const sales = await session({ role: "sales" });
  const warehouse = await session({ role: "warehouse" });
  const { rows: [current] } = await owner.query("SELECT inbound_operator_id FROM units LIMIT 1");
  const { rows } = await owner.query(`
    INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,serial_no,
        inbound_operator_id,template_snapshot,attributes,share_flags,internal_note,created_at)
    SELECT 'iphone-air','in_stock',CASE WHEN j%3=0 THEN 'new' ELSE 'used' END,
      126,1290+j,829,911,'K-TEST-STOCK-'||j,$1,'{"fields":[]}',
      jsonb_build_object('storage','仓卡验证','battery',0,'grade','99新','other','机内数据'),
      jsonb_build_object('showInShop',j<=11,'sharePeer',j%2=0,'shareAgent',j%3=0),
      '内部来源',now()-make_interval(days=>j)
    FROM generate_series(1,23) j RETURNING id,retail,price_version,serial_no`, [current.inbound_operator_id]);
  const cards = (q = {}, token = sales.token, code) =>
    call("GET", "/units", { view: "cards", keyword: "苹果 仓卡验证", ...q }, token, code);
  const ids = list => list.map(row => row.id);
  await t.test("库存卡片支持组合筛选、中文品牌、分渠道查找和稳定分页，合计不随筛选变化", async () => {
    const base = await cards();
    assert.equal(base.total, 23);
    assert.deepEqual(ids(base.list), ids(rows.slice(0, 20)));
    assert.deepEqual(ids((await cards({ page: 2 })).list), ids(rows.slice(20)));
    assert.equal(base.list[0].battery, 0);
    assert.equal(base.list[0].condition, "used");
    assert.equal(base.list[1].flags.sharePeer, true);
    assert.equal(base.list[2].flags.shareAgent, true);
    assert.equal(base.list[0].wholesale, 829);
    assert.equal(base.summary.costTotal, undefined);
    assert.doesNotMatch(JSON.stringify(base), /K-TEST|机内数据|内部来源|internalNote|attributes|template_snapshot|agentBase|cost/);
    assert.deepEqual(ids((await cards({ sort: "low", page: 2, pageSize: 5 })).list), ids(rows.slice(5, 10)));
    for (const sort of ["oldest", "high"]) {
      assert.deepEqual(ids((await cards({ sort, pageSize: 3 })).list), ids(rows.slice(-3).reverse()));
    }
    const cases = {
      shop: j => j <= 11, agent: j => j % 3 === 0, agent_off: j => j % 3 !== 0,
      private: j => j > 11 && j % 3 !== 0 && j % 2 !== 0, peer: j => j % 2 === 0
    };
    for (const [sharing, keep] of Object.entries(cases)) {
      const result = await cards({ sharing, minPrice: 1293, maxPrice: 1311, condition: "used", ageingOver: 5 });
      const chosen = rows.filter((_, i) => i >= 4 && i < 21 && (i+1)%3 && keep(i+1));
      assert.deepEqual(ids(result.list), ids(chosen));
      assert.equal(result.total, chosen.length);
      assert.deepEqual(result.counts, base.counts);
      assert.deepEqual(result.summary, base.summary);
    }
    const scan = await cards({ keyword: rows[6].serial_no.toLowerCase() });
    assert.deepEqual(ids(scan.list), [rows[6].id]);
    assert.match(scan.list[0].serialMasked, /\*{4}/);
    const full = await cards({ keyword: rows[3].id }, boss.token);
    assert.deepEqual(ids(full.list), [rows[3].id]);
    assert.equal(full.list[0].cost, 126);
    assert.equal(full.list[0].agentBase, undefined);
    assert.ok(full.summary.costTotal > 0);
    assert.doesNotMatch(JSON.stringify(full), /K-TEST|机内数据|内部来源/);
    assert.equal((await cards({}, warehouse.token)).list[0].wholesale, undefined);
    for (const q of [{ sort: "cost" }, { sharing: "all" }, { condition: "damaged" }, { lotId: "-".repeat(36) }])
      await cards(q, sales.token, 400);
    await call("GET", "/units", { sharing: "peer" }, sales.token, 400);
  });

  await t.test("两名员工调整同批设备，过期单机与批量提交均回滚并保留跨页选择以供复核", async test => {
    const { page, confirm, requests } = await openPage(test, { app, call, token: sales.token, route: "packages/staff/inventory/list" });
    page.setData({ keyword: "苹果 仓卡验证" });
    await page.onStartAgent();
    assert.equal(page.data.total, 23);
    assert.equal(page.data.list.length, 20);
    page.onItemTap(tap({ index: 0 }));
    await page.load(false);
    page.onItemTap(tap({ index: 21 }));
    const unitIds = [rows[0].id, rows[21].id];
    assert.deepEqual(ids(page.data.selectedRows), unitIds);
    const changed = unitIds.slice().sort().at(-1);
    const path = "/units/" + changed;
    const unit = await call("GET", path, {}, boss.token);
    const expected = { flags: unit.flags, priceVersion: unit.priceVersion };
    const patch = { shareAgent: true, expected, reason: "开启代理转发" };
    await call("PATCH", path + "/share-flags", { ...patch, expected: { ...expected, priceVersion: expected.priceVersion + 1 } }, boss.token, 409);
    await call("PATCH", path + "/share-flags", patch, boss.token);
    await call("PATCH", path + "/share-flags", { ...patch, shareAgent: false }, boss.token, 409);
    const update = page.onAgentShare(tap({ on: "1" }));
    confirm();
    await update;
    assert.equal(page.data.panel, "review");
    assert.match(page.data.reviewNote, /1 台转发状态已变化/);
    assert.deepEqual(ids(page.data.selectedRows), unitIds);
    assert.equal(requests.filter(item => item.method === "PATCH").length, 1);
    const check = "/units/share-flags/check";
    await call("POST", check, { unitIds }, warehouse.token, 403);
    await call("POST", check, { unitIds: [changed, changed.toUpperCase()] }, boss.token, 400);
    const state = await call("POST", check, { unitIds }, sales.token);
    assert.equal(state.states[changed], true);
    assert.equal(state.states[unitIds.find(id => id !== changed)], false);
    page.onClosePanel();
    const confirmed = page.onAgentShare(tap({ on: "1" }));
    confirm();
    await confirmed;
    assert.equal(page.data.picking, false);
    assert.deepEqual(Object.values((await call("POST", check, { unitIds }, sales.token)).states), [true, true]);
    const logs = await owner.query("SELECT reason FROM audit_logs WHERE action='批量调整代理转发' AND object_id=ANY($1)", [unitIds]);
    assert.deepEqual(logs.rows, [{ reason: "开启代理转发" }]);
  });

  await t.test("临时获得改价权的员工只能修改本人可见的价格，合并请求失败不写入任何一项", async () => {
    const unit = rows[0], path = "/units/" + unit.id;
    const patch = (delta, code) => call("PATCH", path + "/price",
      { priceVersion: unit.price_version, reason: "修改设备价格", retail: 1415.85, ...delta }, sales.token, code);
    const { rows: [old] } = await owner.query("SELECT permissions,visible_fields FROM roles WHERE role_key='sales'");
    try {
      await patch({}, 403);
      await owner.query(`UPDATE roles SET permissions=permissions||'["price:edit"]'::jsonb,
        visible_fields='[]' WHERE role_key='sales'`);
      await patch({ wholesale: 911 }, 403);
      await patch({ agentBase: 1000 }, 403);
      const unchanged = await call("GET", path, {}, boss.token);
      assert.equal(unchanged.priceVersion, unit.price_version);
      assert.equal(unchanged.retail, Number(unit.retail));
      const changed = await patch({});
      assert.equal(changed.retail, 1415.85);
      assert.equal(changed.wholesale, undefined);
      assert.equal(changed.agentBase, undefined);
      await patch({}, 409);
      await owner.query(`UPDATE roles SET permissions=permissions||'["audit:view"]'::jsonb WHERE role_key='sales'`);
      await call("PATCH", path + "/price", { wholesale: 851.25, agentBase: 920, retail: 1510, priceVersion: changed.priceVersion, reason: "核对可见字段" }, boss.token);
      const staffChanges = await call("GET", path + "/ledger", { view: "timeline" }, sales.token);
      assert.equal(staffChanges.includesAudit, true);
      assert.deepEqual(staffChanges.list[0].changes, [{ key: "retail", before: 1415.85, after: 1510 }]);
      assert.doesNotMatch(JSON.stringify(staffChanges), /wholesale|agentBase|核对可见字段|851\.25/);
      const updates = await call("GET", path + "/ledger", { view: "timeline" }, boss.token);
      assert.deepEqual(updates.list[0].changes.map(x => x.key), ["retail", "wholesale", "agentBase"]);
    } finally {
      await owner.query("UPDATE roles SET permissions=$1,visible_fields=$2 WHERE role_key='sales'",
        [JSON.stringify(old.permissions), JSON.stringify(old.visible_fields)]);
    }
  });
};
