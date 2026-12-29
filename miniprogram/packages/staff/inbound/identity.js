const { scanImei, scanSerial, imeiValue, serialValue } = require('../../../utils/scan');
const { isImei, serialError, normalizeSerial } = require('../../../utils/validate');
const { QUANTITY_LIMIT } = require('../../../constants/status');
const { confirmSensitive } = require('../../../utils/confirm');
const api = require('../../../api/index');

let sequence = 0;
function blankCodes() {
  return { imei1: '', imei2: '', serialNo: '', noSerial: false, noSerialReason: '' };
}
function row(values) {
  return { ...blankCodes(), attributes: {}, cost: '', ...values, key: 'unit_' + ++sequence };
}
function identity(item, data) {
  const imei1 = String(item.imei1 || '').trim();
  if (data.identifierMode === 'imei') return { imei1, imei2: String(item.imei2 || '').trim() };
  const serialNo = item.noSerial || data.batchNoSerial ? '' : normalizeSerial(item.serialNo);
  const imei = data.identifierMode === 'serial_imei' ? imei1 : '';
  const noSerialReason = String(data.batchNoSerial ? data.batchReason : item.noSerialReason).trim();
  return {
    ...(serialNo ? { serialNo } : {}), ...(imei ? { imei1: imei } : {}),
    ...(!serialNo && !imei ? { noSerialReason } : {})
  };
}
function quantityAllowed(data) {
  return !data.batch && data.identifierMode !== 'imei' && data.rows[0].noSerial &&
    (data.identifierMode !== 'serial_imei' || !data.rows[0].imei1.trim());
}
function count(data) {
  return data.batch ? data.rows.length : quantityAllowed(data) ? Number(data.quantity) || 0 : 1;
}
function describe(item, data) {
  const codes = identity(item, data);
  const code = codes.serialNo || codes.imei1;
  const parts = [];
  if (code) parts.push((codes.serialNo ? 'SN' : 'IMEI') + ' · ' + code.slice(code.length > 5 ? -4 : -2));
  if (codes.serialNo && codes.imei1) parts.push('双码');
  if (codes.imei2) parts.push('双卡');
  if (codes.noSerialReason) parts.push('无串码');
  const changes = Object.keys(item.attributes).length + (item.cost !== '' ? 1 : 0);
  return { key: item.key, text: parts.join('  ') || '待录入', changes };
}
function empty(item) {
  return !item.imei1 && !item.imei2 && !item.serialNo && !item.noSerial && !item.noSerialReason &&
    !Object.keys(item.attributes).length && item.cost === '';
}

// 每行至多两个编码，忽略空行但不能悄悄丢弃某台设备。具体占用与匹配交给服务端。
function parseLines(text, mode) {
  const entries = [];
  String(text || '').replace(/\r\n?/g, '\n').split('\n').forEach((raw, index) => {
    if (!raw.trim()) return;
    const values = raw.trim().replace(/(IMEI[12]?|S\/?N)\s*[:：]\s*/gi, '$1:').split(/[\s,，;；]+/);
    const pos = '第 ' + (index + 1) + ' 行';
    if (values.length > (mode === 'serial' ? 1 : 2)) throw Error(pos + '的串码数量过多');
    if (mode === 'imei') {
      const [imei1, imei2 = ''] = values.map(imeiValue);
      if (!isImei(imei1) || (imei2 && !isImei(imei2))) throw Error(pos + '的 IMEI 校验未通过');
      entries.push(row({ imei1, imei2 }));
    } else {
      if (mode === 'serial_imei' && values.length === 1 && isImei(imeiValue(values[0]))) {
        entries.push(row({ imei1: imeiValue(values[0]) }));
        return;
      }
      const serialNo = serialValue(values[0]);
      const imei1 = values[1] ? imeiValue(values[1]) : '';
      if (serialError(serialNo)) throw Error(pos + '的' + serialError(serialNo));
      if (imei1 && !isImei(imei1)) throw Error(pos + '的 IMEI 校验未通过');
      entries.push(row({ serialNo, imei1 }));
    }
  });
  if (!entries.length) throw Error('每台设备占一行，请填写串码');
  return entries;
}

