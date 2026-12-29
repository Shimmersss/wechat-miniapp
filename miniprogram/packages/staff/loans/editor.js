const { isImei, serialError } = require('../../../utils/validate');
const { imeiValue, serialValue, scan } = require('../../../utils/scan');
const { ROUTES } = require('../../../utils/router');
const { device } = require('./common');
const api = require('../../../api/index');

const specKeys = ['storage','ram','color','grade'];
function editDraft(model, template, input = {}) {
  const fields = (template.fields || []).filter(f => specKeys.includes(f.key) && ['select','text'].includes(f.type))
    .map(f => {
      const options = ['暂不填写', ...(f.options || [])];
      const customPos = f.allowCustom ? options.push('手动填写') - 1 : -1;
      const pos = options.indexOf(input[f.key]);
      return { key:f.key, label:f.label, options, customPos, select:f.type === 'select',
        pos:pos>0 ? pos : input[f.key] && customPos>0 ? customPos : 0 };
    });
  const mode = template.identifierMode || model.identifierMode || 'imei';
  const labels = [];
  if (mode !== 'imei') labels.push({key:'serialNo',label:'序列号',hint:'借入时须登记序列号'});
  if (mode !== 'serial') {
    labels.push({key:'imei1',label:'IMEI 1',hint:mode === 'imei'?'15 位主卡串码':'选填，蜂窝网络版可登记'});
    labels.push({key:'imei2',label:'IMEI 2',hint:'选填，双卡设备请核对副卡'});
  }
  return {
    name:template.modelName || model.name, mode, labels, fields,
    values:{modelId:model.id,condition:'used',description:'',...input}
  };
}
function payload(editor) {
  const { mode, fields, values:v } = editor;
  const x = {modelId:v.modelId,condition:v.condition,description:v.description.trim()};
  if (mode !== 'imei') {
    x.serialNo = serialValue(v.serialNo);
    const issue = serialError(x.serialNo);
    if (issue) throw Error(issue);
  }
  for (const key of ['imei1','imei2']) {
    const code = imeiValue(v[key]);
    if (!code && (mode !== 'imei' || key !== 'imei1')) continue;
    if (!isImei(code)) throw Error('请核对 ' + (key === 'imei1' ? '主卡' : '副卡') + ' IMEI');
    x[key] = code;
  }
  if (x.imei2 && !x.imei1) throw Error('请先填写主卡 IMEI');
  if (x.imei1 && x.imei1 === x.imei2) throw Error('主副卡不能相同');
  for (const f of fields) if (v[f.key]?.trim()) x[f.key] = v[f.key].trim();
  return x;
}

const incoming = {
  onChooseModel() {
    if (!this.idle() || this.data.outgoing || this.data.items.length >= 50) return;
    this.picking = true;
    this.$go(ROUTES.TEMPLATES, {select:'1',from:'loan'});
  },
  async chooseModel(model, index = -1, copy = false) {
    if (!this.idle() || !model?.id) return;
    this.setData({busy:true,error:''});
    try {
      const form = await api.template.modelForm(model.id);
      if (!this.alive()) return;
      const values = index < 0 ? {} : {...this.devices[index]};
      if (copy) {
        for (const k of ['imei1','imei2','serialNo','description']) delete values[k];
      }
      this.openDevice(editDraft(model,form,values), copy ? -1 : index);
    } catch (error) {
      if (this.alive()) this.warn(error);
    } finally { if (this.__authOk && !this.disposed) this.setData({busy:false}); }
  },
  onSame(e) {
    if (this.data.items.length >= 50) return this.$toast('每单最多 50 台');
    const i = Number(e.currentTarget.dataset.index);
    return this.chooseModel({id:this.devices[i].modelId},i,true);
  },
  onEditDevice(e) {
    if (!this.idle() || this.data.outgoing || this.data.step !== 0) return;
    const i = Number(e.currentTarget.dataset.index);
    return this.chooseModel({id:this.devices[i].modelId},i);
  },
  openDevice(editor,index) {
    this.setData({editor,index,error:''});
    this.top();
    this.protect();
  },
  onCancelDevice() {
    if (!this.idle()) return;
    this.setData({editor:null,index:-1,error:''});
    this.protect();
  },
  onDeviceInput(e) {
    if (!this.idle()) return;
    const key = e.currentTarget.dataset.key;
    this.setData({['editor.values.' + key]:e.detail.value,error:''});
  },
  onCondition(e) {
    if (this.idle()) this.setData({'editor.values.condition':e.currentTarget.dataset.key});
  },
  onSpec(e) {
    if (!this.idle()) return;
    const i = Number(e.currentTarget.dataset.index), value = Number(e.detail.value);
    const field = this.data.editor.fields[i];
    this.setData({['editor.fields['+i+'].pos']:value,['editor.values.'+field.key]: value && value!==field.customPos ? field.options[value] : ''});
  },
  async onReadCode(e) {
    if (!this.idle()) return;
    const key = e.currentTarget.dataset.key;
    this.setData({scanning:true});
    try {
      const raw = await scan();
      if (!this.__authOk || this.disposed) return;
      const value = key === 'serialNo' ? serialValue(raw) : imeiValue(raw);
      const error = key === 'serialNo' ? serialError(value) : !isImei(value) ? '未识别到有效 IMEI' : '';
      if (error) throw Error(error);
      this.setData({['editor.values.'+key]:value,error:''});
    } catch (error) {
      if (this.alive() && !String(error.errMsg).includes('cancel')) this.warn(error);
    } finally { if (this.__authOk && !this.disposed) this.setData({scanning:false}); }
  },
  async onSaveDevice(e) {
    if (!this.idle() || !this.data.editor) return;
    const { index, editor } = this.data;
    const devices = this.devices.slice();
    this.setData({busy:true,error:''});
    try {
      const x = payload(editor);
      if (index < 0) devices.push(x); else devices[index] = x;
      const result = await api.loan.verify({type:'borrow_in',devices});
      if (!this.alive()) return;
      this.devices = devices;
      this.setData({items:result.list.map(device),editor:null,index:-1});
      if (e.currentTarget.dataset.repeat && devices.length < 50) {
        const next = {...x,description:''};
        for (const k of ['imei1','imei2','serialNo']) delete next[k];
        this.openDevice({...editor,values:next},-1);
        this.$toast('已核对，继续添加同型号');
      } else { this.top(); this.protect(); }
    } catch (error) { if (this.alive()) this.warn(error); }
    finally { if (this.__authOk && !this.disposed) this.setData({busy:false}); }
  }
};

module.exports = { incoming, editDraft, payload };
