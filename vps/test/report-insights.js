const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { openPage, tap } = require("./page-driver");

// 使用销售登记组中跨闰日、含差价退款和二次成交的快照。
module.exports = async function reportInsights(t, { app, call, owner, session, boss, sales, warehouse, customer, today }) {
  const query = (data, token = boss.token, code) => call("GET", "/stats/insights", data, token, code);
  const first = "2024-02-28", second = "2024-02-29", third = "2024-03-01";
  const day = x => ({ from: x, to: x });
  const range = { from: first, to: third };
  const signed = (array, key) => array.reduce((n, r) => n + Math.round(r[key] * 100), 0) / 100;
  await owner.query(`INSERT INTO visit_events(visitor_hash,event_id,type,name,route,source,created_at)
    SELECT repeat(md5(v),2),gen_random_uuid()::text,kind,kind,'packages/shop/product/index',s,d::timestamptz
    FROM (VALUES ('a','pv','natural','2024-02-28 23:59:59+08'), ('a','pv','agent','2024-02-29 00:00:00+08'),
     ('a','pv','agent','2024-02-29 00:01:00+08'),('b','pv','customer','2024-02-29 23:00:00+08'),
     ('c','event','natural','2024-02-29 15:00:00+08'), ('a','pv','natural','2024-03-01 00:00:00+08')) x(v,kind,s,d)`);

  await t.test("报表来源分别去重，只有咨询的访客不算浏览，明细与总量以北京时间为界", async () => {
    const product = 'packages/shop/product/index';
    await owner.query(`INSERT INTO visit_events(visitor_hash,event_id,type,name,route,source,created_at)
      SELECT repeat(md5(v),2),gen_random_uuid()::text,k,CASE k WHEN 'pv' THEN 'pv' ELSE 'consult_click' END,
        $1,s,ts::timestamptz
      FROM (VALUES
        ('a','pv','natural','2022-03-31 15:59:59+00'),
        ('a','pv','natural','2022-03-31 16:00:00+00'),
        ('a','pv','agent','2022-04-01 12:00+08'),('a','pv','agent','2022-04-02 12:00+08'),
        ('b','pv','peer','2022-04-03 12:00+08'),('b','pv','customer','2022-04-09 12:00+08'),
        ('b','event','customer','2022-04-09 12:01+08'),('b','event','peer','2022-04-12 12:02+08'),
        ('c','event','agent','2022-04-08 14:00+08'),
        ('d','pv','unverified','2022-04-15 12:00+08'),('d','pv','other','2022-05-15 12:01+08'),
        ('d','pv','other','2022-05-15 23:59:59+08'),('e','pv','other','2022-05-16 00:00+08')
      ) x(v,k,s,ts)`, [product]);
    const { visits, trend, daily } = await query({ from: "2022-04-01", to: "2022-05-15" });
    assert.deepEqual(visits.bySource, { natural:1, agent:1, peer:1, customer:1, unverified:1, other:1 });
    assert.deepEqual([visits.pv,visits.uv,visits.productViews,visits.shareVisits,visits.consultClicks], [8,3,8,7,2]);
    assert.deepEqual([visits.consults, visits.appointments, visits.consultRequests], [0,0,0]);
    assert.deepEqual(trend.map(d => d.uv), [2,1,1,0,0,0,1]);
    assert.equal(daily.length, 45);
    assert.deepEqual(daily.filter(d => d.uv).map(d => d.pv), [2,1,1,1,1,2]);
    const empty = await query({ from: "2021-07-01", to: "2021-09-30" });
    assert.deepEqual([empty.visits.pv,empty.visits.uv,empty.visits.consultClicks], [0,0,0]);
    assert.ok(empty.trend.concat(empty.daily).every(d => d.uv === 0 && d.pv === 0));
  });

  await t.test("经营报表按小时补零，退款发生日与前日比较，退货和差价分别冲回成本", async () => {
    const r = await query(day(second));
    assert.equal(r.grain, "hour");
    assert.equal(r.trend.length, 24);
    assert.equal(r.trend[0].hour, 0);
    assert.equal(r.trend[0].amount, -20.05);
    assert.equal(r.trend[0].uv, 1);
    assert.equal(r.trend[0].pv, 2);
    assert.equal(r.trend[1].amount, 0);
    assert.equal(r.trend[0].profit, -20.05);
    assert.equal(r.trend[23].profit, -1480.1);
    assert.equal(r.overview.profit, -1500.15);
    assert.equal(r.overview.gross, 0);
    assert.equal(r.overview.returnedQty, 1);
    assert.equal(r.overview.orders, 0);
    assert.deepEqual(r.comparison, { from: first, to: first, through: null, qty: 2, amount: 3210.65, change: -5310.8 });
    assert.equal(r.visits.uv, 2);
    assert.equal(r.visits.pv, 3);
    assert.equal(r.visits.bySource.agent, 1);
    assert.equal(r.visits.bySource.customer, 1);
    assert.equal(r.visits.bySource.natural, 0);
    assert.equal(r.visits.shareVisits, 3);
    assert.deepEqual(r.daily, []);
    const { trend } = await query(day(today));
    assert.ok(!trend[0].upcoming);
    assert.ok(trend.every(x => !x.upcoming || (!x.uv && !x.amount)));
  });

  await t.test("同日、跨日、跨周、跨月及全年快照与原报表逐字段核对，同一访客跨日仍只计一次", async () => {
    for (const [params, grain, dimension] of [[range,"day","model"], [day(first),"hour","store"],
      [{from:"2024-02-01",to:"2024-03-03"},"week","staff"],
      [{from:"2024-01-01",to:"2024-12-31"},"month","model"]]) {
      const r = await query({ ...params, dimension });
      const legacy = await call("GET", "/stats/bundle", { ...params, dimension }, boss.token);
      const { gross, ...overview } = r.overview;
      assert.deepEqual(overview, legacy.overview);
      assert.equal(r.grain, grain);
      assert.deepEqual(r.visits, legacy.visits);
      assert.equal(r.trend[0].from, params.from);
      assert.equal(r.trend.at(-1).to, params.to);
      assert.equal(gross, 3210.65 + (grain === "hour" ? 0 : 2980.61));
      assert.equal(signed(r.trend,"amount"), r.overview.amount);
      assert.equal(signed(r.trend,"profit"), r.overview.profit);
      assert.equal(signed(r.trend,"refundAmount"), r.overview.refundAmount);
      assert.equal(signed(r.breakdown.list, "amount"), r.overview.amount);
      const byKey = (a,b) => a.key.localeCompare(b.key);
      assert.deepEqual(r.breakdown.list.sort(byKey), legacy.breakdown.list.sort(byKey));
      if (grain === "hour") continue;
      const days = r.daily.length ? r.daily : r.trend;
      assert.equal(days.length, legacy.trend.total);
      assert.equal(r.visits.uv, 2);
      assert.equal(r.visits.pv, 5);
      assert.equal(days.reduce((n,d) => n+d.uv,0), 4);
      if (grain === "month") {
        assert.equal(r.trend.length, 12);
        assert.equal(r.trend[1].to, second);
        assert.equal(r.trend[1].uv, 2);
        assert.equal(r.trend[1].pv, 4);
        assert.equal(days.length, 366);
      }
      for (const [i,d] of days.entries()) {
        assert.equal(d.from, legacy.trend.list[i].day);
        assert.equal(d.to, d.from);
        for (const key of ["amount","profit","refundAmount","qty","returnedQty"]) assert.equal(d[key], legacy.trend.list[i][key]);
        for (const key of ["uv","pv"]) assert.equal(d[key], legacy["visit-trend"].list[i][key]);
      }
    }
  });

  await t.test("对照周期截止到相同时刻，毛利与动销率在工作台、原报表和新接口上均按权限裁剪", async () => {
    for (const kind of ["day","week","month"]) {
      const r = await query({ range: kind });
      assert.equal(r.to, today);
      const clock = new Date(Date.parse(r.asOf) + 8*3600000).toISOString().slice(11,16);
      if (r.comparison.through) assert.equal(r.comparison.through, clock);
      assert.ok(r.comparison.to < r.from);
    }
    for (const actor of [sales,warehouse]) {
      for (const path of ["/stats/insights","/stats/bundle","/stats/overview","/staff/dashboard"]) {
        const result = await call("GET", path, range, actor.token);
        assert.doesNotMatch(JSON.stringify(result), /"(?:profit|cost|avgProfit|margin|sellThrough|openingStock)"/, path);
      }
    }
    await query(range, customer.token, 403);
    for (const q of [{ from: first }, { to: third }, { from: third, to: first },
      { ...range, range: "month" }, { dimension: "agent" }, { range: "soon" },
      { from: "0000-02-29", to: first }, { from: "2023-01-01", to: first },
      { from: "2200-01-01", to: "2200-01-01" }, { id: randomUUID() }])
      await query(q, boss.token, 400);
    const { rows: [permissions] } = await owner.query(`SELECT
      has_function_privilege('anon','api_report_insights(jsonb,jsonb)','execute') AS anon,
      has_function_privilege('authenticated','api_report_insights(jsonb,jsonb)','execute') AS member`);
    assert.deepEqual(permissions, { anon: false, member: false });
  });

  const route = "packages/staff/stats/index";
  await t.test("经营页图表按刻度、周月和自然日下钻，查询单个维度不重取全表", async t => {
    const { page, requests, navigation, toasts, load } = await openPage(t, { app, call, token: boss.token, route });
    const select = value => tap({ value });
    assert.equal(requests.filter(r => r.url.endsWith("/stats/insights")).length, 1);
    assert.equal(requests.length, 1);
    assert.equal(page.data.graph.bars.length, 24);
    page.onCalendar();
    page.onDateChange(tap({ field: "from" }, "2023-01-01"));
    page.onDateChange(tap({ field: "to" }, third));
    page.onApplyDates();
    assert.equal(toasts.pop(), "统计范围最多 366 天");
    page.onDateChange(tap({ field: "from" }, first));
    await page.onApplyDates();
    assert.equal(page.data.overview.amount, 4091.11);
    assert.ok(page.data.graph.zero > 0 && page.data.graph.zero < 100);
    assert.equal(page.data.graph.bars[1].negative, true);
    assert.equal(page.data.graph.bars[1].offset, 0);
    assert.equal(page.data.graph.bars[0].offset, page.data.graph.zero);
    for (const b of page.data.graph.bars) {
      assert.ok(b.height >= 0 && b.offset >= 0 && b.height + b.offset <= 100.000001);
    }
    page.onPlotTap(tap({ index: 1 }));
    assert.equal(page.data.point.from, second);
    await page.onTrendDay();
    assert.ok(page.data.salesOpen);
    assert.equal(page.data.salesTotal, 0);
    page.onCashDay();
    assert.equal(navigation.pop(), "/packages/staff/sales/list?from=" + second + "&to=" + second + "&mode=events");
    await page.onChangeSalesDay(tap({},first));
    assert.equal(page.data.salesUnits.length, 2);
    assert.equal(page.data.salesSummary.net, 1110.50);
    page.onSalesList();
    assert.equal(navigation.pop(), "/packages/staff/sales/list?from=" + first + "&to=" + first);
    page.onSoldUnits();
    assert.equal(navigation.pop(), "/packages/staff/sales/units?from=" + first + "&to=" + first);
    const n = requests.length;
    await page.onDimension(select("staff"));
    assert.equal(requests.length, n+1);
    assert.equal(requests.at(-1).url, "/api/v1/stats/breakdown");
    assert.equal(page.data.ranks.length, 2);
    page.onSeller(tap({ id: boss.user.id }));
    assert.ok(navigation.pop().endsWith("mode=events&sellerId=" + boss.user.id));
    page.onToggleSalesDay();
    await page.applyPeriod("custom", { from: "2024-01-01", to: "2024-12-31" });
    const before = requests.length;
    page.onPlotTap(tap({ index: 1 }));
    page.onExpandTrend();
    assert.equal(page.data.graph.bars.length,29);
    assert.equal(page.data.point.from,second);
    page.onMetric(select("profit"));
    assert.equal(page.data.graph.bars[28].value, -1500.15);
    page.onStep(tap({ step: -1 }));
    assert.equal(page.data.point.from,first);
    page.onCollapseTrend();
    assert.equal(page.data.graph.index,1);
    assert.equal(page.data.graph.bars.length,12);
    await page.onSection(select("visits"));
    assert.equal(page.data.graph.bars[1].value,2);
    assert.equal(requests.length,before);
    await page.onSection(select("agent"));
    assert.equal(page.data.agentReport.summary.net,0);
    await page.onSection(select("repair"));
    assert.equal(page.data.repair.created,0);
    await page.onSection(select("stock"));
    assert.equal(typeof page.data.inventoryNow.inStock, "number");
    await page.onAgeChoice(tap({ days: 90 }));
    assert.equal(page.data.ageingDays, 90);
    assert.ok(page.data.ageing.every(row => row.ageDays >= 90));
    const { periods,plot } = load("packages/staff/stats/insights");
    assert.equal(periods("2024-03-01").find(v => v.id === "previous").to,second);
    assert.equal(periods("2024-03-03").find(v => v.id === "week").from,"2024-02-26");
    const empty = plot([{ ...day(first), amount:0 }],"day",{ key:"amount" });
    assert.equal(empty.bars[0].height,0);
    assert.equal(empty.zero,0);
  });

  await t.test("下载记录仅本人可见，导出取消、原编号重试、二次权限校验与私有 CSV 生命周期", async t => {
    const { page, wx, confirm, requests, idle, load } = await openPage(t, { app, call, token: boss.token, route });
    await page.applyPeriod("custom",range);
    await page.onOpenExports();
    const original = page.data.exports.length;
    const cancelled = page.onExport();
    confirm(false);
    await cancelled;
    assert.ok(!requests.some(r => r.url.endsWith("/stats/export")));
    const send = wx.request;
    let requestKey;
    wx.request = opts => {
      if (opts.url.endsWith("/stats/export")) {
        requestKey = opts.data.requestKey;
        return send({ ...opts, success: () => opts.fail({ errMsg: "request:fail timeout" }) });
      }
      return send(opts);
    };
    const dispatch = page.onExport();
    const modal = confirm();
    assert.equal(modal.title,"导出销售退款明细");
    assert.match(modal.content,/2024\.02\.28/);
    assert.doesNotMatch(modal.content,/填写/);
    await dispatch;
    wx.request = send;
    assert.equal(page.data.exportPending.requestKey,requestKey);
    await page.onRetryExport();
    assert.equal(page.data.exportPending,null);
    assert.equal(page.data.exports.length,original + 1);
    const { id } = page.data.exports[0];
    assert.match(page.data.exports[0].expires,/^\d\d:\d\d:\d\d$/);
    const { rows:[r] } = await owner.query(`SELECT count(*) AS n, max(reason) AS title FROM audit_logs
      WHERE object_id=$1 AND action='导出销售退款报表'`,[id]);
    assert.equal(r.title,modal.title);
    assert.equal(Number(r.n),1);
    const list = await call("GET","/stats/exports",{},boss.token);
    assert.equal(list.list.filter(x=>x.id===id).length,1);
    assert.equal(list.list[0].rows,6);
    assert.equal(list.list[0].from,first);
    assert.equal(list.list[0].to,third);
    assert.doesNotMatch(JSON.stringify(list),/"(?:url|payload|csv|requestKey|request_hash|cost|profit|reason)"/);
    const finance = await session({ role:"finance" });
    assert.equal((await call("GET","/stats/exports",{},finance.token)).total,0);
    await call("GET","/stats/exports/"+id,{},finance.token,404);
    await call("GET","/stats/exports",{ actorId: boss.user.id },finance.token,400);
    await call("GET","/stats/exports",{ pageSize:21 },boss.token,400);
    await call("GET","/stats/exports",{},sales.token,403);
    await call("GET","/stats/exports",{},customer.token,403);
    const fs = require("node:fs"),os = require("node:os"),path = require("node:path");
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(),"store-csv-"));
    t.after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
    wx.env = { USER_DATA_PATH:scratch };
    wx.getFileSystemManager = () => ({ unlinkSync: fs.unlinkSync });
    const received = [];
    wx.downloadFile = ({ url,filePath,success,fail }) => {
      const address = new URL(url);
      assert.equal(address.origin,process.env.PUBLIC_ORIGIN);
      app.inject({ method:"GET",url:address.pathname + address.search }).then(res=>{
        fs.writeFileSync(filePath,res.rawPayload);
        success({ statusCode:res.statusCode });
      }).catch(fail);
    };
    wx.shareFileMessage = ({filePath,fail}) => {
      received.push(fs.readFileSync(filePath,"utf8"));
      fail({errMsg:"shareFileMessage:fail cancel"});
    };
    await page.onDownloadExport(tap({ id }));
    await idle();
    assert.equal(received.length,1, page.data.exportError);
    assert.equal(received[0].trim().split("\r\n").length,7);
    assert.match(received[0],/净毛利/);
    assert.match(received[0],/差价退款/);
    assert.match(received[0],/退货退款/);
    assert.doesNotMatch(received[0],/收款私密备注|独立顾客|REG-SOLD/);
    assert.equal(page.data.exportError,"");
    assert.equal(requests.at(-1).url,"/api/v1/auth/me");
    assert.deepEqual(fs.readdirSync(scratch),[]);
    assert.doesNotMatch(JSON.stringify(page.data),/\/media\/|净成本（元）/);
    await assert.rejects(load("utils/report-file").writeReport({ id, url:"https://example.invalid/report.csv" }),/内容无效/);
    page.onHide();
    await page.onDownloadExport(tap({ id }));
    assert.equal(received.length,1);
    assert.deepEqual(fs.readdirSync(scratch),[]);
  });
};
