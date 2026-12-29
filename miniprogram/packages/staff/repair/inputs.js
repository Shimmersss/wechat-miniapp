const media = require('../../../utils/media');
const api = require('../../../api/index');

const symptoms = ['屏幕破损','无法开机','电池不耐用','充电异常','进水','声音异常','相机故障','触控失灵'];
const groups = ['photos','proof','paymentProof','expenseProof'];
const references = list => list.map(({fileId})=>({fileId}));
const days = today => [0,1,3,7].map(n => ({
  label:n === 0 ? '今天' : n === 1 ? '明天' : n + ' 天后',
  value:new Date(Date.parse(today) + n*86400000).toISOString().slice(0,10)
}));
const blank = () => ({ photos:[], proof:[], paymentProof:[], expenseProof:[] });
function fields() {
  return {
    form:{}, symptoms, engineers:[], engineerIndex:0, canAssign:false, today:'', dates:[],
    attachmentLimit:9, optionsIssue:'', loadingOptions:false, edited:false
  };
}
const inputs = {
  async loadEngineers(original) {
    if (!this.data.canAssign || this.data.loadingOptions) return;
    const seq = this.formSeq;
    this.setData({ loadingOptions:true, optionsIssue:'' });
    try {
      const result = await api.repair.options();
      if (this.disposed || !this.__authOk || seq !== this.formSeq) return;
      const engineers = [{ id:'', name:'暂不分派' },...result.engineers];
      const current = this.data.form.engineerId || '';
      if (current && current === original?.engineerId && !engineers.some(e => e.id === current))
        engineers.push({ id:current, name:original.engineer || '原负责人' });
      const engineerIndex = engineers.findIndex(e => e.id === current);
      this.setData({ engineers, engineerIndex:Math.max(0,engineerIndex), loadingOptions:false,
        ...(engineerIndex < 0 ? { 'form.engineerId':'', error:'工程师名单有变化，请重新选择' } : {}) });
    } catch (err) {
      if (!this.disposed && this.__authOk && seq === this.formSeq)
        this.setData({ optionsIssue:err.message || '工程师名单读取失败', loadingOptions:false });
    }
  },
  onReloadOptions() { return this.loadEngineers(this.data.order); },
  change(patch) {
    if (!this.idle()) return;
    this.setData({ ...patch, edited:true, error:'', review:null });
    this.protect();
  },
  onInput(e) {
    const { field } = e.currentTarget.dataset;
    if (!Object.prototype.hasOwnProperty.call(this.data.form,field) || Array.isArray(this.data.form[field])) return;
    this.change({ ['form.' + field]:e.detail.value });
  },
  onEngineer(e) {
    const i = Number(e.detail.value);
    if (this.data.canAssign && this.data.engineers[i]) this.change({ engineerIndex:i, 'form.engineerId':this.data.engineers[i].id });
  },
  onDay(e) { this.change({ 'form.expectedAt':e.currentTarget.dataset.value || '' }); },
  onSymptom(e) {
    const symptom = e.currentTarget.dataset.value, current = this.data.form.fault.trim();
    if (current.includes(symptom)) return;
    const fault = current ? current + '，' + symptom : symptom;
    if (fault.length > 2000) return this.$toast('故障描述最多 2000 字');
    this.change({ 'form.fault':fault });
  },
  async onAddPhoto(e) {
    const group = e.currentTarget.dataset.group;
    if (!this.idle() || !groups.includes(group)) return;
    const list = this.data.form[group];
    const capacity = { photos:'attachmentLimit', paymentProof:'paymentLimit', expenseProof:'expenseLimit',
      proof:this.data.mode === 'refund' ? 'paymentLimit':'pickupLimit' };
    const count = this.data[capacity[group]] - list.length;
    if (count <= 0) return;
    this.setData({ uploading:true, error:'' });
    try {
      const added = await media.pickAndUpload({ count, scope:'internal', purpose:group === 'photos'?'repair_appearance':'repair' });
      if (!this.disposed && this.__authOk && added.length) {
        this.setData({ ['form.'+group]:list.concat(added), edited:true, review:null });
        this.protect();
      }
    } catch (err) {
      if (this.alive() && !String(err.errMsg).includes('cancel')) this.setData({ error:err.message || '照片未上传，请重试' });
    } finally { if (!this.disposed && this.__authOk) this.setData({ uploading:false }); }
  },
  onPhoto(e) {
    const { group, index } = e.currentTarget.dataset;
    if (!this.idle() || !groups.includes(group)) return;
    const list = this.data.form[group], current = list[index]?.url;
    if (current) wx.previewImage({ urls:list.map(x=>x.url).filter(Boolean), current });
  },
  onRemovePhoto(e) {
    const { group, index } = e.currentTarget.dataset;
    if (groups.includes(group)) this.change({ ['form.'+group]:this.data.form[group].filter((_,i)=>i!==Number(index)) });
  }
};
module.exports = { inputs, fields, blank, references, days };
