/** 运单、签收、争议、退货和作废共用一个本机核对槽。未确认时只允许读取原回执。 */
const pending = require('../../../utils/purchase-pending');
const api = require('../../../api/index');
const { ROUTES, redirect } = require('../../../utils/router');
const { record } = require('./common');

const tips = { bind:'已绑定运单', receive:'已登记签收', dispute:'已登记争议', return:'已登记退货', void:'已删除采购单' };
const state = { work:null, hold:false, conflict:false };
const methods = {
  readWork() {
    try {
      const work=pending.read(this.data.user,'receive');
      this.setData({work,hold:!!work && work.poId===this.data.id});
    } catch(error) { this.setData({work:{error:error.message},hold:false}); }
    return this.data.work;
  },
  hasWork() {
    const work = this.readWork();
    if (!work) return false;
    this.$toast(work.error || '请先核对上次'+work.label);
    return true;
  },
  async writeWork(kind,write) {
    const {user,id} = this.data;
    const row = pending.begin(user,kind,id);
    await pending.submit(user,row,write);
    if (this.__authOk) await this.afterWork(row);
  },
  async afterWork(row) {
    this.close();
    this.readWork();
    const {kind,poId} = row;
    if (this.__visible) this.$toast(tips[kind],'success');
    if (poId!==this.data.id) {
      if (this.__visible && kind!=='void') return this.$go(ROUTES.PURCHASE_DETAIL,{id:poId,tab:['bind','receive'].includes(kind)?'shipments':'journal'});
      return this.reload();
    }
    if (kind==='void') {
      this.setData({detail:null,action:'',canRemove:false});
      if (this.__visible) {
        if (getCurrentPages().length>1) this.$back();
        else redirect(ROUTES.PURCHASE_LIST);
      }
      return;
    }
    if (['bind','receive'].includes(kind)) this.setData({tab:'shipments'});
    await this.reload();
  },
  async onCheckWork() {
    const {user,work,saving,loading,uploading}=this.data;
    if (!this.__authOk || saving || uploading || loading || !work || work.error) return;
    this.setData({saving:true});
    try {
      const result = await pending.check(user,work);
      if (!this.__authOk) return;
      if (result) return await this.afterWork(work);
      this.readWork();
      const message = '原操作未写入，请核对后重新提交';
      if (this.data.sheet) this.setData({issue:message});
      else {
        this.$toast(message);
        if (work.poId===this.data.id) await this.reload();
      }
    } catch (error) {
      if (!this.__authOk) return;
      if (this.data.sheet) this.setData({issue:error.message});
      else this.$toast(error.message);
    } finally { if (this.__authOk) this.setData({saving:false}); }
  },
  failure(error) {
    if (!this.__authOk) return;
    const work=this.readWork();
    if (work) {
      const issue=work.error||'尚未收到结果。核对只会查询原提交。';
      if (this.data.sheet) this.setData({issue});
      else wx.pageScrollTo({scrollTop:0,duration:0});
      return;
    }
    const conflict=[404,409].includes(Number(error.code));
    if (this.data.sheet) this.setData({conflict,issue:error.message||'暂时无法提交，已保留填写内容'});
    else if (conflict) this.changed();
    else this.$toast(error.message);
  },
  // 有人先操作同一张采购单时重新获取版本，原运单、凭证和备注只留在当前页面。
  async onRefreshWork() {
    const {id,parcel,receiving,decision,selected}=this.data;
    if (this.parcelLocked() || !this.data.sheet || !this.data.conflict) return;
    this.setData({saving:true});
    try {
      const detail=record(await api.purchase.detail(id,{view:'overview'}));
      if (!this.__authOk) return;
      if (parcel && detail.finished) throw Error('采购单已完成，无法绑定运单');
      if (parcel && detail.shipments.some(s=>s.carrier===parcel.carrier && s.trackingNo.toLowerCase()===parcel.trackingNo.toLowerCase()))
        throw Error('这张运单已绑定，请关闭窗口核对运单列表');
      const match=receiving && detail.shipments.find(s=>s.id===receiving.id);
      if (receiving && (!match || match.signed)) throw Error('该运单已签收或已移除，不能覆盖原记录');
      if (decision && selected) {
        const evidence=await api.purchase.evidence(selected.id);
        if (!this.__authOk) return;
        if (evidence.version!==detail.version || evidence.history.length!==this.data.evidence.history.length)
          throw Error('该设备的处理记录已变化，请关闭窗口后重新查看');
      }
      const canEdit=!!(this.data.canCreate && detail.status==='pending_ship' && detail.supplierId && detail.freight!==undefined);
      this.setData({detail,canEdit,canRemove:!!detail.canVoid && this.data.boss,conflict:false,
        action:this.actionFor(this.data.tab,detail,canEdit),issue:'已更新采购单，保留了本次填写。请重新核对后确认。'});
      this.refreshOnDismiss=true;
    } catch(error) {
      if (this.__authOk) {
        this.refreshOnDismiss=true;
        this.setData({issue:error.message});
      }
    } finally { if (this.__authOk) this.setData({saving:false}); }
  }
};
module.exports = {state,methods};
