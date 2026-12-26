const started = process.hrtime.bigint();
const crypto = require("node:crypto");
const { createHandler, rpc, fail, hash } = require("./shared/gateway");
const { currentUser } = require("./shared/identity");
const { prepare } = require("./shared/agent-input");
const { view } = require("./shared/agent-view");
const { shareStamp } = require("./shared/share-stamp");
const { withBrand } = require("./shared/brand");
const { resolveFiles, resolveThumbnails } = require("./shared/stock-files");
const routes = [
  ["POST", "/agent/applications", "apply"],
  ["GET", "/agent/me", "me"],
  ["GET", "/agent/invitations/:id", "invitation.resolve"],
  ["GET", "/agent/invite/poster", "invite.poster"],
  ...["overview", "invite", "units", "orders", "commissions"].map((a) => [
    "GET",
    "/agent/" + a,
    a,
  ]),
  ["POST", "/agent/units/:id/quote", "quote"],
  ["PUT", "/agent/units/:id/markup", "markup"],
  ["GET", "/admin/agent-settings", "admin.settings"],
  ["PUT", "/admin/agent-settings", "admin.settings.update"],
  ["GET", "/admin/agent-applications", "admin.applications.list"],
  ["GET", "/admin/agents", "admin.agents.list"],
  ["POST", "/admin/agent-applications/:id/review", "admin.review"],
  ["PATCH", "/admin/agents/:id", "admin.update"],
  ["GET", "/admin/agent-orders", "admin.orders"],
  ["GET", "/admin/agent-earnings", "admin.earnings"],
  ["POST", "/admin/agent-earnings/preview", "admin.settle.preview"],
  ["POST", "/admin/agent-earnings/settle", "admin.settle"],
  ["POST", "/admin/agent-earnings/check", "admin.settle.check"],
  ["POST", "/share/links", "share.create"],
  ["GET", "/shop/shares/:id", "share.get"],
  ["PATCH", "/share/links/:id/revoke", "share.revoke"],
  ["GET", "/share/links/:id/copywriting", "share.copy"],
  ["GET", "/share/links/:id/poster", "share.poster"],
  ["POST", "/shop/orders", "order.create"],
  ["GET", "/shop/requests", "requests"],
  ["GET", "/shop/requests/:id", "request.get"],
  ["PATCH", "/shop/requests/:id/cancel", "order.cancel"],
  ["GET", "/customer-requests", "admin.requests"],
  ["GET", "/customer-requests/:id", "admin.request.get"],
  ["PATCH", "/customer-requests/:id/status", "admin.request.status"],
];
const poster = require("./poster-code");
exports.main = require("./shared/startup-timing")(
  createHandler(
    routes.map(([method, path, a]) => [
      method,
      path,
      async (ctx) => {
        const customerAction = {
          "order.create": "order.create",
          requests: "list",
          "request.get": "get",
          "order.cancel": "cancel",
          "admin.requests": "staff.list",
          "admin.request.get": "staff.get",
          "admin.request.status": "staff.status",
        }[a];
        if (customerAction)
          return require("./shared/customer-handler").handle(
            customerAction,
            ctx,
          );
        const u = await currentUser(ctx);
        const limit = {
          apply: 10,
          "invite.poster": 15,
          "invitation.resolve": 30,
          "share.create": 30,
          "share.poster": 15,
          "order.create": 10,
        }[a];
        if (
          limit &&
          !(await rpc("agent_rate_limit", {
            p_actor: u?.id || hash("agent-rate:" + ctx.openid),
            p_kind: a,
            p_max: limit,
          }))
        )
          fail(429, "请求频繁，请稍后再试");
        const { d, p } = prepare(a, ctx.data, ctx.params, u, ctx.headers);
        if (a === "admin.applications.list" || a === "admin.agents.list") {
          const data = await rpc("api_agent_directory", { p_user: u, p_action: a, p_query: d });
          return { ...view(a, data, u, d), counts: data.counts };
        }
        if (a === "admin.orders") {
          const data = await rpc("api_admin_agent_orders", { p_user: u, p_query: d });
          return { ...view(a, data, u, d), counts: data.counts, serverTime: data.serverTime, agentName: data.agentName };
        }
        if (a === "admin.earnings") {
          const data = await rpc("api_agent_ledger", { p_user: u, p_query: d });
          return { ...view(a, data, u, d), counts: data.counts, agentName: data.agentName };
        }
        if (a === "admin.settle" || a === "admin.settle.preview" || a === "admin.settle.check")
          return rpc("api_agent_settlement", { p_user: u, p_action: a, p_data: d, p_request_id: ctx.requestId });
        if (a === "invite" || a === "invite.poster" || a === "invitation.resolve") {
          const result = await rpc("api_agent_invitation", {
            p_user: u, p_action: a, p_data: a === "invitation.resolve" ? { id: p.id } : d,
          });
          if (a === "invitation.resolve") return { inviteCode: result.inviteCode };
          if (a === "invite.poster") return poster.withCode(result, "packages/agent/apply/index");
          const response = view(a, result, u, d);
          if (ctx.data.page || ctx.data.pageSize) delete response.members;
          return { ...response, posterAvailable: poster.configured() };
        }
        if (a === "orders" || a === "commissions") {
          const result = await rpc("api_agent_activity", { p_user: u, p_action: a, p_query: d });
          return { ...view(a, result, u, d), counts: result.counts, serverTime: result.serverTime };
        }
        if (a === "units" || a === "quote" || a === "markup")
          return require("./inventory").inventory(a, ctx, u, p, d);
        const lockMinutes = Number(process.env.AGENT_LOCK_MINUTES || 30),
          shareHours = Number(process.env.SHARE_HOURS || 72);
        if (
          ["admin.settings", "admin.settings.update", "order.create"].includes(
            a,
          ) &&
          (!Number.isInteger(lockMinutes) ||
            lockMinutes < 5 ||
            lockMinutes > 1440)
        )
          fail(503, "代理下单锁库时长配置无效");
        if (
          a === "share.create" &&
          (!Number.isFinite(shareHours) || shareHours < 1 || shareHours > 720)
        )
          fail(503, "分享有效期配置无效");
        const manage = ["admin.review", "admin.update", "admin.settings.update"].includes(a);
        const r = await rpc(manage ? "api_agent_manage" : "api_agents", {
          p_action: a,
          p_id: p.id || null,
          p_data: d,
          p_user: u,
          p_request_id: ctx.requestId,
          p_config: {
            lockMinutes,
            shareHours,
            shareId: crypto.randomBytes(12).toString("base64url"),
            inviteCodes: Array.from({ length: 10 }, () =>
              crypto
                .randomBytes(6)
                .toString("base64url")
                .replace(/[-_]/g, "")
                .slice(0, 8)
                .toUpperCase(),
            ),
          },
        });
        const stamp = a === "share.get" ? shareStamp(r) : null;
        if (a === "share.get" && String(d.thumbnails) === "true") await resolveThumbnails(r.units, u);
        else await resolveFiles(r, u);
        const v = view(a, r, u, d);
        if (stamp) v.stamp = stamp;
        if (a === "share.copy")
          return {
            shareId: v.shareId,
            text:
              v.units
                .map(
                  (x) =>
                    x.name +
                    " " +
                    x.storage +
                    (x.ram ? " 运行内存 " + x.ram : "") +
                    " " +
                    x.color +
                    " ¥" +
                    x.price +
                    "\n" +
                    x.desc,
                )
                .join("\n\n") + "\n" + withBrand("实拍一机一检"),
          };
        if (a === "share.poster")
          return poster.withCode(v, v.units.length === 1 ? "packages/shop/product/index" : "packages/shop/collection/index");
        return v;
      },
    ]),
  ),
  started,
);
