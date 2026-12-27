const { createPage } = require('../../../utils/page');
const { scan } = require('../../../utils/scan');
const theme = require('../../../utils/theme');
const api = require('../../../api/index');
const { permission, allowed } = require('./rules');
const { parse, card, target } = require('./records');

const empty = () => ({
  error:'', page:0, total:0, all:0, tabs:[], kind:'all', list:[], more:false,
  loading:false, searched:false, scanned:false
});

createPage({
  requireStaff:true, permission,
  data:{ ...empty(), dark:false, input:'', issue:'', tail:false, sections:[], scanning:false },
  onLoad(query = {}) {
    this.startCamera = query.scan === '1';
    this.seq = 0;
    this.sections = allowed(this.data.user);
    this.setData({ sections:this.sections.map(({text,icon,note})=>({text,icon,note})) });
  },
  onReady() { if (this.startCamera) this.onScan(); },
  onShow() {
    this.jumping = false;
    this.setData({dark:theme.get()==='dark'});
    if (this.cameraResult) {
      const result = this.cameraResult;
      this.cameraResult = null;
      return this.accept(result,true);
    }
    if (this.lookup && !this.data.scanning) return this.load();
  },
  onHide() {
    ++this.seq;
    this.setData({input:'',issue:'',loading:false,list:[],tabs:[],all:0,total:0,page:0,more:false,error:''});
  },
  onUnload() {
    ++this.seq;
    this.lookup = this.cameraResult = null;
  },
  async onPullDownRefresh() {
    try { if (this.lookup && !this.data.scanning) await this.load(); }
    finally { wx.stopPullDownRefresh(); }
  },
  onReachBottom() { if (!this.data.error) return this.onMore(); },
  onMore() {
    if (!this.data.scanning && this.data.more && !this.data.loading) return this.load(this.data.page+1);
  },
  onRetry() { if (!this.data.loading && !this.data.scanning) return this.load(this.data.page+1); },
  reset(input = '') {
    ++this.seq;
    this.lookup = null;
    this.setData({ ...empty(), input, issue:'' });
    wx.pageScrollTo?.({scrollTop:0,duration:0});
  },
  onClear() { if (!this.data.scanning) this.reset(); },
  onType(e) {
    if (this.data.scanning) return;
    const input = e.detail.value;
    if (this.lookup) return this.reset(input);
    this.setData({input,issue:''});
  },
  onMode(e) {
    const tail = e.currentTarget.dataset.mode==='tail';
    if (this.data.scanning || tail===this.data.tail) return;
    this.reset(this.data.input);
    this.setData({tail});
  },
  onSearch(e) {
    if (this.data.scanning) return;
    return this.submit(e?.detail?.value ?? this.data.input,false);
  },
  async onScan() {
    if (this.data.scanning || this.jumping || !this.__authOk || !this.__visible) return;
    wx.hideKeyboard?.();
    ++this.seq;
    this.setData({scanning:true,loading:false,issue:''});
    let result;
    try { result=this.readCode(await scan(),true); }
    catch (err) {
      result={ issue:/cancel/i.test(err?.errMsg || '') ? '' : '未能使用相机，请检查相机权限或手动输入编号', interrupted:true };
    }
    if (!this.__authOk) return;
    this.setData({scanning:false});
    // 相机先于 onShow 回传时，只暂存解析结果。空值和取消也需要处理。
    if (!this.__visible) { this.cameraResult=result; return; }
    return this.accept(result,true);
  },
  readCode(raw, scanned) {
    try { return {query:parse(raw,!scanned && this.data.tail)}; }
    catch (err) { return {issue:err.message}; }
  },
  submit(raw, scanned) {
    return this.accept(this.readCode(raw,scanned),scanned);
  },
  accept({query,issue,interrupted}, scanned) {
    if (this.jumping || this.data.scanning || !this.__authOk || !this.__visible) return;
    if (interrupted) {
      this.setData({issue});
      // 放弃扫码时，恢复被打断的列表，不能因上一次扫码的迟到响应突然跳转。
      if (this.lookup && !this.data.page) return this.load();
      return;
    }
    if (!query) {
      if (scanned) this.reset();
      this.setData({issue});
      return;
    }
    wx.hideKeyboard?.();
    // 原始编号只在本页内存里用于翻页、刷新，不放入跳转参数、历史或埋点。
    this.reset();
    this.lookup=query;
    this.setData({tail:query.mode==='tail',scanned});
    return this.load(1,scanned);
  },
  onFilter(e) {
    const kind=e.currentTarget.dataset.kind;
    if (this.data.scanning || !this.lookup || kind===this.data.kind || !this.data.tabs.some(x=>x.kind===kind)) return;
    this.setData({kind});
    wx.pageScrollTo?.({scrollTop:0,duration:0});
    return this.load();
  },
  async load(page=1,direct=false) {
    if (!this.lookup || !this.__authOk || !this.__visible) return;
    const seq=++this.seq;
    const kind=this.data.kind;
    const previous=page===1?[]:this.data.list;
    this.setData({loading:true,error:'',searched:true,...(page===1?{list:[],page:0,total:0,more:false}:{})});
    try {
      const data=await api.dashboard.lookup({...this.lookup,kind,page});
      if (seq!==this.seq || !this.__authOk || !this.__visible) return;
      const visible=allowed(this.data.user);
      const filters=visible.filter(s=>data.counts[s.kind]>0).map(s=>({kind:s.kind,text:s.text,n:data.counts[s.kind]}));
      const all=filters.reduce((n,s)=>n+s.n,0);
      if (kind!=='all' && !data.total) {
        this.setData({kind:'all'});
        return this.load();
      }
      const tabs=filters.length>1?[{kind:'all',text:'全部',n:all},...filters]:[];
      const list=previous.concat(data.list.map(row=>card(row,visible)));
      // 另一位员工刚作废记录或变更了指派，不能沿用旧页码跳过一组结果。
      if (page>1 && (this.data.all!==all || this.data.total!==data.total || new Set(list.map(x=>x.key)).size!==list.length))
        return this.load();
      this.setData({list,all,page,total:data.total,tabs,loading:false,more:list.length<data.total});
      if (direct && all===1 && list.length===1 && !this.data.scanning) this.open(list[0]);
    } catch (e) {
      if (seq===this.seq && this.__authOk && this.__visible) this.setData({
        ...(page===1?{tabs:[],all:0}:{}),loading:false,error:e.message || '查单失败，请重试'
      });
    }
  },
  onOpen(e) {
    const row = this.data.list.find(r=>r.key===e.currentTarget.dataset.key);
    if (row) this.open(row);
  },
  open(row) {
    if (this.jumping || this.data.scanning || !this.__authOk || !this.__visible) return;
    const to=target(row,allowed(this.data.user));
    if (!to) return this.$toast('当前无法打开，请刷新重试');
    this.jumping=true;
    this.$go(to.route,to.query,()=>{
      this.jumping=false;
      if (this.__authOk && this.__visible) this.$toast('未能打开，请重试');
    });
  }
});
