const api = require('../../../api/index');
const pending = require('../../../utils/inbound-pending');
const { confirmSensitive } = require('../../../utils/confirm');
const { initialValues, validateValues } = require('../../../utils/template');
const { ROUTES, redirect } = require('../../../utils/router');
const drafts = require('./draft');
const { count, row, identity } = require('./identity');
const repeat = require('./repeat');
const { amount, channels } = require('./pricing');

function build(data) {
  const { form, rows, model, templateFields, templateVersion } = data;
  const common = {
    modelId: model.id, templateVersion, condition: form.condition,
    ...(form.supplierId && { supplierId: form.supplierId }), inspectionConfirmed: true,
    attributes: drafts.fieldValues(templateFields, data.attributes),
    ...(form.cost !== '' && { cost: form.cost }), retail: form.retail, wholesale: form.wholesale, agentBase: form.agentBase,
    flags: { ...form.flags }, customerDesc: form.customerDesc, peerDesc: form.peerDesc,
    internalNote: form.internalNote, publicImages: drafts.fileRefs(form.publicImages)
  };
  const units = rows.map(item => ({
    ...identity(item, data), ...(item.cost !== '' && { cost: item.cost }),
    ...(Object.keys(item.attributes).length && { attributes: drafts.fieldValues(data.rowFields, item.attributes) })
  }));
  if (data.batch) return { common, units };
  return { ...common, ...identity(rows[0], data), ...(count(data) > 1 && { quantity: count(data) }) };
}

function issueIn(data, stage) {
  if (!data.model) return { step: 0, message: '请先选择型号' };
  if (stage === 1 && data.supplierRequired && !data.form.supplierId) {
    return { step: 1, field: 'supplier', message: data.canSupplier ? '请选择有效供应商' : '该模板需要供应商，请从采购单验收入库' };
  }
  if (stage === 2) {
    if (data.quoting) return { step: 2, message: '正在获取建议价，请稍候' };
    if (data.quoteError) return { step: 2, message: data.quoteError };
    if (data.form.cost !== '' && !amount(data.form.cost)) return { step: 2, field: 'cost', message: '进价最多保留两位小数' };
  }
  for (let i = 0; i < data.rows.length; i++) {
    const item = data.rows[i];
    const prefix = data.batch ? '第 ' + (i + 1) + ' 台 · ' : '';
    if (stage === 1 || stage === 3) {
      const values = { ...data.attributes, ...item.attributes };
      for (const field of data.templateFields) {
        if ((field.type === 'image') !== (stage === 3)) continue;
        const message = validateValues([field], values);
        if (message) {
          const override = item.attributes[field.key] !== undefined;
          return { step: override ? 0 : stage, field: field.key, message: prefix + message,
            optional: !field.required, index: override ? i : null };
        }
      }
    } else if (stage === 2 && !amount(item.cost === '' ? data.form.cost : item.cost)) {
      const special = item.cost !== '';
      return { step: special ? 0 : 2, index: special ? i : null, field: 'cost', message: prefix + '请填写有效进价' };
    }
  }
  if (stage === 2) {
    for (const channel of channels) if (!amount(data.form[channel.key])) return {
      step: 2, field: channel.key, message: '请填写有效' + channel.label + '，最多两位小数'
    };
  }
  return null;
}

