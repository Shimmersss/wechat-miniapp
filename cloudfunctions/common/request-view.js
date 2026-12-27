const { publicView } = require("./public-unit");
const { TRANSITIONS, ACTIVE } = require("./customer-requests");
const canPeer = (u) =>
  !!u &&
  (u.role === "peer" ||
    (u.staffNo &&
      u.permissions.includes("share:do") &&
      u.visibleFields.includes("wholesalePrice")));
function unitView(r, u) {
  let unit = r.unit_snapshot
    ? publicView(
        r.unit_snapshot,
        r.unit_snapshot.priceType === "wholesale" || r.source === "peer"
          ? "peer"
          : r.source === "agent"
            ? "agent"
            : "customer",
      )
    : null;
  if (unit?.priceType === "wholesale" && !canPeer(u))
    unit = { id: unit.id, name: unit.name, imeiMasked: unit.imeiMasked };
  return unit;
}
function card(r, u, internal) {
  const unit = unitView(r, u);
  return {
    id: r.id, kind: r.kind, status: r.status, createdAt: r.created_at, excerpt: r.excerpt,
    date: r.appointment_date || null, timeSlot: r.time_slot || null, saleRecorded: !!r.sale_recorded,
    ...(unit ? { unit: {
      name: unit.name, storage: unit.storage, ram: unit.ram, color: unit.color,
      cover: unit.cover, priceType: unit.priceType, price: unit.price,
    } } : {}),
    ...(r.agent_order ? { agentOrder: {
      status: r.agent_order.lock_status, lockExpiresAt: r.agent_order.lock_expires_at, sharePrice: Number(r.agent_order.share_price),
    } } : {}),
    ...(internal ? { name: r.name, phoneTail: r.phone_tail, source: r.source } : {}),
  };
}
function request(r, u, internal, work = false) {
  const pickAtCounter = internal && work && r.pick_at_counter === true && !r.unit_id && !r.share_id;
  const state = TRANSITIONS[r.kind]?.[r.status] || [];
  const agent = r.kind === "order" ? r.agent_order : null;
  const unit = unitView(r, u);
  const finance = u?.permissions?.some((p) =>
    ["agent:review", "agent:settle"].includes(p),
  );
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    version: r.version,
    unitId: r.unit_id,
    unit,
    content: r.content,
    phone: r.phone,
    name: r.name,
    date: r.appointment_date || null,
    timeSlot: r.time_slot || null,
    source: r.source,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    saleRecorded: !!r.sale_order_id,
    ...(agent
      ? {
          agentOrder: {
            status: agent.lock_status,
            sharePrice: Number(agent.share_price),
            priceVersion: agent.price_version,
            lockExpiresAt: agent.lock_expires_at,
            ...(internal
              ? {
                  agentId: agent.agent_id,
                  agentName: agent.agent_name,
                  ...(finance ? { markup: Number(agent.markup) } : {}),
                }
              : {}),
          },
        }
      : {}),
    ...(internal
      ? {
          ownerId: r.owner_id,
          shareId: r.share_id,
          shareOwnerId: r.share_owner_id,
          shareOwnerName: r.share_owner_name || null,
          actions: state,
          ...(pickAtCounter && u.permissions.includes('sales:create') ? { pickAtCounter: true } : {}),
          canStartSale:
            ACTIVE.includes(r.status) &&
            !r.sale_order_id &&
            u.permissions.includes("sales:create") &&
            (pickAtCounter || (!!r.unit_id && (r.kind === "order"
              ? agent?.lock_status === "locked" &&
                Date.parse(agent.lock_expires_at) > Date.now()
              : r.unit_status === "in_stock" && r.unit_ownership === "own"))),
          ...(u.permissions.some((p) =>
            ["sales:create", "stats:view", "sales:refund"].includes(p),
          )
            ? { salesOrderId: r.sale_order_id || undefined }
            : {}),
        }
      : { canCancel: ACTIVE.includes(r.status) }),
    timeline: (r.events || []).map((e) => ({
      id: e.id,
      status: e.to_status,
      time: e.created_at,
      actor: e.actor_kind === "staff" ? "门店" : "本人",
      ...(internal
        ? { operator: e.nickname, note: e.note }
        : e.actor_kind === "customer"
          ? { note: e.note }
          : {}),
    })),
  };
}
function view(action, r, u, d) {
  if (["list", "staff.list"].includes(action) && d.view === "cards")
    return {
      list: r.rows.map(row => card(row, u, action === "staff.list")),
      total: Number(r.total), page: d.page, pageSize: d.pageSize,
      summary: r.summary, counts: r.counts, today: r.today, serverTime: r.serverTime,
    };
  if (["list", "staff.list"].includes(action))
    return {
      list: r.rows.map((x) => request(x, u, action.startsWith("staff."))),
      total: Number(r.total),
      page: d.page,
      pageSize: d.pageSize,
    };
  if (
    [
      "get",
      "staff.get",
      "consult.create",
      "appointment.create",
      "order.create",
    ].includes(action)
  )
    return request(r, u, action.startsWith("staff."), d.view === "work");
  return r;
}
module.exports = { view, request };
