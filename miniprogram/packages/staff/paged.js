const theme = require('../../utils/theme');
const SIZE = 20;
// 保留返回前的筛选和滚动位置。请求在输入时立即作废，防止慢响应覆盖新条件。
function paged(restorePages = 5) {
  return {
    data: {
      keyword:'', search:'', filter:'', page:0, total:null, list:[], counts:null, more:false,
      loading:true, error:'', saving:false
    },
    onShow() {
      this.setData({dark:theme.get()==='dark'});
      if (this.onResume && this.onResume()) return;
      if (this.idle() && this.data.search.trim() !== this.data.keyword) return this.applySearch();
      if (this.idle()) return this.load(true);
    },
    invalidate() {
      this.rev=(this.rev||0)+1;
      clearTimeout(this.searchTimer);
    },
    onHide() { this.invalidate(); },
    onUnload() { this.invalidate(); },
    onPullDownRefresh() {
      return (this.idle()?this.load(true):Promise.resolve()).finally(()=>wx.stopPullDownRefresh());
    },
    onReachBottom() {
      if (this.idle() && this.data.more && !this.data.loading && !this.data.error) return this.load(false);
    },
    idle() { return this.__authOk && !this.data.saving && !this.data.editor && !this.data.profile; },
    onRetry() { if (this.idle()) return this.load(!this.data.list.length || this.retryReset); },
    onKeyword(e) {
      if (!this.idle()) return;
      this.invalidate();
      this.setData({search:e.detail.value, loading:false});
      this.searchTimer=setTimeout(()=>this.applySearch(),280);
    },
    onSearch() { wx.hideKeyboard(); return this.applySearch(); },
    applySearch() {
      if (this.idle() && this.__visible) return this.refresh({keyword:this.data.search.trim(),counts:null});
    },
    onClear() { return this.refresh({search:'',keyword:'',counts:null}); },
    refresh(patch) {
      if (!this.idle()) return;
      wx.pageScrollTo({scrollTop:0,duration:0});
      this.setData({page:0,total:null,more:false,list:[],keyword:this.data.search.trim(),...patch});
      return this.load(true);
    },
    async load(reset=true) {
      if (!this.__authOk) return;
      this.invalidate();
      const rev=this.rev;
      this.retryReset=reset;
      const page=reset?1:this.data.page+1, pageSize=reset?SIZE*Math.min(restorePages,Math.max(1,this.data.page)):SIZE;
      this.setData({loading:true,error:''});
      try {
        const pageData=await this.fetchPage({page,pageSize,keyword:this.data.keyword||undefined,view:'cards'});
        if (rev!==this.rev || !this.__authOk) return;
        const prev=reset?[]:this.data.list;
        const seen=new Set(prev.map(item=>item.id));
        const extra=pageData.list.filter(row=>!seen.has(row.id)).map(row=>this.display(row));
        const list=prev.concat(extra);
        this.setData({
          list, page:reset?Math.max(1,Math.ceil(list.length/SIZE)):page, total:pageData.total, counts:pageData.counts,
          more:pageData.list.length===pageSize && page*pageSize<pageData.total,
          ...(this.describePage ? this.describePage(pageData) : {})
        });
      } catch(error) {
        if (rev===this.rev && this.__authOk) this.setData({error:error.message||'暂时无法读取，请重试'});
      } finally { if (rev===this.rev && this.__authOk) this.setData({loading:false}); }
    }
  };
}
module.exports = { paged };
