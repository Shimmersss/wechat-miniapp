const started = process.hrtime.bigint();
const { createHandler, rpc, fail } = require("./shared/gateway");
const { requireUser } = require("./shared/identity");
const { prepare } = require("./shared/report-input");
const { view } = require("./shared/report-view");
const { resolveFiles } = require("./shared/stock-files");
const storage = require("./shared/report-storage");
const { integer } = require("./shared/stock-input");
const definitions = [
  ...[
    "bundle",
    "insights",
    "overview",
    "visits",
    "trend",
    "visit-trend",
    "breakdown",
    "ageing",
    "agent-earnings",
  ].map((a) => ["GET", "/stats/" + a, a]),
  ["GET", "/staff/dashboard", "dashboard"],
  ["POST", "/staff/dashboard/lookup", "lookup"],
  ["GET", "/audit-logs/filters", "audit.filters"],
  ["GET", "/audit-logs", "audit.list"],
  ["GET", "/audit-logs/:id", "audit.detail"],
  ["POST", "/stats/export", "export.create"],
  ["GET", "/stats/exports", "export.list"],
  ["GET", "/stats/exports/:id", "export.get"],
];
exports.main = require("./shared/startup-timing")(
  createHandler(
    definitions.map(([method, path, a]) => [
      method,
      path,
      async (ctx) => {
        const u = await requireUser(ctx);
        if (!u.staffNo) fail(403, "仅员工可操作");
        // 查询沿用各原单的权限与可见范围。单独授权的岗位也可从员工中心使用。
        if (a === "lookup") return require("./lookup")(ctx.data, u);
        const has = (...ps) => ps.some((p) => u.permissions.includes(p));
        if (
          a.startsWith("audit.")
            ? !has("audit:view")
            : a.startsWith("export.")
              ? !has("data:export") || !has("stats:view", "dashboard:view")
              : a === "agent-earnings"
                ? !has("agent:review", "agent:settle")
                : a === "dashboard"
                  ? !has("dashboard:view")
                  : !has("stats:view", "dashboard:view")
        )
          fail(403, "无权限执行该操作");
        if (a.startsWith("audit.")) return require("./journal")(a, ctx, u);
        if (a === "dashboard" && ctx.data.view !== undefined) {
          const mode = ctx.data.view;
          if (!["work","todos"].includes(mode) || Object.keys(ctx.data).length !== 1)
            fail(400, "工作台参数无效");
          return rpc("api_staff_workspace", { p_user: u, p_mode: mode });
        }
        if (a === "ageing" && !has("inventory:view"))
          fail(403, "无库存查看权限");
        if (
          a === "export.create" &&
          !(await rpc("agent_rate_limit", {
            p_actor: u.id,
            p_kind: "reports.export",
            p_max: 10,
          }))
        )
          fail(429, "请求频繁，请稍后再试");
        if (a === "export.list") {
          if (Object.keys(ctx.data).some(k => !["page","pageSize"].includes(k))) fail(400, "导出记录参数无效");
          const page = integer(ctx.data.page ?? 1, "页码", 1, 1000000);
          const pageSize = integer(ctx.data.pageSize ?? 10, "每页数量", 1, 20);
          const data = await rpc("api_report_downloads", {
            p_user: u, p_limit: pageSize, p_offset: (page - 1) * pageSize
          });
          return { ...data, page, pageSize };
        }
        if (a === "insights") {
          const arg = ctx.data;
          if (Object.keys(arg).some(key => !["dimension","range","from","to"].includes(key)) ||
            (arg.range !== undefined && (arg.from !== undefined || arg.to !== undefined)) ||
            (arg.from !== undefined || arg.to !== undefined) && (!arg.to || !arg.from))
            fail(400, "统计区间参数无效");
          const { d } = prepare("breakdown", arg, {});
          const row = await rpc("api_report_insights", { p_data: d, p_user: u });
          return view(a, row, u, d);
        }
        const { d, p } = prepare(a === "bundle" ? "breakdown" : a, ctx.data, ctx.params);
        if (a === "bundle") {
          const parts = await rpc("api_report_bundle", {
            p_data: d, p_user: u, p_request_id: ctx.requestId,
          });
          return Object.fromEntries(Object.entries(parts).map(
            ([name, row]) => [name, view(name, row, u, d)],
          ));
        }
        if (a.startsWith("export.")) {
          const r = await rpc("api_report_export", {
            p_action: a.slice(7),
            p_id: p.id || null,
            p_data: d,
            p_user: u,
            p_request_id: ctx.requestId,
          });
          return a === "export.create"
            ? storage.metadata(r)
            : storage.content(r, u);
        }
        const r = await rpc("api_reports", {
          p_action: a,
          p_id: null,
          p_data: d,
          p_user: u,
          p_request_id: ctx.requestId,
        });
        if (a === "ageing") await resolveFiles(r, u);
        return view(a, r, u, d);
      },
    ]),
  ),
  started,
);
