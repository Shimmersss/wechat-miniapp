const { createHandler, rpc, fail, hash, newToken, tokenHash } = require("./shared/gateway");
const { userView, requireUser } = require("./shared/identity");
const { exchangeWechatCode } = require("./shared/wechat-login");

async function signIn(ctx, asStaff) {
  const openid = await exchangeWechatCode(ctx.data.code);
  const token = newToken();
  const args = { p_openid: openid, p_token_hash: hash(token), p_hours: Number(process.env.SESSION_HOURS || 12) };
  const row = asStaff
    ? await rpc("api_staff_wechat_login", { ...args, p_request_id: ctx.requestId })
    : await rpc("api_wx_login", args);
  if (row?.error) fail(row.error, row.message);
  return { token, user: userView(row) };
}

async function logout(ctx) {
  const digest = tokenHash(ctx.headers);
  if (digest) await rpc("api_logout", { p_token_hash: digest });
  return true;
}

exports.main = createHandler([
  ["POST", "/auth/wx-login", (ctx) => signIn(ctx, false)],
  ["POST", "/auth/staff-wechat-login", (ctx) => signIn(ctx, true)],
  ["GET", "/auth/me", requireUser],
  ["POST", "/auth/logout", logout],
]);
