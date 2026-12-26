const { PERM } = require('../../../constants/roles');
const { PURCHASE_STATUS, CARRIERS } = require('../../../constants/status');
const { can } = require('../../../utils/permission');
const { storeTime } = require('../../../utils/format');
const { scan } = require('../../../utils/scan');
const theme = require('../../../utils/theme');

const { validId } = require('../../../utils/purchase-pending');
function access(user) {
  const visible = name => user.visibleFields?.includes(name);
  const canSupplier = can(user, PERM.SUPPLIER_VIEW) && visible('supplier');
  const canManage = can(user, PERM.PURCHASE_MANAGE);
  return {
    dark: theme.get() === 'dark', canSupplier, canManage, canCreate: canManage && canSupplier,
    canReadNotes: !!visible('internalNote'), hasFullCode:!!visible('fullImei'), canCost: !!visible('cost'), canAccept: can(user, PERM.ACCEPTANCE),
    canOrders: can(user,[PERM.PURCHASE_MANAGE, PERM.ACCEPTANCE]), boss: user.role === 'boss'
  };
}
function spec(attrs = {}) {
  return ['ram','storage','color','version'].map(k => attrs[k]).filter(v => v !== undefined && v !== '').join(' / ');
}
function status(value) {
  const item = PURCHASE_STATUS[value];
  return { ...item, label: ({ pending_ship:'待发货', in_transit:'在途', arrived:'待验收', completed:'已完成', exception:'有异常' })[value] || item?.label || value };
}
function carrier(value) {
  return CARRIERS.find(c=>c.value===value)?.label || '其他';
}
function shipment(value) {
  return value && { ...value, label:carrier(value.carrier), signed:value.status==='signed',
    sent:storeTime(value.shippedAt,'MM-DD HH:mm'), received:storeTime(value.signedAt,'MM-DD HH:mm') };
}
function card(row) {
  const names = [...new Set(row.models || [])];
  return { ...row, heading:names.join('、')+(row.lineCount>names.length?' 等 '+row.lineCount+' 项':''),
    meta:status(row.status), shipPercent:row.shipCount?Math.round(row.signedCount*1000/row.shipCount)/10:0, percent: row.qty ? Math.round(row.received * 1000 / row.qty) / 10 : 0,
    shipment:shipment(row.shipment), dateLabel:row.isToday?'今天':row.expectedAt?.slice(5) };
}
function record(row) {
  const lines = row.lines.map((l,i)=>({...l,number:i+1,spec:spec(l.attributes),
    percent:l.quantity ? Math.round(l.received * 1000 / l.quantity) / 10 : 0}));
  const shipments = row.shipments.map(shipment);
  const sum = k => lines.reduce((n,l)=>n+l[k],0);
  const signedCount=shipments.filter(s=>s.signed).length;
  const remaining=sum('remaining');
  return {...row,lines,shipments,remaining,signedCount,received:sum('received'),accepted:sum('accepted'),rejected:sum('rejected'),
    meta:status(row.status),created:storeTime(row.createdAt),finished:row.status==='completed',
    late:row.today>row.expectedAt && (!shipments.length || signedCount<shipments.length),
    ready:signedCount>0 && remaining>0 && ['arrived','accepting','exception'].includes(row.status) };
}
const validTracking = value => /^[A-Za-z0-9]{8,40}$/.test(value);
const parcelMethods = {
  onCarrier(e) {
    const carrier=e.currentTarget.dataset.value;
    if (!this.parcelLocked() && this.data.parcel && CARRIERS.some(c=>c.value===carrier)) this.setData({'parcel.carrier':carrier});
  },
  onTracking(e) {
    if (!this.parcelLocked() && this.data.parcel) this.setData({'parcel.trackingNo':e.detail.value.trim()});
  },
  async onScanParcel() {
    if (!this.data.parcel || this.parcelLocked() || this.scanning) return;
    this.scanning=true;
    try {
      const trackingNo=await scan();
      if (!this.__authOk || !this.__visible || !this.data.parcel || this.parcelLocked()) return;
      if (!validTracking(trackingNo)) return this.$toast('请扫描运单上的条形码');
      const carrier=/^SF/i.test(trackingNo)?'SF':/^JD/i.test(trackingNo)?'JD':this.data.parcel.carrier;
      this.setData({parcel:{carrier,trackingNo}});
    } catch (error) {
      if (!String(error.errMsg || '').includes('cancel')) this.$toast('扫码失败，可手动输入');
    } finally { this.scanning=false; }
  }
};
module.exports = { access, validId, spec, status, carrier, card, record, parcelMethods, validTracking, CARRIERS };
