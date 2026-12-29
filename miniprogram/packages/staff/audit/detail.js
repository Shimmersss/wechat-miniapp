const { createPage } = require('../../../utils/page');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const theme = require('../../../utils/theme');
const api = require('../../../api/index');
const { card, difference } = require('./entry');

createPage({
  requireStaff:true, permission:PERM.AUDIT_VIEW,
  data:{ dark:false,record:null,loading:true,error:'',changes:[],facts:[],policy:[] },
  onLoad(query={}) { this.id=query.id; this.seq=0; },
  onShow() { this.setData({dark:theme.get()==='dark'}); return this.load(); },
  onHide() {
    this.seq++;
    this.setData({record:null,changes:[],facts:[],policy:[]});
  },
  onUnload() { this.seq++; },
  onPullDownRefresh() { return this.load().finally(()=>wx.stopPullDownRefresh()); },
  active(seq=this.seq) { return this.__visible && this.__authOk && seq===this.seq; },
  async load() {
    const seq=++this.seq;
    this.setData({loading:true,error:''});
    try {
      if (!/^[1-9]\d{0,18}$/.test(this.id)) throw Error('没有这条日志');
      const result=await api.audit.detail(this.id);
      if (!this.active(seq)) return;
      const {before,after,...record}=card(result,this.data.user);
      this.setData({record,...difference(result),loading:false});
    } catch(err) {
      if (this.active(seq)) this.setData({record:null,changes:[],facts:[],policy:[],loading:false,error:err.message || '读取失败，请重试'});
    }
  },
  onRecords(e) {
    if (!this.active() || !this.data.record) return;
    const key=e.currentTarget.dataset.key;
    if (!['objectId','requestId','actorId'].includes(key)) return;
    const id=this.data.record[key];
    if (id) this.$go(ROUTES.AUDIT,{[key]:id});
  },
  onDocument() {
    const doc=this.data.record?.document;
    if (this.active() && doc) this.$go(doc.route,doc.query);
  },
  onCopy(e) {
    const key=e.currentTarget.dataset.key;
    if (!this.active() || !['requestId','objectId','id'].includes(key)) return;
    const value=this.data.record?.[key];
    if (value) wx.setClipboardData({data:String(value),fail:()=>this.$toast('复制未完成')});
  }
});
