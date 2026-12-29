const { createPage } = require('../../../utils/page');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { scan } = require('../../../utils/scan');
const api = require('../../../api/index');
const { base, common, permission, describe, codeOf, dayText, moveTop } = require('./common');

const labels = { active:'在修', overdue:'已超期', today:'今天跟进', waiting:'待配件', unassigned:'待分派',
  pending_confirm:'待确认', pending_pickup:'待取机', completed:'已完成', cancelled:'已取消', all:'全部工单' };
const types = [{ key:'', label:'全部来源' }, { key:'external', label:'客户送修' }, { key:'inventory', label:'本店库存' }];
const sorts = [{ key:'priority', label:'优先跟进' }, { key:'new', label:'最新接修' }, { key:'old', label:'最早接修' }];
const tabs = counts => ['active','completed','cancelled','all','pending_confirm','pending_pickup']
  .filter(key => !key.startsWith('pending_') || counts?.[key])
  .map(key => ({ key, label:key === 'active' ? '维修中' : labels[key], count:counts?.[key] }));
const activeTab = bucket => 'rd-' + (['waiting','today','overdue','unassigned'].includes(bucket) ? 'active' : bucket);
const size = 20;

createPage({
  requireStaff:true, permission,
  data:{
    ...base(), labels, types, sorts, kind:'', sortIndex:0, crew:[], crewIndex:0, engineerId:'', allScope:false,
    tabs:tabs(), bucket:'active', search:'', keyword:'', day:'', canCreate:false, counts:null,
    total:null, list:[], page:0, more:false, loading:true, finding:false
  },
  ...common,
  onLoad(query = {}) {
    const bucket = ['1','true'].includes(String(query.overdue)) ? 'overdue' : query.waitingParts === '1' ? 'waiting' :
      Object.keys(labels).includes(query.status) ? query.status : 'active';
    const kind = types.some(t => t.key === query.kind) ? query.kind : '';
    this.setData({ bucket, activeTab:activeTab(bucket), kind, canCreate:can(this.data.user,PERM.REPAIR_HANDLE) });
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt,true);
    if (!this.data.saving) return this.load();
  },
  afterReceipt(receipt) {
    if (receipt.id) return this.$go(ROUTES.REPAIR_DETAIL,{ id: receipt.id });
    return this.load();
  },
  invalidate() {
    clearTimeout(this.timer);
    this.rev = (this.rev || 0) + 1;
    return this.rev;
  },
  onHide() { this.invalidate(); },
  onUnload() { this.disposed=true; this.invalidate(); },
  onPullDownRefresh() { return this.load().finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() {
    if (this.data.more && !this.data.loading && !this.data.finding && !this.data.error) return this.load(false);
  },
  onRetry() { return this.load(this.resetting); },
  async load(reset = true) {
    const rev = this.invalidate();
    const { search, kind, bucket, engineerId, sortIndex, page: previous } = this.data;
    const page = reset ? 1 : previous + 1;
    const pageSize = reset ? size * Math.max(1,Math.min(3,previous)) : size;
    const keyword = search.trim();
    this.resetting = reset;
    this.setData({ keyword, finding:false, loading:true, error:'' });
    try {
      const res = await api.repair.agenda({ keyword, kind, bucket, engineerId, sort:sorts[sortIndex].key, page, pageSize });
      if (rev !== this.rev || !this.alive()) return;
      const old = reset ? [] : this.data.list;
      const ids = new Set(old.map(row => row.id));
      const rows = res.list.filter(row => !ids.has(row.id)).map(describe);
      const patch = reset ? { list:rows } : {};
      if (!reset) rows.forEach((row,i)=>{ patch['list['+(old.length+i)+']'] = row; });
      const crew = [{ id:'', name:'所有人', text:'所有人' }].concat(res.team.map(e => ({
        id:e.id, name:e.name, text:e.name + (e.active?'':'（已停用）') + ' · 在修 ' + e.open + (e.overdue ? ' · 超期 ' + e.overdue : '')
      })));
      const crewIndex = crew.findIndex(e => e.id === engineerId);
      if (crewIndex < 0) return this.reset({ engineerId:'' });
      this.setData({
        day:dayText(res.today), counts:res.counts, tabs:tabs(res.counts), allScope:res.allScope, crew, crewIndex,
        ...patch, total:res.total, loading:false, page:reset ? Math.ceil(rows.length / size) : page, more:page * pageSize < res.total
      });
    } catch (err) {
      if (rev === this.rev && this.alive()) this.setData({ loading:false, error:err.message || '工单未能读取' });
    }
  },
  reset(change, keep = false) {
    if (!this.alive()) return;
    this.setData({ total:null, page:0, list:[], more:false, ...(!keep ? { counts:null, tabs:tabs() } : {}), ...change });
    moveTop();
    return this.load();
  },
  onFilter(e) {
    const bucket = e.currentTarget.dataset.key;
    if (bucket === this.data.bucket) return;
    const clear = bucket === 'unassigned' && this.data.engineerId;
    return this.reset({ bucket, activeTab:activeTab(bucket), ...(clear ? { engineerId:'', crewIndex:0 } : {}) },!clear);
  },
  onType(e) {
    const kind = e.currentTarget.dataset.key;
    if (kind !== this.data.kind) return this.reset({ kind });
  },
  onSort(e) {
    const sortIndex = Number(e.detail.value);
    if (sortIndex !== this.data.sortIndex) return this.reset({ sortIndex },true);
  },
  onCrew(e) {
    const crewIndex = Number(e.detail.value);
    const engineerId = this.data.crew[crewIndex].id;
    if (engineerId !== this.data.engineerId) return this.reset({ crewIndex, engineerId,
      ...(this.data.bucket === 'unassigned' ? { bucket:'active', activeTab:'rd-active' } : {}) });
  },
  onInput(e) {
    this.invalidate();
    this.setData({ search:e.detail.value, finding:true, loading:false });
    this.timer = setTimeout(() => this.onSearch(),280);
  },
  onSearch() { return this.reset({}); },
  onClear() { return this.reset({ search:'' }); },
  onReset() { return this.reset({ bucket:'active', activeTab:'rd-active', crewIndex:0, engineerId:'', kind:'', search:'', sortIndex:0 }); },
  async onScan() {
    if (!this.idle()) return;
    this.setData({ scanning:true });
    try {
      const code = codeOf(await scan());
      if (!code || code.length > 80) return this.$toast('请扫完整设备标签或串码');
      this.setData({ search:code, bucket:'all', activeTab:'rd-all', kind:'', crewIndex:0, engineerId:'' });
      return this.onSearch();
    } catch (error) {
      if (!String(error.errMsg).includes('cancel')) this.$toast('扫码失败，请检查相机或手动查找');
    } finally { if (!this.disposed) this.setData({ scanning:false }); }
  },
  onOpen(e) { if (!this.data.saving) this.$go(ROUTES.REPAIR_DETAIL,{id:e.currentTarget.dataset.id}); },
  onNew() { if (this.data.canCreate && this.idle()) this.$go(ROUTES.REPAIR_EDIT); }
});
