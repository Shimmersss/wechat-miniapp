const { currentUser } = require("./identity");
const { rpc, fail, hash } = require("./gateway");
const input = require("./request-input");
const visit = require("./visit-input");
const { view } = require("./request-view");
const { resolveFiles, resolveThumbnails } = require("./stock-files");
async function handle(action, ctx) {
  if (action === "options") return input.options();
  const u = await currentUser(ctx);
  if (action !== "visits" && !u) fail(401, "请先登录");
  if (
    action.startsWith("staff.") &&
    (!u.staffNo || !u.permissions.includes("consult:manage"))
  )
    fail(403, "仅有顾客跟进权限的员工可操作");
  if (action === "visits") {
    const result = await rpc("api_visit_batch", {
      p_actor: u?.id || hash("customer-rate:" + ctx.openid),
      p_data: visit.prepare(ctx.data, ctx.headers),
      p_user: u,
    });
    if (result.limited) fail(429, "请求频繁，请稍后再试");
    return result;
  }
  const submitting = action.endsWith(".create") || action === "reconcile";
  if (submitting && !(await rpc("agent_rate_limit", {
    p_actor: u.id, p_kind: action, p_max: action === "reconcile" ? 30 : 10,
  }))) fail(429, "请求频繁，请稍后再试");
  const { d, p } = input.prepare(action, ctx.data, ctx.params, ctx.headers);
  if (
    action === "order.create" &&
    (!Number.isInteger(Number(process.env.AGENT_LOCK_MINUTES || 30)) ||
      Number(process.env.AGENT_LOCK_MINUTES || 30) < 5 ||
      Number(process.env.AGENT_LOCK_MINUTES || 30) > 1440)
  )
    fail(503, "代理下单锁库时长配置无效");
  if (action === "staff.notes" || action === "staff.note.add") {
    const result = await rpc("api_customer_follow_notes", {
      p_action: action, p_user: u, p_request_id: ctx.requestId, p_id: p.id, p_data: d,
    });
    return action === "staff.notes" ? { ...result, page: d.page, pageSize: d.pageSize } : result;
  }
  if ((action === "list" || action === "staff.list") && d.view === "cards") {
    const data = await rpc("api_customer_inbox", { p_user: u, p_staff: action === "staff.list", p_query: d });
    await resolveThumbnails(data.rows.map(row => row.unit_snapshot).filter(Boolean), u);
    return view(action, data, u, d);
  }
  const r = await rpc(submitting ? "api_customer_submission" : "api_customer_requests", {
    p_action: action,
    ...(!submitting ? { p_id: p.id || null } : {}),
    p_data: d,
    p_user: u,
    p_request_id: ctx.requestId,
    p_config: {
      ...input.config(),
      lockMinutes: Number(process.env.AGENT_LOCK_MINUTES || 30),
    },
  });
  if (action === "reconcile") return r;
  await resolveFiles(r, u);
  const response = view(action, r, u, d);
  if (action === "get" || action === "staff.get") response.serverTime = new Date().toISOString();
  return response;
}
module.exports = { handle };
