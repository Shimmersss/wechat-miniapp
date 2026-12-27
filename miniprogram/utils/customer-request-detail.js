const api = require('../api/index');
const { LABELS } = require('../constants/customer-requests');
const { ROUTES } = require('./router');
const { confirmSensitive } = require('./confirm');
const { storeTime } = require('./format');
const { validId } = require('./contact-receipt');
const { display, lifecycle, actions } = require('./customer-request');

let sequence = 0;
const key = () => 'follow_' + Date.now() + '_' + ++sequence + '_' + Math.random().toString(36).slice(2);
const reset = {
  detail: null, primary: null, others: [], pending: null, undo: null, phoneOpen: false,
  notes: [], notesPage: 0, notesTotal: 0, notesError: '', notesLoading: false,
  noteOpen: false, draft: '', saving: false, problem: '', notice: '', error: '', coverError: false
};

function description(detail, internal) {
  if (detail.saleRecorded) {
    const progress = detail.saleProgress;
    if (progress && progress.state !== 'sold') {
      const scope = detail.unit ? '仅显示这台设备的售后进度。' : '这里显示本次到店订单的售后进度。';
      if (internal) return scope + (detail.salesOrderId ? '可在关联销售单中核对收退款。' : '收退款明细请向经办人确认。');
      return scope + '如有退款，请核对实际到账。';
    }
    return internal ? '已经关联销售单，不能再次开单。' : '门店已登记成交，可凭销售小票核对收款明细。';
  }
  if (detail.status === 'cancelled') return '本次' + detail.kindLabel + '已取消。';
  if (detail.status === 'closed') return '这次跟进已结束。';
  if (detail.hint) return detail.hint;
  if (detail.lockText) return '设备保留至 ' + detail.lockText + '，到期未成交将自动释放。';
  if (internal && detail.canStartSale && detail.pickAtCounter && (detail.kind !== 'appointment' || detail.status === 'confirmed'))
    return '顾客未指定设备，到店后可扫码或选库存开单。成交会自动结束跟进。';
  if (detail.kind === 'appointment') {
    if (detail.status === 'completed') return '本次到店预约已完成。';
    if (detail.status === 'confirmed') return '到店时间已确认，请以双方约定为准。';
    return internal ? '请与顾客核实到店时间，预约不锁定设备和价格。' : '当前为预约意向，等门店确认后再到店。';
  }
  if (detail.status === 'contacted') return internal ? '可补充跟进情况，或在本次服务完成后结束跟进。' : '门店已记录本次联系，后续进度会在这里更新。';
  return internal ? '联系顾客后可标记进度，并留下跟进备注。' : '门店将通过预留的手机号联系你。';
}

function milestones(progress) {
  if (!progress) return [];
  const summary = (key, at, count, label) => !count ? null : {
    id: key, label, actor: '门店登记', time: storeTime(at), stamp: Date.parse(at),
    note: count > 1 ? '共 ' + count + ' 次，显示最近一次' : ''
  };
  return [
    summary('return', progress.returnedAt, progress.returns, progress.state === 'partial_return' ? '已办理部分退货' : '已办理退货'),
    summary('adjustment', progress.adjustedAt, progress.adjustments, '已办理差价退款')
  ].filter(Boolean).sort((a, b) => b.stamp - a.stamp);
}

