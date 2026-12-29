const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const auth = require('../../../utils/auth');
const theme = require('../../../utils/theme');
const { isStaff } = require('../../../utils/permission');
const { openAgentCenter, applicationState } = require('../../../utils/agent-entry');
const { parseScene } = require('../../../utils/channel');
const { ROUTES } = require('../../../utils/router');
const { storeTime } = require('../../../utils/format');
const { staffEntry } = require('../../../utils/account');
const { isPhone, firstError, showFieldError } = require('../../../utils/validate');

const blank = () => ({ name: '', phone: '', region: [], inviteCode: '' });
const editable = status => status === 'none' || status === 'rejected';
const validCode = code => /^[A-Z0-9]{8}$/.test(code);
const normalize = code => String(code || '').trim().toUpperCase();
const fields = ['name', 'phone', 'inviteCode'];

function fromRecord(me) {
  const region = String(me.region || '').trim().split(/\s+/);
  return {
    name: me.name || '', phone: me.phone || '', region: region.length === 3 ? region : [],
    inviteCode: normalize(me.inviterCode)
  };
}

createPage({
  data: {
    form: blank(), agreed: false, state: null, errors: {}, loading: true, saving: false, error: '',
    formError: '', inviteError: '', linked: false, editable: false, dark: false, checkingAgent: false,
    details: [], stage: 0, stages: ['填写资料', '门店审核', '开始转发'],
    terms: [
      { title: '选机与定价', text: '只可转发门店开放的设备。你可以在每台固定上限内加价，成交后加价部分归你。' },
      { title: '订单与收益', text: '顾客下单会暂时锁定设备。门店确认收款后，按单记录收益并线下转账。' },
      { title: '退货与邀请', text: '退货会冲回对应收益，已转账的金额从后续收益中抵扣。邀请只记录直属关系。' }
    ]
  },
  onLoad(query = {}) {
    this.revision = 0;
    this.shareId = query.s || parseScene(query.scene).s || '';
    this.legacyCode = normalize(query.inviteCode);
    this.accountId = auth.getCachedUser()?.id;
  },
  onShow() {
    this.setData({ dark: theme.get() === 'dark' });
    if (!this.data.saving) return this.load();
  },
  onUnload() { this.revision++; },
  onPullDownRefresh() { return this.load().finally(() => wx.stopPullDownRefresh()); },
  onUserChanged(user) {
    if (user?.id === this.accountId && !isStaff(user)) return;
    if (!this.accountId && user && this.establishing) {
      this.accountId = user.id;
      return;
    }
    this.revision++;
    this.accountId = user?.id;
    this.dirty = this.codeEdited = this.establishing = false;
    this.setData({
      form: blank(), agreed: false, errors: {}, details: [], state: null, stage: 0, linked: false,
      editable: false, loading: false, saving: false, error: '登录身份已改变，请重新核对申请进度',
      inviteError: '', formError: ''
    });
  },
  current(revision) {
    return revision === this.revision && this.__authOk && this.accountId === auth.getCachedUser()?.id;
  },
  showState(me, extra = {}) {
    if (!['active', 'pending', 'rejected', 'disabled', 'staff', 'none'].includes(me?.status))
      throw Error('无法确认当前代理资格，请重新核对');
    const state = applicationState(me, this.data.privacy);
    const details = [
      ['姓名或昵称', me.name], ['所在地区', me.region],
      ['联系电话', isPhone(me.phone) ? me.phone.slice(0, 3) + '****' + me.phone.slice(-4) : ''],
      ['邀请人', me.inviterName], ['申请时间', storeTime(me.appliedAt)]
    ].filter(item => item[1]).map(([label, value]) => ({ label, value }));
    const stage = state.status === 'active' ? 2 : state.status === 'pending' ? 1 : 0;
    this.setData({
      state, stage, editable: editable(state.status), error: '', errors: {}, formError: '', loading: false, details,
      ...(!editable(state.status) ? { form: blank(), agreed: false, linked: false, inviteError: '' } : {}), ...extra
    });
  },
  async load() {
    if (this.data.saving) return;
    const revision = ++this.revision;
    this.setData({ loading: true, error: '', formError: '' });
    try {
      this.establishing = true;
      await auth.ensureWechatSession();
      if (!this.current(revision)) return;
      this.establishing = false;
      const user = auth.getCachedUser();
      if (!user) throw Error('请先登录后再申请');
      if (isStaff(user)) return this.showState({ status: 'staff' });
      const me = await api.agent.me();
      if (!this.current(revision)) return;
      if (!editable(me.status)) return this.showState(me);
      const form = this.dirty ? { ...this.data.form } : fromRecord(me);
      let inviteError = '', linked = this.data.linked;
      if (this.shareId && !this.codeEdited) {
        try {
          if (!/^[A-Za-z0-9_-]{16}$/.test(this.shareId)) throw Error('邀请链接格式不正确');
          const resolved = await api.agent.resolveInvite(this.shareId);
          if (!validCode(resolved.inviteCode)) throw Error('邀请已失效');
          form.inviteCode = resolved.inviteCode;
          linked = true;
        } catch (error) {
          inviteError = error.message || '暂时无法核对邀请人';
          linked = false;
          form.inviteCode = '';
        }
      } else if (this.legacyCode && !this.codeEdited) {
        form.inviteCode = this.legacyCode;
        if (!validCode(form.inviteCode)) inviteError = '原邀请码格式不正确';
      }
      if (this.current(revision)) this.showState(me, { form, linked, inviteError });
    } catch (error) {
      if (this.current(revision)) this.setData({ error: error.message || '无法核对申请进度', editable: false });
    } finally {
      if (revision === this.revision) {
        this.establishing = false;
        this.setData({ loading: false });
      }
    }
  },
  canEdit() { return this.data.editable && !this.data.saving && !this.data.loading && !this.data.error; },
  onInput(e) {
    const field = e.currentTarget.dataset.field;
    if (!this.canEdit() || !fields.includes(field)) return;
    this.dirty = true;
    if (field === 'inviteCode') this.codeEdited = true;
    const value = field === 'inviteCode' ? normalize(e.detail.value) : e.detail.value;
    this.setData({
      ['form.' + field]: value, errors: {}, formError: '',
      ...(field === 'inviteCode' ? { linked: false, inviteError: '' } : {})
    });
    if (field === 'inviteCode') return value;
  },
  onRemoveCode() { this.onInput({ detail: { value: '' }, currentTarget: { dataset: { field: 'inviteCode' } } }); },
  onRegion(e) {
    if (!this.canEdit()) return;
    this.dirty = true;
    this.setData({ 'form.region': e.detail.value, errors: {}, formError: '' });
  },
  onAgree() {
    if (this.canEdit()) this.setData({ agreed: !this.data.agreed, errors: {}, formError: '' });
  },
  async onSubmit() {
    if (!this.canEdit() || this.data.inviteError) return;
    const { name, phone, region, inviteCode } = this.data.form;
    if (showFieldError(this, firstError([
      ['name', value => !value.trim() && '请填写姓名或昵称'],
      ['phone', value => !isPhone(value) && '请填写 11 位手机号'],
      ['region', value => (value.length !== 3 || value.some(v => !v)) && '请选择所在地区'],
      ['inviteCode', value => value && !validCode(value) && '邀请码为 8 位字母或数字'],
      ['agreed', value => !value && '请先阅读并同意代理协议']
    ], { ...this.data.form, agreed: this.data.agreed }))) return;
    const revision = ++this.revision;
    this.setData({ saving: true, formError: '' });
    try {
      const me = await api.agent.apply({
        name: name.trim(), phone: phone.trim(), region: region.join(' '), agreed: true, ...(inviteCode ? { inviteCode } : {})
      });
      if (this.current(revision)) this.showState(me);
    } catch (error) {
      if (!this.current(revision)) return;
      if (Number(error.code) === 400) {
        if (/邀请码/.test(error.message)) return showFieldError(this, { field: 'inviteCode', message: error.message });
        return this.setData({ formError: error.message });
      }
      // 只查本人状态，不自动重发申请。核实前保持草稿，锁住提交入口。
      try {
        const me = await api.agent.me();
        if (!this.current(revision)) return;
        if (!editable(me.status)) return this.showState(me);
        this.setData({ formError: error.message || '未查到新申请，请核对资料后再提交' });
      } catch (_) {
        if (this.current(revision)) this.setData({ error: '暂时无法确认提交结果，请先核对申请进度', editable: false });
      }
    } finally {
      if (this.current(revision)) {
        this.setData({ saving: false });
        if (!this.data.editable && typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      }
    }
  },
  onAction() {
    const status = this.data.state?.status;
    if (status === 'active') return openAgentCenter(this, () => this.load());
    if (status === 'staff') return this.$go(staffEntry(auth.getCachedUser()));
    if (status === 'disabled') return this.$go(ROUTES.CONSULT);
    return this.load();
  }
});
