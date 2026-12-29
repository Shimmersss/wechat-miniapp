const { publicView } = require("./public-unit");
const { withBrand } = require("./brand");
const finance = (u) =>
  u?.permissions?.some((p) => ["agent:review", "agent:settle"].includes(p));
const maskName = (n) =>
  n ? Array.from(n)[0] + "*".repeat(Math.min(3, Math.max(1, Array.from(n).length - 1))) : "";
const maskPhone = (n) => (/^1\d{10}$/.test(n) ? n.slice(0, 3) + "****" + n.slice(-4) : "");
const me = (r) =>
  !r
    ? { status: "none" }
    : {
        status: r.status,
        name: r.name,
        phone: r.phone,
        region: r.region,
        appliedAt: r.applied_at,
        ...(r.status === "active"
          ? { markupMax: Number(r.markup_max), inviteCode: r.invite_code }
          : {}),
        ...(r.status === "rejected" ? { reviewRemark: r.review_remark } : {}),
        ...(r.inviter_name ? { inviterName: r.inviter_name } : {}),
        ...(r.status === "rejected" && r.inviter_code ? { inviterCode: r.inviter_code } : {}),
      };
const admin = (r) => ({
  id: r.user_id,
  status: r.status,
  name: r.name,
  phone: r.phone,
  region: r.region,
  inviterId: r.inviter_id,
  inviterName: r.inviter_name || null,
  inviteCode: r.invite_code,
  markupMax: r.markup_max === null ? null : Number(r.markup_max),
  reviewRemark: r.review_remark,
  reviewedAt: r.reviewed_at,
  appliedAt: r.applied_at,
  version: r.version,
});
function unit(r) {
  const v = publicView(r, "agent");
  return {
    id: r.id,
    name: v.name,
    storage: v.storage,
    ram: v.ram,
    color: v.color,
    grade: v.grade,
    battery: v.battery,
    cover: v.cover,
    retail: Number(r.retail),
    markup: Number(r.markup),
    markupMin: 0,
    markupMax: Number(r.markupMax),
    blocked: Number(r.markup) > Number(r.markupMax),
    sharePrice: Number(r.markup) > Number(r.markupMax) ? null : Number(r.price),
    aboveRetail: Number(r.markup) <= Number(r.markupMax) && Number(r.price) > Number(r.retail),
    priceVersion: r.price_version,
  };
}
function releaseReason(r) {
  if (r.lock_status !== "released") return "";
  if (r.release_reason === "下单锁定到期自动释放") return "超过保留时间";
  if (r.release_reason === "顾客取消代理订单") return "顾客已取消";
  if (r.request_status === "closed") return "门店已关闭订单";
  return "设备已释放";
}
function order(r, internal, u) {
  const contacts = !!(internal && u?.staffNo && u.permissions.includes("consult:manage"));
  const amounts = !internal || finance(u);
  const snapshot = r.unit_snapshot ? publicView(r.unit_snapshot, "agent") : {};
  const v = {
    id: r.request_id,
    unitId: r.unit_id,
    name: r.unit_snapshot?.name || "",
    storage: snapshot.storage || "",
    ram: snapshot.ram,
    status: r.lock_status,
    requestStatus: r.request_status,
    sharePrice: Number(r.share_price),
    ...(amounts ? { markup: Number(r.markup) } : {}),
    lockExpiresAt: r.lock_expires_at,
    releaseReason: releaseReason(r),
    ...(amounts && r.lock_status === "sold"
      ? { earningStatus: r.earning_status || null, reversalStatus: r.reversal_status || null }
      : {}),
    createdAt: r.created_at,
    ...(!internal
      ? { customerName: maskName(r.customer_name), customerPhone: maskPhone(r.customer_phone) }
      : contacts ? { customerName: r.customer_name, customerPhone: r.customer_phone } : {}),
  };
  return {
    ...v,
    ...(internal
      ? {
          agentId: r.agent_id,
          agentName: r.agent_name || null,
          saleOrderId: r.sale_order_id,
          ...(amounts && ["boss", "manager", "purchaser"].includes(u.role) && r.agent_base != null
            ? { agentBase: Number(r.agent_base) } : {}),
        }
      : {}),
  };
}
const earning = (r, internal) => ({
  id: r.id,
  kind: r.kind,
  amount: Number(r.amount) * (r.kind === "reversal" ? -1 : 1),
  status: r.status,
  orderId: r.request_id,
  ...(internal
    ? {
        saleOrderId: r.sale_order_id,
        agentId: r.agent_id,
        agentName: r.agent_name,
        settleReason: r.settle_reason,
        settledName: r.settled_name || null,
        settlementNo: r.settlement_ref?.slice(-10).toUpperCase() || null,
      }
    : {}),
  name: r.unit_snapshot?.name || "",
  createdAt: r.created_at,
  settledAt: r.settled_at,
});
const { request } = require("./request-view");
function share(r) {
  const units = r.units.map((x) => publicView(x, r.link.channel)),
    one = units.length === 1,
    first = units[0];
  return {
    shareId: r.link.id,
    channel: r.link.channel,
    path:
      (one
        ? "/packages/shop/product/index"
        : "/packages/shop/collection/index") +
      "?s=" +
      r.link.id,
    // 微信卡片会出现在尚未授权的会话中，也可能在改价或撤销后继续展示。
    title: r.link.channel === "peer" ? withBrand("同行选机 · 授权后查看")
      : one ? [first.name, first.storage, first.color].filter(Boolean).join(" ") : withBrand(units.length + " 台精选设备"),
    ...(one ? { price: first.price } : {}),
    imageUrl: r.link.channel === "peer" ? "" : first.cover,
    expireAt: r.link.expires_at,
    units,
  };
}
function view(a, r, u, d) {
  if (["me", "apply"].includes(a)) return me(r);
  if (["admin.review", "admin.update"].includes(a)) return admin(r);
  if (a === "markup") return unit(r);
  if (a === "invite") {
    const list = r.members.map((m) => ({ name: maskName(m.name), status: m.status, appliedAt: m.applied_at }));
    return {
      inviteCode: r.inviteCode, shareId: r.shareId, active: Number(r.active), total: Number(r.total),
      list, page: d.page, pageSize: d.pageSize,
      // 兼容未传分页参数的旧版邀请页。
      members: list,
    };
  }
  if (a.startsWith("share.") && a !== "share.revoke") return share(r);
  if (a === "order.create" || a === "request.get" || a === "admin.request.get")
    return request(r, u, a.startsWith("admin."));
  if (
    [
      "units",
      "orders",
      "commissions",
      "admin.orders",
      "admin.earnings",
      "admin.applications.list",
      "admin.agents.list",
      "requests",
      "admin.requests",
    ].includes(a)
  )
    return {
      list: r.rows.map((x) =>
        a === "units"
          ? unit(x)
          : a.includes("earnings") || a === "commissions"
            ? earning(x, a.startsWith("admin."))
            : a.includes("applications") || a === "admin.agents.list"
              ? u?.permissions?.includes("agent:review")
                ? admin(x)
                : { id: x.user_id, name: x.name, status: x.status, phoneTail: x.phone_tail }
              : a.includes("requests")
                ? request(x, u, a.startsWith("admin."))
                : order(x, a.startsWith("admin."), u),
      ),
      total: Number(r.total),
      page: d.page,
      pageSize: d.pageSize,
      ...(r.summary ? { summary: r.summary } : {}),
    };
  return r;
}
module.exports = { view, request, share };