function methods() {
  return {
    readPending() {
      try {
        const receipt = pending.read(this.data.user);
        this.setData({ pending: receipt, pendingError: '' });
        return receipt;
      } catch (error) {
        this.setData({ pendingError: error.message || '请检查本机核对记录' });
        return null;
      }
    },
    showIssue(issue) {
      this.goStep(issue.step);
      this.setData({ problem: issue.message, parameterError: issue.field ? issue : null,
        ...(issue.optional && { optionalOpen: true }) });
      if (Number.isInteger(issue.index)) this.selectRow(issue.index, true);
    },
    async onNext() {
      if (this.locked() || !this.active() || this.data.verifying || this.uploadingFiles()) return;
      const { step, rows, checks, validCount } = this.data;
      if (step === 3) return this.onSubmit();
      if (!this.data.model && step === 0) {
        if (rows[this.data.activeIndex].imei1.trim()) return this.onIdentify();
        return this.onChooseModel();
      }
      const issue = issueIn(this.data, step);
      if (issue) return this.showIssue(issue);
      if (step === 0 && (!checks.length || validCount !== rows.length) && !(await this.onVerify())) return;
      if (this.active() && !this.locked() && this.data.step === step) this.goStep(step + 1);
    },
    async onSubmit() {
      if (!this.active() || this.locked() || this.data.verifying || this.uploadingFiles()) return;
      if (!this.data.mayReceive) return this.$toast('验收入库需要到货验收权限');
      for (const stage of [1,2,3]) {
        const issue = issueIn(this.data, stage);
        if (issue) return this.showIssue(issue);
      }
      const { user, model, form, batch, privacy } = this.data;
      const visibility = this.visibility;
      this.setData({ submitting: true, problem: '', parameterError: null });
      let record;
      try {
        // 以最终内容重新核验，移除附件地址并固定同一份待确认表单。
        const payload = build(this.data);
        const verified = await this.verifyRows(true);
        if (!verified || !this.active() || this.visibility !== visibility) return;
        if (!/^\d+\.\d{2}$/.test(verified.totalCost)) throw Error('总成本未核实，请重新核验');
        const publicNames = channels.filter(c => form.flags[c.flag]).map(c => c.audience);
        const result = await confirmSensitive({
          title: batch ? '确认批量入库' : verified.quantity > 1 ? '确认按数量入库' : '确认单台入库',
          content: [model.name + ' · ' + verified.quantity + ' 件',
            privacy ? '金额已遮挡' : '总成本 ¥' + verified.totalCost + ' · 零售价 ¥' + form.retail,
            publicNames.join('、') || '仅店内可见', '请确认已核验实机、机况和凭证。'].join('\n'),
          confirmText: '确认入库'
        });
        if (!result.confirmed || !this.active() || this.visibility !== visibility) return;
        record = pending.begin(user, batch, this.activeDraftSavedAt);
        this.submittedKey = record.requestKey;
        const receipt = await (batch ? api.inbound.createBatch : api.inbound.createUnit)({ ...payload, requestKey: record.requestKey });
        if (!pending.complete(receipt) || receipt.created !== verified.quantity) throw Error('未能确认入库回执');
        this.finishReceipt(record, receipt, user);
      } catch (error) {
        if (record && [400,401,403,404,409,410,413,422,429].includes(Number(error.code))) pending.finish(user, record);
        if (this.destroyed || this.data.accessBlocked) return;
        const unresolved = this.readPending();
        if (!unresolved) this.setData({
          problem: error.message || '入库未完成，请核对后再试', checks: [], validCount: 0
        });
      } finally { if (!this.destroyed) this.setData({ submitting: false }); }
    },
    async onReconcile() {
      if (!this.active() || this.data.submitting) return;
      const { user } = this.data;
      const receipt = this.readPending();
      if (!receipt) return;
      const visibility = this.visibility;
      this.setData({ submitting: true });
      try {
        const answer = await confirmSensitive({
          title: '核对入库结果', confirmText: '核对',
          content: '已入库会显示原批次。没有入库记录则结束原提交，迟到的请求也不会再入库。'
        });
        if (!answer.confirmed || !this.active() || visibility !== this.visibility ||
            pending.read(user)?.requestKey !== receipt.requestKey) return;
        const result = await api.inbound.reconcile({ kind: receipt.kind, requestKey: receipt.requestKey });
        if (result?.state === 'committed' && pending.complete(result)) this.finishReceipt(receipt, result, user);
        else if (result?.state === 'closed') {
          pending.finish(user, receipt);
          if (!this.destroyed && !this.data.accessBlocked) {
            this.readPending();
            this.setData({ problem: '本次未入库，原提交已结束。核实资料后可重新提交。' });
          }
        } else throw Error('核对结果不完整，请重试');
      } catch (error) {
        if (!this.destroyed) this.setData({ pendingError: error.message || '核对失败，请重试' });
      } finally { if (!this.destroyed) this.setData({ submitting: false }); }
    },
    finishReceipt(record, result, user) {
      const sameMode = this.data.batch === (record.kind === 'batch');
      const samePage = sameMode && record.requestKey === this.submittedKey;
      const ownKey = drafts.keyFor(user, record.kind === 'batch');
      if (record.draftAt && ownKey) {
        try {
          if (wx.getStorageSync(ownKey)?.savedAt === record.draftAt) wx.removeStorageSync(ownKey);
        } catch (_) { if (!this.destroyed) this.$toast('入库已成功，草稿未能清除'); }
      }
      const cleared = pending.finish(user, record);
      if (this.destroyed || this.data.accessBlocked) return;
      if (samePage) {
        this.rememberCommon();
        const { attributes, templateFields, form } = this.data;
        this.repeatAttributes = repeat.nextAttributes(templateFields, attributes);
        this.activeDraftSavedAt = 0;
        this.setDirty(false);
        this.updateRows([row()], 0, {
          step: 0, quantity: '1', batchNoSerial: false, batchReason: '', pasted: '', editingOverrides: false,
          attributes: { ...initialValues(templateFields), ...(form.supplierId && { supplier: attributes.supplier }) },
          form: { ...form, publicImages: [], internalNote: '', peerDesc: '', customerDesc: '' }
        });
      }
      this.refreshDraft();
      this.setData({
        pending: null, pendingError: '', problem: '',
        successResult: { created: result.created, id: result.ids[0], lotId: result.lotId || '',
          canRepeat: samePage, model: samePage ? this.data.model.name : '', cleared }
      });
      this.top();
    },
    onInventory() {
      const success = this.data.successResult;
      if (!success || !this.data.canView) return;
      if (success.created === 1) return this.$go(ROUTES.INVENTORY_DETAIL, { id: success.id });
      if (success.lotId) this.$go(ROUTES.INVENTORY, { lotId: success.lotId });
    },
    onLabel() {
      const success = this.data.successResult;
      if (success && this.data.canLabel && success.created === 1) this.$go(ROUTES.INVENTORY_LABEL, { id: success.id });
    },
    onRepeat() {
      if (!this.data.successResult?.canRepeat || !this.repeatAttributes || this.data.submitting) return;
      this.setData({ successResult: null, attributes: this.repeatAttributes, optionalOpen: false });
      this.repeatAttributes = null;
      this.readPending();
      this.edited();
    },
    onDone() {
      if (this.data.successResult?.canRepeat) return redirect(this.data.batch ? ROUTES.INBOUND_BATCH : ROUTES.INBOUND);
      this.setData({ successResult: null });
      this.readPending();
    }
  };
}
module.exports = { methods, issueIn, build };
