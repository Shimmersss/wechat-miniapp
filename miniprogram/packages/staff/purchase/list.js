const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { PURCHASE_STATUS } = require('../../../constants/status');
const { scan } = require('../../../utils/scan');
const { paged } = require('../paged');
const { card,access,validId,validTracking } = require('./common');
const pending = require('../../../utils/purchase-pending');

const filters=[
  {key:'',label:'全部'}, {key:'open',label:'进行中'}, {key:'pending_ship',label:'待发货'},
  {key:'due',label:'今天到'}, {key:'late',label:'已超期'}, {key:'completed',label:'已完成'}
];
const shortcuts=[{key:'transit',label:'待签收'},{key:'inspection',label:'待验收'},{key:'exception',label:'有异常'}];
const sorts=[{key:'work',label:'待办优先'},{key:'new',label:'最新开单'},{key:'expected',label:'到货日期'}];
const base=paged();
createPage({
  requireStaff:true, permission:[PERM.PURCHASE_MANAGE, PERM.ACCEPTANCE], ...base,
  data:{ ...base.data, filters,shortcuts,sorts,sort:0, supplierId:'',supplier:'',summary:null,
    pending:[],pendingError:'',filterTitle:'全部',focused:'',canCreate:false,canSupplier:false },
  onLoad(query) {
    const raw=query.status||query.bucket||'';
    const active=filters.concat(shortcuts).find(x=>x.key===raw);
    const existing=Object.prototype.hasOwnProperty.call(PURCHASE_STATUS,raw) && raw!=='voided';
    this.setData({ ...access(this.data.user),supplierId:query.supplierId||'',
      filter:active||existing?raw:'',filterTitle:active?.label||(existing?PURCHASE_STATUS[raw].label:'全部') });
  },
  onResume() {
    try {
      const rows=['create','accept','receive','batchReceive'].map(k=>pending.read(this.data.user,k)).filter(Boolean);
      this.setData({pending:rows,pendingError:''});
    } catch(error) { this.setData({pendingError:error.message}); }
  },
  fetchPage(options) {
    const {filter,supplierId,sort}=this.data;
    if (supplierId && !validId(supplierId)) throw Error('供应商编号无效，请清除筛选');
    const status=Object.prototype.hasOwnProperty.call(PURCHASE_STATUS,filter);
    return api.purchase.list({...options,supplierId:supplierId||undefined,
      sort:sorts[sort].key, status:status?filter:undefined,bucket:status?undefined:filter||undefined});
  },
  display:card,
  describePage(res) { return {summary:res.summary,supplier:res.supplier||''}; },
  onFilterTap(e) {
    const target=e.currentTarget.dataset.value;
    const filter=target===this.data.filter?'':target;
    const option=filters.concat(shortcuts).find(f=>f.key===filter);
    if (!option) return;
    return this.refresh({filter,filterTitle:option.label});
  },
  onClearSupplier() { return this.refresh({supplierId:'',supplier:'',counts:null}); },
  onSort(e) {
    const sort=Number(e.detail.value);
    if (sorts[sort]) return this.refresh({sort});
  },
  onReset() { return this.refresh({search:'',keyword:'',filter:'',filterTitle:'全部',supplierId:'',supplier:'',counts:null}); },
  async onScan() {
    if (!this.idle() || this.scanning) return;
    this.scanning=true;
    try {
      const value=await scan();
      if (!this.__authOk || !this.__visible) return;
      if (!validTracking(value) && !/^PO\d{8}-[A-Za-z0-9]{1,26}$/.test(value)) return this.$toast('请扫描完整运单条码');
      return this.refresh({search:value,keyword:value,filter:'',filterTitle:'全部',supplierId:'',supplier:'',counts:null});
    } catch(error) {
      if (!String(error.errMsg||'').includes('cancel')) this.$toast('可手动输入运单号查找');
    } finally { this.scanning=false; }
  },
  onParcels() { if (this.idle()) this.$go(ROUTES.PURCHASE_PARCELS); },
  onProviders() { if (this.data.canSupplier) this.$go(ROUTES.SUPPLIERS); },
  onItemTap(e) { if (this.idle()) this.$go(ROUTES.PURCHASE_DETAIL,{id:e.currentTarget.dataset.id}); },
  onAdd() {
    if (!this.data.canCreate || this.data.saving || this.data.pendingError) return;
    const existing=this.data.pending.find(x=>pending.group(x.kind)==='order');
    if (existing) return this.$toast('请先核对上次提交');
    this.$go(ROUTES.PURCHASE_EDIT,{supplierId:this.data.supplierId});
  },
  async onCheck(e) {
    const row=this.data.pending.find(x=>x.kind===e.currentTarget.dataset.kind);
    if (!this.idle() || !row) return;
    if (row.kind==='batchReceive') return this.onParcels();
    this.setData({saving:true});
    try {
      const result=await pending.check(this.data.user,row);
      if (!this.__authOk || !this.__visible) return;
      this.onResume();
      if (!result) return this.$toast('原提交未写入，可重新办理');
      if (result.deleted) {
        this.$toast('已确认删除采购单');
        return await this.load(true);
      }
      const tab = ['receive','bind'].includes(row.kind) ? 'shipments' :
        ['accept','reinspect','dispute','return'].includes(row.kind) ? 'journal' : 'lines';
      this.$go(ROUTES.PURCHASE_DETAIL,{id:row.poId||result.id,tab});
    } catch(error) { this.$toast(error.message); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  }
});
