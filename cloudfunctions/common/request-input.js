const { fail, hash } = require("./gateway");
const { text, integer, date } = require("./stock-input");
const { isPhone } = require("./validate");
const { DEFAULT_SLOTS } = require("./customer-requests");
const id = (v) => {
  const s = text(v, "设备编号", 36);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
  )
    fail(400, "记录标识无效");
  return s;
};
function config() {
  try {
    const days = Number(process.env.APPOINTMENT_DAYS || 30),
      slots = process.env.APPOINTMENT_SLOTS
        ? JSON.parse(process.env.APPOINTMENT_SLOTS)
        : process.env.APPOINTMENT_SLOTS_B64
          ? JSON.parse(
              Buffer.from(process.env.APPOINTMENT_SLOTS_B64, "base64").toString(
                "utf8",
              ),
            )
          : DEFAULT_SLOTS;
    if (
      !Number.isInteger(days) ||
      days < 1 ||
      days > 90 ||
      !Array.isArray(slots) ||
      !slots.length ||
      slots.length > 12 ||
      new Set(slots).size !== slots.length ||
      slots.some(
        (s) =>
          typeof s !== "string" || !s.trim() || s.length > 60 || s !== s.trim(),
      )
    )
      return { valid: false };
    return { valid: true, days, slots };
  } catch {
    return { valid: false };
  }
}
function options(c = config(), now = new Date()) {
  if (!c.valid) fail(503, "预约时段配置无效");
  const minDate = new Date(now.getTime() + 28800000).toISOString().slice(0, 10);
  const lock = Number(process.env.AGENT_LOCK_MINUTES || 30);
  return {
    lockMinutes: Number.isInteger(lock) && lock >= 5 && lock <= 1440 ? lock : null,
    timeSlots: c.slots,
    minDate,
    maxDate: new Date(Date.parse(minDate + "T00:00:00Z") + c.days * 86400000)
      .toISOString()
      .slice(0, 10),
    notice: "提交后由门店确认时间，预约不锁库存或价格。",
  };
}
function prepare(action, input, params = {}, headers = {}) {
  const d = { ...input },
    p = { ...params };
  if (p.id) p.id = id(p.id);
  if (action === "staff.get" && d.view !== undefined && d.view !== "work") fail(400, "跟进视图无效");
  if (action === "staff.notes") {
    if (Object.keys(d).some(k => !["page", "pageSize"].includes(k))) fail(400, "分页参数无效");
    d.page = integer(d.page || 1, "页码", 1, 1000000);
    d.pageSize = integer(d.pageSize || 10, "每页条数", 1, 50);
    d.offset = (d.page - 1) * d.pageSize;
  }
  if (action === "staff.note.add") {
    if (Object.keys(d).some(k => !["requestKey", "content", "version"].includes(k))) fail(400, "备注参数无效");
    d.content = text(d.content, "跟进备注", 1000);
    d.version = integer(d.version, "记录版本", 1, 2147483647);
    d.requestKey = text(d.requestKey, "操作编号", 100);
  }
  if (action === "reconcile") {
    if (Object.keys(d).length !== 1 || typeof d.requestKey !== "string" || !/^[A-Za-z0-9_-]{10,100}$/.test(d.requestKey))
      fail(400, "提交编号无效");
  }
  if (
    ["consult.create", "appointment.create", "order.create"].includes(action)
  ) {
    const kind = action.split(".")[0];
    if (
      !input ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (k) =>
          ![
            "unitId",
            "content",
            "phone",
            "name",
            "date",
            "timeSlot",
            "requestKey",
            "contactVersion",
          ].includes(k),
      )
    )
      fail(400, "提交参数无效");
    d.unitId = text(d.unitId, "设备编号", 36, true) || null;
    if (d.unitId) d.unitId = id(d.unitId).toLowerCase();
    if (input.contactVersion !== undefined && (!d.unitId || typeof d.contactVersion !== "string" || !/^[0-9a-f]{64}$/.test(d.contactVersion)))
      fail(400, "商品核对版本无效");
    if (kind === "order" && !d.unitId) fail(400, "请选择要下单的设备");
    d.content = text(d.content, "咨询内容", 2000, kind !== "consult");
    d.phone = text(d.phone, "联系电话", 30);
    d.name = text(d.name, "称呼", 100, kind === "consult");
    d.requestKey = text(d.requestKey, "提交标识", 100);
    if (!isPhone(d.phone)) fail(400, "请填写11位手机号");
    d.date = kind === "appointment" ? text(d.date, "预约日期", 10) : null;
    d.timeSlot =
      kind === "appointment" ? text(d.timeSlot, "预约时段", 60) : null;
    if (
      kind === "appointment" &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(d.date) ||
        !Number.isFinite(Date.parse(d.date + "T00:00:00Z")) ||
        new Date(d.date + "T00:00:00Z").toISOString().slice(0, 10) !== d.date)
    )
      fail(400, "预约日期无效");
    if (kind !== "appointment" && (input.date || input.timeSlot))
      fail(400, "咨询或下单无需预约日期");
    d.shareId = headers["X-Channel"] || headers["x-channel"] || "";
    if (typeof d.shareId !== "string" || d.shareId.length > 100)
      fail(400, "分享标识无效");
    d.signature = hash(
      JSON.stringify({
        kind,
        unitId: d.unitId,
        content: d.content,
        phone: d.phone,
        name: d.name,
        date: d.date,
        slot: d.timeSlot,
        source: d.shareId,
        contactVersion: d.contactVersion,
      }),
    );
  }
  if (["list", "staff.list"].includes(action)) {
    d.page = integer(d.page || 1, "页码", 1, 1000000);
    d.pageSize = integer(d.pageSize || 20, "每页数量", 1, 1000);
    d.offset = (d.page - 1) * d.pageSize;
    if (d.kind && !["consult", "appointment", "order"].includes(d.kind))
      fail(400, "筛选条件无效");
    if (
      d.status &&
      ![
        "new",
        "contacted",
        "confirmed",
        "completed",
        ...(d.view === "cards" ? ["sold", "refund"] : []),
        "closed",
        "cancelled",
      ].includes(d.status)
    )
      fail(400, "筛选条件无效");
    if (d.view && d.view !== "cards") fail(400, "列表视图无效");
    if (d.view === "cards") {
      if (Object.keys(input).some(key => !["kind", "status", "focus", "date", "keyword", "page", "pageSize", "view"].includes(key)))
        fail(400, "查询参数无效");
      if (d.pageSize > 100) fail(400, "每页最多100条");
      if (d.focus && !["new", "active", "today", "locked"].includes(d.focus)) fail(400, "筛选范围无效");
      if (d.date) {
        date(d.date);
        if (d.date.slice(0, 4) === "0000") fail(400, "日期无效");
      }
    }
    if (d.keyword) d.keyword = text(d.keyword, "搜索", 100);
  }
  if (["cancel", "staff.status"].includes(action)) {
    const keys = action === "cancel" ? ["requestKey", "reason", "version"] : ["requestKey", "reason", "version", "status", "undoOf"];
    if (Object.keys(d).some(key => !keys.includes(key))) fail(400, "操作参数无效");
    d.requestKey = text(d.requestKey, "操作标识", 100);
    d.reason = text(d.reason, "处理说明", 500);
    d.status =
      action === "cancel" ? "cancelled" : text(d.status, "目标状态", 20);
    d.version = integer(d.version, "记录版本", 1, 2147483647);
    if (action === "staff.status" && d.undoOf !== undefined)
      d.undoOf = text(d.undoOf, "原操作标识", 100);
    else delete d.undoOf;
    d.signature = hash(
      JSON.stringify({ status: d.status, version: d.version, note: d.reason, undoOf: d.undoOf }),
    );
  }
  return { d, p };
}
module.exports = { prepare, config, options };