function methods() {
  return {
    updateRows(rows, activeIndex, extra = {}, keepCheck = false) {
      const data = { ...this.data, ...extra, rows };
      const index = Math.max(0, Math.min(rows.length - 1, activeIndex));
      const cards = rows.map(item => describe(item, data));
      if (!keepCheck) this.identityRevision++;
      this.setData({
        rows, cards, activeIndex: index, quantityAllowed: quantityAllowed(data), itemCount: count(data),
        overrides: cards.filter(c => c.changes > 0).length, activeOverrides: cards[index].changes,
        ...(!keepCheck && { checks: [], validCount: 0, verifyError: '', verifying: false, identification: null }),
        ...extra
      });
    },
    changeCurrent(patch, keepCheck = false) {
      const { rows, activeIndex } = this.data;
      // 扫码枪逐字输入时只发送当前行的增量，百台清单不能跟着每个字符重绘。
      const current = { ...rows[activeIndex], ...patch };
      const card = describe(current, this.data);
      const previous = this.data.cards[activeIndex];
      const changes = {};
      for (const [key,value] of Object.entries(patch)) changes['rows[' + activeIndex + '].' + key] = value;
      if (previous.text !== card.text || previous.changes !== card.changes) {
        changes['cards[' + activeIndex + ']'] = card;
        changes.activeOverrides = card.changes;
        changes.overrides = this.data.overrides + Number(!!card.changes) - Number(!!previous.changes);
      }
      if (!keepCheck) {
        this.identityRevision++;
        if (this.data.checks.length || this.data.verifying || this.data.verifyError || this.data.identification) {
          Object.assign(changes, { checks: [], validCount: 0, verifying: false, verifyError: '', identification: null });
        }
        if (!this.data.batch) {
          const data = { ...this.data, rows: [current] };
          changes.quantityAllowed = quantityAllowed(data);
          changes.itemCount = count(data);
        }
      }
      this.setData(changes);
      this.edited();
    },
    onRowInput(e) {
      if (this.locked()) return;
      const field = e.currentTarget.dataset.field;
      this.changeCurrent({ [field]: e.detail.value }, field === 'cost');
    },
    onRowAttribute(e) {
      if (this.locked()) return;
      const attrs = { ...this.data.rows[this.data.activeIndex].attributes };
      if (e.detail.value === '') delete attrs[e.detail.key];
      else attrs[e.detail.key] = e.detail.value;
      this.changeCurrent({ attributes: attrs }, true);
    },
    onResetOverrides() {
      if (!this.locked()) this.changeCurrent({ attributes: {}, cost: '' }, true);
    },
    onOverride() { if (!this.locked()) this.setData({ editingOverrides: !this.data.editingOverrides }); },
    onNoSerialChange(e) {
      if (!this.locked()) this.changeCurrent({ noSerial: e.detail.value });
    },
    onBatchNoSerial(e) {
      if (this.locked()) return;
      const { rows, activeIndex } = this.data;
      if (e.detail.value && rows.some(r => r.serialNo.trim())) {
        this.updateRows(rows, activeIndex, { batchNoSerial: false });
        return this.$toast('已有序列号，请先逐台核对');
      }
      this.updateRows(rows, activeIndex, { batchNoSerial: e.detail.value });
      this.edited();
    },
    onReason(e) {
      if (this.locked()) return;
      const { batchNoSerial, rows, activeIndex } = this.data;
      const value = e.currentTarget.dataset.value || e.detail.value;
      if (!batchNoSerial) return this.changeCurrent({ noSerialReason: value });
      this.updateRows(rows, activeIndex, { batchReason: value });
      this.edited();
    },
    onQuantity(e) {
      if (this.locked()) return;
      const direction = Number(e.currentTarget.dataset.delta || 0);
      const quantity = direction ? String(Math.min(QUANTITY_LIMIT, Math.max(1, Number(this.data.quantity) + direction))) :
        String(e.detail.value || '').replace(/\D/g, '').slice(0, 3);
      this.updateRows(this.data.rows, 0, { quantity });
      this.edited();
    },
    onSelectRow(e) {
      if (this.locked()) return;
      this.selectRow(Number(e.currentTarget.dataset.index));
    },
    selectRow(index, override = false) {
      if (!this.data.rows[index]) return;
      this.setData({ activeIndex: index, editingOverrides: override, activeOverrides: this.data.cards[index].changes,
        identification: null }, () => wx.pageScrollTo({ selector: '#active-device', duration: 160 }));
    },
    onNextIssue() {
      const { checks, activeIndex } = this.data;
      const next = checks.find(x => !x.valid && x.index > activeIndex) || checks.find(x => !x.valid);
      if (next) this.selectRow(next.index);
    },
    onAddRow() {
      if (this.locked() || !this.data.batch) return;
      const rows = this.data.rows;
      if (rows.length >= QUANTITY_LIMIT) return this.$toast('每批最多 100 台');
      if (empty(rows[rows.length - 1]) && !this.data.batchNoSerial) return this.selectRow(rows.length - 1);
      this.updateRows(rows.concat(row()), rows.length);
      this.selectRow(rows.length);
      this.edited();
    },
    async onRemoveRow() {
      if (this.locked() || this.data.rows.length < 2) return;
      const { rows, activeIndex } = this.data;
      const rev = this.identityRevision;
      if (!empty(rows[activeIndex]) && !(await confirmSensitive({
        title: '移除第 ' + (activeIndex + 1) + ' 台', content: '串码与逐台填写的差异将一起移除。', confirmText: '移除'
      })).confirmed) return;
      if (!this.active() || this.locked() || rev !== this.identityRevision) return;
      this.updateRows(rows.filter((_, i) => i !== activeIndex), activeIndex, { editingOverrides: false });
      this.edited();
    },
    onPaste() {
      if (this.locked() || !this.data.batch || this.data.batchNoSerial) return;
      this.setData({ pasting: true, pasteError: '' });
    },
    onPasteInput(e) { this.setData({ pasted: e.detail.value, pasteError: '' }); },
    onClosePaste() { this.setData({ pasting: false }); },
    onApplyPaste() {
      if (this.locked() || !this.data.pasting) return;
      try {
        const additions = parseLines(this.data.pasted, this.data.identifierMode);
        const rows = this.data.rows.filter(item => !empty(item));
        if (rows.length + additions.length > QUANTITY_LIMIT) throw Error('合计超过 100 台，请分批录入');
        this.updateRows(rows.concat(additions), rows.length, { pasted: '', pasting: false, editingOverrides: false });
        this.edited();
        if (this.data.model) return this.onVerify();
      } catch (error) { this.setData({ pasteError: error.message }); }
    },
    async onScan(e) {
      if (this.locked() || this.scanning) return;
      const rev = this.identityRevision;
      const { identifierMode, batchNoSerial, rows, batch, activeIndex } = this.data;
      const { field, append } = e?.currentTarget?.dataset || {};
      const target = field || (identifierMode === 'imei' || batchNoSerial ? 'imei1' : 'serialNo');
      if (identifierMode === 'serial' && batchNoSerial) return;
      const serial = target === 'serialNo';
      this.scanning = true;
      try {
        const scanned = await (serial ? scanSerial() : scanImei());
        if (this.destroyed || this.data.accessBlocked || rev !== this.identityRevision || this.locked()) return;
        const value = serial ? scanned.serialNo : scanned.imei;
        if (serial ? serialError(value) : !scanned.valid) return this.$toast(serial ? serialError(value) : '请只扫描一条有效 IMEI');
        let index = activeIndex;
        if (batch && append) {
          index = rows.findIndex(empty);
          if (index < 0) index = rows.length;
        }
        if (index >= QUANTITY_LIMIT) return this.$toast('每批最多 100 台');
        const duplicate = rows.findIndex((r, i) => i !== index &&
          (serial ? !r.noSerial && normalizeSerial(r.serialNo) === value : [r.imei1, r.imei2].includes(value)));
        if (duplicate >= 0) {
          this.selectRow(duplicate);
          return this.$toast('与第 ' + (duplicate + 1) + ' 台重复，未添加');
        }
        const result = rows.slice();
        result[index] = { ...(rows[index] || row()), [target]: value, ...(serial && { noSerial: false }) };
        if (identifierMode === 'imei' && result[index].imei1 && result[index].imei1 === result[index].imei2) {
          return this.$toast('主副卡的 IMEI 不可相同');
        }
        this.updateRows(result, index, { editingOverrides: false });
        this.edited();
        if (!this.data.model && !serial) return this.onIdentify();
        if (this.data.model && !batch) return this.onVerify();
      } catch (error) {
        if (!this.destroyed && !String(error.errMsg || '').includes('cancel')) this.$toast('扫码未完成，可手动输入');
      } finally { this.scanning = false; }
    },
    async onIdentify() {
      if (this.locked() || this.data.identifying) return;
      const imei = this.data.rows[this.data.activeIndex].imei1.trim();
      if (!isImei(imei)) return this.$toast('请输入 15 位有效 IMEI');
      const rev = this.identityRevision, index = this.data.activeIndex;
      this.setData({ identifying: true });
      try {
        const result = await api.inbound.identifyModel({ imei });
        if (this.destroyed || this.data.accessBlocked || rev !== this.identityRevision || index !== this.data.activeIndex) return;
        const model = result.model || result.candidate?.model;
        this.setData({ identification: { model: model || null, verified: !!result.matched, message: result.message } });
      } catch (error) {
        if (!this.destroyed && rev === this.identityRevision) this.$toast(error.message || '识别失败，可直接选择型号');
      } finally { if (!this.destroyed) this.setData({ identifying: false }); }
    },
    onUseModel() {
      if (this.data.identification?.model && !this.locked()) return this.selectModel(this.data.identification.model);
    },
    async verifyRows(withCost = false) {
      const { rows, model, templateVersion, form } = this.data;
      if (!model) throw Error('请先选择型号');
      const quantity = count(this.data);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > QUANTITY_LIMIT) throw Error('入库数量应为 1～100 的整数');
      const units = rows.map(item => ({
        ...identity(item, this.data), ...(withCost && { cost: item.cost === '' ? form.cost : item.cost })
      }));
      const rev = ++this.identityRevision;
      this.setData({ verifying: true, verifyError: '' });
      try {
        const result = await api.inbound.verify({ modelId: model.id, templateVersion, units,
          ...(!this.data.batch && { quantity }) });
        if (this.destroyed || this.data.accessBlocked || rev !== this.identityRevision) return null;
        if (result?.list?.length !== units.length || result.quantity !== quantity ||
            result.list.some((v, index) => v.index !== index || typeof v.valid !== 'boolean') ||
            result.validCount !== result.list.filter(v => v.valid).length) throw Error('核验结果不完整，请重试');
        this.setData({ checks: result.list, validCount: result.validCount });
        if (result.validCount !== rows.length) {
          const mistake = result.list.find(x => !x.valid);
          this.goStep(0);
          this.selectRow(mistake.index);
          return null;
        }
        return result;
      } catch (error) {
        if (rev === this.identityRevision && !this.destroyed) {
          this.setData({ checks: [], validCount: 0, verifyError: error.message || '核验失败，请重试' });
          throw error;
        }
        return null;
      } finally { if (!this.destroyed && rev === this.identityRevision) this.setData({ verifying: false }); }
    },
    async onVerify() {
      if (this.locked() || this.data.verifying) return false;
      try { return !!(await this.verifyRows()); }
      catch (error) { this.$toast(error.message); return false; }
    }
  };
}

module.exports = { methods, row, blankCodes, identity, count, parseLines, describe };
