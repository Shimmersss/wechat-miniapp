const { rpc, fail } = require("./shared/gateway");
const { resolveThumbnails } = require("./shared/stock-files");
const { view } = require("./shared/agent-view");

function confirmation(headers) {
  const raw = headers["if-match"] || headers["If-Match"] || "";
  const version = /^"([a-f0-9]{64})"$/.exec(raw)?.[1];
  if (!version) fail(409, "请先预览分享价，再确认加价");
  let reason;
  try { reason = decodeURIComponent(headers["x-action-reason"] || headers["X-Action-Reason"] || "").trim(); }
  catch (_) { fail(400, "确认信息无效"); }
  if (!reason || reason.length > 100 || /[\r\n]/.test(reason)) fail(400, "请确认加价后再保存");
  return { reason, version };
}

async function inventory(action, ctx, user, params, data) {
  if (!user) fail(401, "请先登录");
  if (action === "units") {
    const result = await rpc("api_agent_inventory", { p_user: user, p_query: data });
    await resolveThumbnails(result.rows, user);
    return { ...view("units", result, user, data), blocked: Number(result.blocked) };
  }
  const commit = action === "markup";
  const { version, reason } = commit ? confirmation(ctx.headers) : {};
  const row = await rpc("api_agent_markup", {
    p_user: user, p_id: params.id, p_markup: data.markup, p_commit: commit,
    p_version: version || null, p_reason: reason || null, p_request_id: ctx.requestId
  });
  await resolveThumbnails([row], user);
  const card = view("markup", row, user, data);
  return commit ? card : { ...card, revision: row.revision };
}

module.exports = { inventory };
