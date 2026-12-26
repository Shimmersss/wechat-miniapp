const { fail, hash } = require("./gateway");
const { text, integer, money } = require("./stock-input");
const { isPhone } = require("./validate");
const uuid = (v) => {
  const s = text(v, "记录标识", 36);
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s)
  )
    fail(400, "记录标识无效");
  return s;
};
function prepare(a, input, params, user, headers) {
  const d = { ...input },
    p = { ...params };
  if (p.id) {
    if (a === "invitation.resolve") {
      if (!/^[A-Za-z0-9_-]{16}$/.test(p.id)) fail(404, "邀请已失效，请联系邀请人");
    } else if (a.startsWith("share.")) {
      if (!/^[A-Za-z0-9_-]{16}$/.test(p.id)) fail(404, "分享不存在");
    } else p.id = uuid(p.id);
  }
  if (
    /\.list$/.test(a) ||
    [
      "units",
      "invite",
      "orders",
      "commissions",
      "admin.orders",
      "admin.earnings",
      "requests",
      "admin.requests",
    ].includes(a)
  ) {
    d.page = integer(d.page || 1, "页码", 1, 1000000);
    d.pageSize = integer(d.pageSize || 20, "每页数量", 1, 1000);
    d.offset = (d.page - 1) * d.pageSize;
    if (d.keyword) d.keyword = text(d.keyword, "搜索", 100);
  }
  const allowed = (keys) => {
    if (
      !input ||
      Array.isArray(input) ||
      Object.keys(input).some((k) => !keys.includes(k))
    )
      fail(400, "参数无效");
  };
  if (a === "apply") {
    allowed(["name", "phone", "region", "inviteCode", "agreed"]);
    if (d.agreed !== true) fail(400, "请先阅读并同意代理协议");
    d.name = text(d.name, "姓名/昵称", 50);
    d.phone = text(d.phone, "手机号", 30);
    d.region = text(d.region, "所在地区", 100);
    d.inviteCode = text(d.inviteCode, "邀请码", 8, true).toUpperCase();
    if (!isPhone(d.phone)) fail(400, "请填写11位手机号");
    if (d.inviteCode && !/^[A-Z0-9]{8}$/.test(d.inviteCode)) fail(400, "邀请码须为8位字母或数字");
  }
  if (a === "invite") {
    allowed(["page", "pageSize"]);
    if (d.pageSize > 100) fail(400, "每页最多100人");
    if (!input.pageSize && !input.page) d.pageSize = 200;
  }
  if (a === "orders" || a === "commissions") {
    allowed(["page", "pageSize", "status", "orderId"]);
    if (d.pageSize > 100) fail(400, "每页最多100笔");
    if (d.orderId) d.orderId = uuid(d.orderId);
  }
  if (a === "units") {
    allowed(["keyword", "page", "pageSize", "filter", "unitId"]);
    if (d.pageSize > 100) fail(400, "每页最多100台");
    if (d.unitId) d.unitId = uuid(d.unitId);
    else delete d.unitId;
    if (d.filter && !["custom", "default", "above", "blocked"].includes(d.filter)) fail(400, "加价筛选无效");
  }
  if (a === "markup" || a === "quote") {
    allowed(["markup"]);
    d.markup = money(d.markup);
  }
  if (a === "admin.applications.list" || a === "admin.agents.list") {
    allowed(["status", "keyword", "page", "pageSize"]);
    if (d.pageSize > 100) fail(400, "每页最多100人");
  }
  if (a === "admin.settings.update") {
    allowed(["defaultMarkupMax", "reason", "version"]);
    d.defaultMarkupMax = money(d.defaultMarkupMax);
    if (Number(d.defaultMarkupMax) > 100000) fail(400, "加价上限过大");
    d.reason = text(d.reason, "调整原因", 500);
    d.version = integer(d.version, "版本", 1, 2147483647);
  }
  if (a === "admin.review") {
    allowed(["approve", "remark", "version", "markupMax", "settingsVersion"]);
    if (d.settingsVersion !== undefined) {
      if (!d.approve || d.markupMax !== undefined) fail(400, "请核实本次采用的加价上限");
      d.settingsVersion = integer(d.settingsVersion, "默认上限版本", 1, 2147483647);
    }
    if (typeof d.approve !== "boolean") fail(400, "请选择通过或拒绝");
    d.remark = text(d.remark, "审核说明", 500);
    d.version = integer(d.version, "版本", 1, 2147483647);
    if (
      d.approve &&
      d.markupMax !== undefined &&
      d.markupMax !== null &&
      d.markupMax !== ""
    )
      d.markupMax = money(d.markupMax);
    else delete d.markupMax;
  }
  if (a === "admin.update") {
    allowed(["status", "markupMax", "reason", "version"]);
    if (d.status === undefined && d.markupMax === undefined) fail(400, "请选择要修改的内容");
    if (d.status !== undefined && !["active", "disabled"].includes(d.status))
      fail(400, "代理状态无效");
    d.reason = text(d.reason, "调整原因", 500);
    d.version = integer(d.version, "版本", 1, 2147483647);
    if (d.markupMax !== undefined) d.markupMax = money(d.markupMax);
  }
  if (d.markupMax !== undefined && Number(d.markupMax) > 100000)
    fail(400, "加价上限过大");
  if (a === "admin.earnings" || a === "admin.orders") {
    allowed(["status", "agentId", "orderId", "keyword", "page", "pageSize"]);
    if (d.orderId) d.orderId = uuid(d.orderId);
    if (d.pageSize > 100) fail(400, "每页最多100笔");
  }
  if (a === "admin.settle" || a === "admin.settle.preview") {
    allowed(a === "admin.settle" ? ["ids", "reason", "revision"] : ["ids"]);
    if (a === "admin.settle") d.reason = text(d.reason, "转账说明", 500);
    if (!Array.isArray(d.ids) || !d.ids.length || d.ids.length > 100)
      fail(400, "请选择1～100条收益记录");
    d.ids = d.ids.map(id => uuid(id).toLowerCase()).sort();
    if (new Set(d.ids).size !== d.ids.length) fail(400, "请勿重复选择同一笔收益");
  }
  if (a === "admin.settle.check") allowed(["revision"]);
  if (a === "admin.settle.check" || (a === "admin.settle" && d.revision !== undefined)) {
    if (typeof d.revision !== "string" || !/^[a-f0-9]{64}$/.test(d.revision)) fail(400, "核对编号无效");
  }
  if (d.agentId) d.agentId = uuid(d.agentId);
  if (d.status) {
    let choices = ["pending", "active", "rejected", "disabled"];
    if (["orders", "admin.orders"].includes(a))
      choices = ["locked", "sold", "released"];
    if (["commissions", "admin.earnings"].includes(a))
      choices = ["pending", "settled", "reversed"];
    if (["requests", "admin.requests", "admin.request.status"].includes(a))
      choices = ["new", "contacted", "closed", "cancelled"];
    if (!choices.includes(d.status)) fail(400, "筛选状态无效");
  }
  const shareIds = ids => {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50) fail(400, "请选择1～50台不同设备");
    const rows = ids.map(id => uuid(id).toLowerCase());
    if (new Set(rows).size !== rows.length) fail(400, "请选择不同设备");
    return rows;
  };
  if (a === "share.candidates.list" || a === "share.links.list") {
    const candidates = a === "share.candidates.list";
    allowed(["keyword", "page", "pageSize", "channel", candidates ? "ids" : "scope"]);
    if (d.pageSize > 100) fail(400, "每页最多100条");
    if (candidates) {
      d.channel = d.channel || "customer";
      if (!["customer", "peer"].includes(d.channel)) fail(400, "请选择顾客或同行渠道");
      if (d.ids !== undefined) {
        if (typeof d.ids !== "string" || d.ids.length > 1850 || d.keyword || d.page > 1)
          fail(400, "选机核对参数无效");
        d.ids = shareIds(d.ids.split(","));
        d.pageSize = d.ids.length;
      }
    } else {
      if (d.channel && !["customer", "peer", "agent"].includes(d.channel)) fail(400, "分享渠道无效");
      if (d.scope && !["active", "inactive"].includes(d.scope)) fail(400, "分享状态无效");
    }
  }
  if (a === "share.poster") {
    allowed(["format"]);
    if (d.format !== undefined && !["photo", "code"].includes(d.format)) fail(400, "分享图片类型无效");
  }
  if (a === "share.get" && d.unitId !== undefined) {
    d.unitId = uuid(d.unitId).toLowerCase();
    if (String(d.thumbnails) === "true") fail(400, "请分别请求分享列表或设备详情");
  }
  if (a === "share.create") {
    allowed(["unitId", "unitIds", "channel", "versions"]);
    if (d.unitIds !== undefined && d.unitId !== undefined) fail(400, "请仅提交一份设备清单");
    d.channel = d.channel || "customer";
    if (!["customer", "peer", "agent"].includes(d.channel))
      fail(400, "分享渠道无效");
    d.unitIds = shareIds(d.unitIds === undefined ? [d.unitId] : d.unitIds);
    if (d.versions !== undefined) {
      if (!Array.isArray(d.versions) || d.versions.length !== d.unitIds.length) fail(400, "请逐台核对价格版本");
      d.versions = d.versions.map(version => integer(version, "价格版本", 1, 2147483647));
    }
  }
  if (a === "share.revoke") {
    allowed(["reason"]);
    d.reason = text(d.reason, "撤销说明", 500);
  }
  if (a === "order.create") {
    allowed([
      "unitId",
      "content",
      "phone",
      "name",
      "date",
      "timeSlot",
      "requestKey",
    ]);
    d.unitId = uuid(d.unitId);
    d.content = text(d.content, "咨询内容", 2000, true);
    d.phone = text(d.phone, "联系电话", 30);
    d.name = text(d.name, "称呼", 100);
    d.requestKey = text(d.requestKey, "提交标识", 100);
    if (!isPhone(d.phone)) fail(400, "请填写11位手机号");
    if (d.date || d.timeSlot) fail(400, "下单无需预约日期");
    d.shareId = headers["X-Channel"] || headers["x-channel"] || "";
    if (typeof d.shareId !== "string" || d.shareId.length > 100)
      fail(400, "分享标识无效");
    d.signature = hash(
      JSON.stringify({
        kind: "order",
        unitId: d.unitId,
        content: d.content,
        phone: d.phone,
        name: d.name,
        date: null,
        slot: null,
        source: d.shareId,
      }),
    );
  }
  if (["order.cancel", "admin.request.status"].includes(a)) {
    d.reason = text(d.reason, "处理说明", 500);
    d.requestKey = text(d.requestKey, "操作标识", 100);
    d.version = integer(d.version, "版本", 1, 2147483647);
    d.status =
      a === "order.cancel" ? "cancelled" : text(d.status, "目标状态", 20);
    d.signature = hash(
      JSON.stringify({ status: d.status, version: d.version, note: d.reason }),
    );
  }
  return { d, p };
}
module.exports = { prepare };