function record(row, internal) {
  const item = display(row, internal);
  const timeline = (row.timeline || []).map((entry, index) => ({
    id: entry.id, label: index ? LABELS[entry.status] : '已提交' + item.kindLabel,
    actor: internal ? entry.actor === '门店' ? entry.operator || '门店员工' : '顾客' : entry.actor,
    time: storeTime(entry.time), note: entry.note || ''
  })).reverse();
  if (row.saleRecorded && timeline.length) timeline[0].label = '已登记成交';
  return {
    ...item, description: description(item, internal), timeline: milestones(row.saleProgress).concat(timeline),
    phoneMasked: String(item.phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
    images: item.unit?.images || []
  };
}

function actionText(value, detail, internal) {
  if (!internal) return detail.kind === 'appointment' ? '取消预约' : detail.kind === 'order' ? '取消订单' : '取消咨询';
  if (value === 'completed' && detail.canStartSale) return '仅登记到店';
  return value === 'cancelled' && detail.kind === 'appointment' ? '取消预约' : actions[value];
}

function detailPage(internal) {
  return {
    ...lifecycle(internal),
    data: { ...reset, internal, dark: false, id: '', loading: true },
    onLoad(query = {}) {
      this.startIdentity();
      this.noteRevision = 0;
      this.setData({ id: query.id || '' });
    },
    cleanup() {
      this.noteRevision++;
      clearTimeout(this.undoTimer);
      clearTimeout(this.phoneTimer);
      if (this.__authOk) this.setData({ phoneOpen: false, undo: null, notesLoading: false });
    },
    resetAccount() { this.setData({ ...reset, error: '账号已变化，请重新读取记录', loading: false }); },
    reload() {
      if (!validId(this.data.id)) {
        this.setData({ error: '记录编号无效，请从列表重新打开', loading: false });
        return Promise.resolve();
      }
      return Promise.all([this.load(), internal ? this.loadNotes(true) : null]);
    },
    async load() {
      if (!validId(this.data.id) || this.data.pending) return;
      const revision = ++this.revision;
      this.setData({ loading: true, error: '' });
      try {
        const row = await (internal ? api.customerRequest.detail(this.data.id) : api.shop.request(this.data.id));
        if (revision !== this.revision || !this.__authOk) return;
        const detail = record(row, internal);
        const choices = (internal ? detail.actions || [] : []).filter(value => actions[value])
          .map(value => ({ value, label: actionText(value, detail, true) }));
        const primary = choices.find(choice => ['contacted', 'confirmed', 'completed'].includes(choice.value)) || null;
        this.setData({
          detail, primary, others: choices.filter(choice => choice !== primary), coverError: false,
          cancelText: actionText('cancelled', detail, false),
          undo: this.data.undo?.version === detail.version ? this.data.undo : null
        });
        this.nextRefresh([row], row.serverTime);
      } catch (error) {
        if (revision === this.revision && this.__authOk)
          this.setData({ error: error.message || '暂时无法读取，请稍后再试', detail: null, primary: null, others: [], undo: null });
      } finally { if (revision === this.revision && this.__authOk) this.setData({ loading: false }); }
    },
    onRetryRead() { if (!this.data.pending && !this.data.saving) return this.reload(); },
    onPhotoError() { this.setData({ coverError: true }); },
    onPreview() {
      const urls = this.data.detail?.images;
      if (this.__authOk && urls?.length) wx.previewImage({ urls, current: urls[0] });
    },
    onReveal() {
      if (!this.__authOk || !this.__visible || !this.data.detail?.phone) return;
      clearTimeout(this.phoneTimer);
      const phoneOpen = !this.data.phoneOpen;
      this.setData({ phoneOpen });
      if (phoneOpen) this.phoneTimer = setTimeout(() => {
        if (this.__authOk && this.__visible) this.setData({ phoneOpen: false });
      }, 30000);
    },
    onCall() {
      if (internal && this.__authOk && this.__visible && this.data.detail?.phone)
        wx.makePhoneCall({ phoneNumber: this.data.detail.phone });
    },
    async loadNotes(resetPage) {
      if (!internal || !validId(this.data.id) || !this.__authOk) return;
      const id = ++this.noteRevision;
      const page = resetPage ? 1 : this.data.notesPage + 1;
      this.setData({ notesLoading: true, notesError: '' });
      try {
        const result = await api.customerRequest.notes(this.data.id, { page, pageSize: 5 });
        if (id !== this.noteRevision || !this.__authOk) return;
        const previous = resetPage ? [] : this.data.notes;
        const seen = new Set(previous.map(note => note.id));
        const notes = previous.concat(result.list.filter(note => !seen.has(note.id)).map(note => ({
          ...note, time: storeTime(note.time)
        })));
        this.setData({ notes, notesPage: page, notesTotal: result.total });
      } catch (error) {
        if (id === this.noteRevision && this.__authOk)
          this.setData({ notesError: error.message || '无法加载跟进备注', ...(resetPage ? { notes: [], notesPage: 0, notesTotal: 0 } : {}) });
      } finally { if (id === this.noteRevision && this.__authOk) this.setData({ notesLoading: false }); }
    },
    onOlderNotes() {
      if (this.data.notesLoading) return;
      if (this.data.notesError || this.data.notes.length < this.data.notesTotal) return this.loadNotes(!this.data.notesPage);
    },
    onNote() {
      if (!internal || !this.available()) return;
      const noteOpen = !this.data.noteOpen;
      this.setData({ noteOpen, problem: '' }, () => {
        if (noteOpen) wx.pageScrollTo({ selector: '#follow-note', duration: 180 });
      });
    },
    onDraft(e) {
      if (internal && this.data.noteOpen && !this.data.saving && !this.data.pending)
        this.setData({ draft: e.detail.value, problem: '' });
    },
    available() {
      return this.__authOk && this.__visible && this.data.detail && !this.data.loading && !this.data.pending && !this.data.saving;
    },
    onAddNote() {
      if (!internal || !this.available() || !this.data.noteOpen) return;
      const content = this.data.draft.trim();
      if (!content || content.length > 1000) return this.setData({ problem: '请输入 1 到 1000 字的跟进情况' });
      wx.hideKeyboard();
      this.setData({ pending: { type: 'note', body: { content, version: this.data.detail.version, requestKey: key() } } });
      return this.onRetry();
    },
    async onChange(e) {
      if (!this.available() || this.data.noteOpen) return;
      const detail = this.data.detail;
      const status = internal ? e.currentTarget.dataset.value : 'cancelled';
      if (internal ? !actions[status] || !detail.actions?.includes(status) : !detail.canCancel) return;
      const reversible = internal && detail.kind === 'consult' && detail.status === 'new' && status === 'contacted';
      const identity = this.identity;
      let reason = '跟进状态变更';
      if (!reversible) {
        const release = detail.lockText && ['closed', 'cancelled'].includes(status);
        const target = detail.kind === 'appointment' ? detail.date + ' ' + detail.slot : detail.title;
        this.setData({ saving: true });
        const result = await confirmSensitive({
          title: status === 'confirmed' ? '确认本次预约' : '确认' + actionText(status, detail, internal), needReason: true,
          content: target + '。' + (release ? '确认后将立即释放保留的设备。'
            : internal && detail.canStartSale && ['completed', 'closed'].includes(status)
              ? '这将结束跟进。若顾客要购买，请取消并从本页开单，成交后会自动更新进度。' : internal
            ? '顾客可查看本次进度更新，跟进备注仅门店可见。' : '取消后会保留这条记录。')
        });
        if (identity !== this.identity || !this.__authOk) return;
        this.setData({ saving: false });
        if (!result.confirmed || !this.available() || this.data.detail.version !== detail.version) return;
        reason = result.reason;
      }
      clearTimeout(this.undoTimer);
      this.setData({ undo: null, pending: {
        type: 'state', reversible, body: { requestKey: key(), version: detail.version, ...(internal ? { status } : {}), reason }
      } });
      return this.onRetry();
    },
    onUndo() {
      if (!internal || !this.available() || !this.data.undo) return;
      clearTimeout(this.undoTimer);
      const { version, undoOf } = this.data.undo;
      this.setData({ undo: null, pending: {
        type: 'state', body: { version, status: 'new', requestKey: key(), undoOf, reason: '撤销跟进状态变更' }
      } });
      return this.onRetry();
    },
    async onRetry() {
      if (!this.__visible || !this.__authOk || this.data.saving || !this.data.pending) return;
      const identity = this.identity;
      const { id, pending } = this.data;
      const adding = pending.type === 'note';
      const send = adding ? api.customerRequest.addNote : internal ? api.customerRequest.updateStatus : api.shop.cancelRequest;
      this.setData({ saving: true, notice: '', problem: '' });
      try {
        const result = await send(id, pending.body);
        if (!this.__authOk || this.identity !== identity) return;
        if (adding ? !validId(result?.id) : result?.id !== id || !result.version) throw Error('未收到完整回执');
        this.setData({ pending: null });
        if (adding) {
          this.setData({ draft: '', noteOpen: false });
          await this.loadNotes(true);
          if (this.__visible && this.__authOk) this.$toast('已记下', 'success');
          return;
        }
        await this.load();
        if (!this.__authOk || this.identity !== identity || !this.__visible) return;
        this.top();
        if (pending.reversible && result.status === 'contacted' && this.data.detail?.version === result.version) {
          this.setData({ undo: { version: result.version, undoOf: pending.body.requestKey } });
          this.undoTimer = setTimeout(() => {
            if (this.__authOk && this.identity === identity) this.setData({ undo: null });
          }, 5000);
        }
      } catch (error) {
        if (!this.__authOk || this.identity !== identity) return;
        const code = Number(error.code);
        if (code >= 400 && code < 500 && code !== 408) {
          this.setData({ pending: null, notice: error.message || '这条记录已变化，请重新核对' });
          if (code === 409 || code === 404) await this.reload();
        } else this.setData({ notice: '未收到完整回执。只会按原编号重试这一次操作。' });
        this.top();
      } finally {
        if (this.__authOk && identity === this.identity) this.setData({ saving: false });
      }
    },
    onSale() {
      if (internal && this.available() && this.data.detail.canStartSale)
        return this.$go(ROUTES.POS, { customerRequestId: this.data.id });
    },
    onOrder() {
      if (internal && this.available() && this.data.detail.salesOrderId)
        return this.$go(ROUTES.SALES_DETAIL, { id: this.data.detail.salesOrderId });
    }
  };
}
module.exports = { detailPage, record };
