const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { AGENT_STATUS } = require('../../../constants/status');
const { confirmSensitive } = require('../../../utils/confirm');
const { money, storeTime } = require('../../../utils/format');
const { shortNo } = require('../../../utils/agent-order');
const { adminList } = require('./admin-list');

const filters = Object.entries(AGENT_STATUS).map(([value, item]) => ({ value, label: item.label }));
const remarks = [
  '暂未通过，请核对联系方式',
  '暂未通过，请核对所在地区',
  '暂未通过，请核对姓名和资料',
  '暂未通过，请联系门店核实'
];
const titles = { review: '审核申请', settings: '默认加价上限', limit: '单独调整上限' };
const directory = adminList({
  filters, placeholder: '搜索姓名、地区、手机或编号',
  fetch: params => params.status === 'pending' ? api.adminAgent.applications(params) : api.adminAgent.agents(params),
  display: item => ({
    ...item, shortNo: shortNo(item.id), initial: Array.from(item.name || '代')[0],
    phoneTail: String(item.phone || '').slice(-4),
    phoneMasked: String(item.phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
    appliedText: storeTime(item.appliedAt), reviewedText: storeTime(item.reviewedAt),
    member: ['active', 'disabled'].includes(item.status)
  })
});

function cap(value) {
  const number = String(value ?? '').trim();
  return /^\d{1,9}(\.\d{1,2})?$/.test(number) && Number(number) <= 100000 ? number : null;
}

createPage({
  ...directory, requireStaff: true, permission: PERM.AGENT_REVIEW,
  data: {
    ...directory.data, statusMap: AGENT_STATUS, remarks,
    settings: null, settingsError: '', isOwner: false,
    saving: false, editor: null, unmasked: ''
  },
  onLoad(query = {}) {
    this.initList(query, 'pending');
    this.settingsId = 0;
    this.setData({ isOwner: this.data.user.role === 'boss' });
  },
  onHide() {
    directory.onHide.call(this);
    this.settingsId++;
    this.setData({ unmasked: '', ...(!this.data.saving ? { editor: null } : {}) });
  },
  reload() {
    this.setData({ unmasked: '' });
    return Promise.all([this.loadSettings(), this.load(true)]);
  },
  async loadSettings() {
    const id = ++this.settingsId;
    try {
      const settings = await api.adminAgent.settings();
      if (id === this.settingsId && this.__authOk) this.setData({ settings, settingsError: '' });
    } catch (error) {
      if (id === this.settingsId && this.__authOk) this.setData({ settings: null, settingsError: error.message || '上限读取失败' });
    }
  },
  onLoaded() { this.setData({ unmasked: '' }); },
  onPhone(e) {
    const row = this.row(e);
    if (!row?.phone || this.data.editor || this.data.saving || !this.__authOk) return;
    if (this.data.unmasked !== row.id) return this.setData({ unmasked: row.id });
    wx.makePhoneCall({ phoneNumber: row.phone });
  },
  onContactHide() { this.setData({ unmasked: '' }); },
  onOrders(e) {
    const row = this.row(e);
    if (row?.member) this.$go(ROUTES.AGENT_ORDERS_ADMIN, { agentId: row.id });
  },
  onLedger(e) {
    const row = this.row(e);
    if (row?.member) this.$go(ROUTES.AGENT_SETTLEMENT, { agentId: row.id });
  },
  onOpen(e) {
    if (!this.canLoad() || this.data.loading) return;
    const { mode } = e.currentTarget.dataset;
    const { settings, isOwner } = this.data;
    const row = mode === 'settings' ? null : this.row(e);
    if (mode === 'review') {
      if (row?.status !== 'pending') return;
    } else if (mode === 'limit') {
      if (!isOwner || !row?.member) return;
    } else if (mode !== 'settings' || !isOwner || !settings) return;
    this.setData({
      editor: {
        mode, row, title: titles[mode], custom: mode !== 'review', approve: true, reasonIndex: -1,
        value: String(mode === 'limit' ? row.markupMax : settings?.defaultMarkupMax ?? ''),
        settings, error: ''
      },
      notice: '', unmasked: ''
    });
  },
  patch(changes) {
    if (this.data.editor && !this.data.saving) this.setData({ editor: { ...this.data.editor, error: '', ...changes } });
  },
  onDecision(e) { this.patch({ approve: e.currentTarget.dataset.decision === 'yes' }); },
  onReason(e) { this.patch({ reasonIndex: Number(e.currentTarget.dataset.index) }); },
  onMode(e) {
    if (this.data.isOwner && this.data.editor?.mode === 'review') this.patch({ custom: e.currentTarget.dataset.mode === 'custom' });
  },
  onDraft(e) { this.patch({ value: e.detail.value }); },
  onClose() { if (!this.data.saving) this.setData({ editor: null }); },
  onToggle(e) {
    const row = this.row(e);
    if (!row?.member || this.data.saving || this.data.loading || this.data.editor) return;
    const disabled = row.status === 'active';
    return this.submit({
      title: disabled ? '停用代理资格' : '恢复代理资格',
      content: row.name + '（' + row.shortNo + '）' + (disabled
        ? '停用后不能再转发、邀请或接收新订单。既有的成交和收益记录保留。'
        : '将恢复使用代理中心和转发权限，已设置的加价上限保持不变。'),
      confirmText: disabled ? '停用' : '恢复'
    }, reason => api.adminAgent.updateAgent(row.id, { reason, version: row.version, status: disabled ? 'disabled' : 'active' }));
  },
  onSave() {
    const editor = this.data.editor;
    if (!editor || this.data.saving || !this.__authOk) return;
    const { mode, row, settings, custom, approve, reasonIndex } = editor;
    const person = row ? row.name + '（' + row.shortNo + '）' : '';
    if (mode === 'review' && !approve) {
      if (!remarks[reasonIndex]) return this.patch({ error: '请选择一条给申请人的反馈' });
      return this.submit({
        title: remarks[reasonIndex], confirmText: '退回申请',
        content: '退回 ' + person + ' 的申请。申请人会看到上方反馈，可以更正后重新申请。'
      }, remark => api.adminAgent.review(row.id, { approve: false, remark, version: row.version }));
    }
    if (this.data.privacy || (custom && !this.data.isOwner)) return;
    if (!custom && !settings) return this.patch({ error: '暂时无法读取默认上限，请刷新后重试' });
    const value = cap(custom ? editor.value : settings.defaultMarkupMax);
    if (value === null) return this.patch({ error: '请输入 0 至 100,000 元，最多两位小数' });
    const amount = '¥' + money(value, 2);
    if (mode === 'review') {
      return this.submit({
        title: '确认通过代理申请', confirmText: '通过申请',
        content: person + ' 获得转发和邀请权限。每台加价上限为 ' + amount + (custom ? '（单独设置）' : '（采用默认值）') + '。'
      }, remark => api.adminAgent.review(row.id, {
        approve: true, remark, version: row.version,
        ...(custom ? { markupMax: value } : { settingsVersion: settings.version })
      }));
    }
    const previous = mode === 'limit' ? row.markupMax : settings.defaultMarkupMax;
    if (Number(value) === Number(previous)) return this.patch({ error: '上限没有变化' });
    const change = '从 ¥' + money(previous, 2) + ' 调整为 ' + amount + '。';
    if (mode === 'settings') return this.submit({
      title: '调整默认加价上限', content: change + '只影响之后按默认值审核通过的代理。'
    }, reason => api.adminAgent.updateSettings({ defaultMarkupMax: value, version: settings.version, reason }));
    return this.submit({
      title: '调整代理加价上限', content: person + ' 的每台上限' + change + '超过上限的设备须重新调整才能再分享，已有成交不变。'
    }, reason => api.adminAgent.updateAgent(row.id, { markupMax: value, version: row.version, reason }));
  },
  async submit(options, action) {
    if (!this.__authOk || this.data.saving || !this.__visible) return;
    this.setData({ saving: true, notice: '' });
    try {
      const result = await confirmSensitive({ ...options, needReason: true });
      if (!result.confirmed || !this.__visible || !this.__authOk) return;
      await action(result.reason);
      if (!this.__authOk) return;
      this.setData({ editor: null });
      if (this.__visible) this.$toast('已保存', 'success');
      await this.reload();
    } catch (error) {
      if (!this.__authOk) return;
      const code = Number(error.code);
      if (this.data.editor && code === 400) {
        this.setData({ editor: { ...this.data.editor, error: error.message || '请核对填写内容' } });
        return;
      }
      const notice = !code || code >= 500 ? '未收到完整结果，请先核对最新状态。' : error.message || '资料已变化，请重新核对。';
      this.setData({ editor: null, notice });
      if (this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      await this.reload();
    } finally {
      if (this.__authOk) this.setData({ saving: false, ...(!this.__visible ? { editor: null } : {}) });
    }
  },
  swallow() {}
});
