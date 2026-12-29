const started = process.hrtime.bigint();
const { createHandler, rpc, fail } = require("./shared/gateway");
const { requireUser } = require("./shared/identity");
const { prepare, rules } = require("./shared/staff-input");
const { view } = require("./shared/staff-view");
const { directory } = require("./directory");
const routes = [
  ["GET", "/staff/directory", "directory"],
  ["GET", "/staff/:id/profile", "profile"],
  ["GET", "/staff/:id/contact", "contact"],
  ["GET", "/roles/matrix", "matrix"],
  ["POST", "/staff/changes/preview", "preview"],
  ["POST", "/staff/changes", "apply"],
  ["POST", "/staff/changes/reconcile", "reconcile"],
  ["GET", "/staff", "list"],
  ["POST", "/staff", "create"],
  ["PATCH", "/staff/:id", "update"],
  ["POST", "/staff/:id/bind-wechat", "bind"],
  ["POST", "/staff/:id/unbind", "unbind"],
  ["GET", "/roles", "roles.list"],
  ["PUT", "/roles/:key", "roles.update"],
];
exports.main = require("./shared/startup-timing")(
  createHandler(
    routes.map(([method, path, a]) => [
      method,
      path,
      async (ctx) => {
        const u = await requireUser(ctx);
        if (!u.staffNo || !u.permissions.includes("staff:manage"))
          fail(403, "仅有员工管理权限的员工可操作");
        if (["directory", "matrix", "profile", "contact", "preview", "apply", "reconcile"].includes(a))
          return directory(a, ctx, u);
        if (a === "roles.update" && u.role !== "boss")
          fail(403, "仅老板可调整角色权限");
        const { d, p } = prepare(a, ctx.data, ctx.params);
        if (a === "bind") {
          const bound = await rpc("api_staff_bind_wechat", {
            p_id: p.id,
            p_user_id: d.userId,
            p_version: d.version,
            p_reason: d.reason,
            p_user: u,
            p_request_id: ctx.requestId,
          });
          return view(a, bound, u, d);
        }
        const r = await rpc("api_staff_admin", {
          p_action: a,
          p_id: p.id || null,
          p_key: p.key || null,
          p_data: d,
          p_user: u,
          p_rules: rules,
          p_request_id: ctx.requestId,
        });
        return view(a, r, u, d);
      },
    ]),
  ),
  started,
);
