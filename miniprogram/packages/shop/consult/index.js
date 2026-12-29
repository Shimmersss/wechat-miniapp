const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const live = require('../../../utils/shop-live');
const network = require('../../../utils/network');
const channel = require('../../../utils/channel');
const auth = require('../../../utils/auth');
const { ROUTES } = require('../../../utils/router');
const { money } = require('../../../utils/format');
const { confirmSensitive } = require('../../../utils/confirm');
const receipt = require('../../../utils/contact-receipt');
const theme = require('../../../utils/theme');
const fields = require('./form');

const priceLabels = { retail: '零售价', wholesale: '同行价', agent: '分享价' };
const tabLabels = { consult: '咨询门店', appointment: '预约到店', order: '下单保留' };
const modes = agent => (agent ? ['order', 'consult', 'appointment'] : ['consult', 'appointment'])
  .map(value => ({ value, label: tabLabels[value] }));

createPage({
  data: {
    tabs: modes(false), mode: 'consult', unitId: '', sourceShareId: '', unit: null, priceLabel: '', specs: '',
    form: fields.blank(), presets: [], days: [], slots: [], slotNote: '', options: null, optionsError: '', dark: false,
    loading: true, saving: false, checking: false, error: '', alerts: {}, pending: null,
    result: null, problem: '', changed: false, brokenImage: false
  },
  onLoad(query = {}) {
    this.identity = 0;
    this.contactVersion = null;
    this.revision = 0;
    this.actor = this.data.user;
    const unitId = query.unitId || '';
    this.setData({
      unitId, sourceShareId: unitId ? channel.getHeaderValue() : '',
      mode: receipt.validKind(query.mode) ? query.mode : 'consult',
      presets: fields.presets(unitId, '')
    });
  },
  onShow() {
    live.show(this);
    this.setData({ dark: theme.get() === 'dark' });
    if (this.data.saving || this.data.result || this.data.checking) return;
    this.readReceipt();
    if (!this.data.pending) return this.load();
  },
  onHide() { live.hide(this); this.revision++; },
  onUnload() { live.hide(this); this.identity++; this.revision++; },
  onReconnect() { if (!this.locked()) return this.load(true); },
  onPullDownRefresh() {
    return (this.locked() ? Promise.resolve() : this.load()).finally(() => wx.stopPullDownRefresh());
  },
  onUserChanged(user) {
    const previous = this.actor;
    this.actor = user;
    // 首次登录继续当前输入。切换账号或价格身份时立即撤下旧快照与表单。
    if (!previous && user && !user.staffNo && user.role !== 'peer') {
      this.readReceipt();
      return;
    }
    if (previous?.id === user?.id && previous?.role === user?.role) return;
    const firstPeer = !previous && user?.role === 'peer';
    this.identity++;
    this.contactVersion = null;
    this.revision++;
    live.stop(this);
    this.setData({
      unit: null, form: firstPeer ? this.data.form : fields.blank(), result: null, pending: null, alerts: {}, changed: firstPeer && !!this.data.unitId,
      presets: fields.presets(this.data.unitId, firstPeer ? this.data.form.content : ''), saving: false, checking: false, error: '', problem: ''
    });
    this.readReceipt();
    if (this.__visible && !this.data.pending) return this.load();
  },
  readReceipt() {
    try { this.setData({ pending: receipt.read(this.actor), loading: false }); }
    catch (error) { this.setData({ error: error.message || '无法读取核对记录' }); }
  },
  locked() { return this.data.checking || this.data.saving || !!this.data.pending || !!this.data.result; },
  watch() {
    const { unit, sourceShareId } = this.data;
    if (unit && !this.locked()) live.watch(this, unit.stamp, () => this.load(true), sourceShareId ? unit : null);
  },
  async load(background = false) {
    if (this.locked()) return;
    live.stop(this);
    const revision = ++this.revision;
    const { unitId, sourceShareId } = this.data;
    this.setData({ loading: true, problem: '', ...(background === true ? {} : { error: '' }) });
    try {
      if (unitId && !receipt.validId(unitId)) throw Error('设备编号无效，请返回店铺选择');
      const [schedule, unit] = await Promise.all([
        api.shop.contactOptions().then(fields.schedule)
          .catch(error => ({ options: null, days: [], optionsError: error.message || '预约时段暂不可用' })),
        unitId ? api.shop.unit(unitId, sourceShareId, { view: 'contact', showError: false }) : null
      ]);
      if (revision !== this.revision || !this.__authOk || this.locked()) return;
      if (unitId && (!unit || !unit.contactVersion)) throw Error('暂时无法核实价格，请稍后再试');
      const { options } = schedule;
      const form = { ...this.data.form };
      if (options && form.date && (form.date < options.minDate || form.date > options.maxDate)) form.date = '';
      if (options && !options.timeSlots.includes(form.timeSlot)) form.timeSlot = '';
      const agent = unit?.priceType === 'agent';
      // 一页固定一台设备和分享来源。读取失败时撤掉设备卡片，仍保留上次成功版本供恢复后比对。
      const change = !!this.contactVersion && this.contactVersion !== unit?.contactVersion;
      this.contactVersion = unit?.contactVersion || null;
      this.setData({
        ...schedule, unit, form, brokenImage: false, tabs: modes(agent), changed: this.data.changed || change,
        priceLabel: priceLabels[unit?.priceType] || '当前价格',
        specs: unit ? [unit.storage, unit.ram && '运行内存 ' + unit.ram, unit.color].filter(Boolean).join(' · ') : '',
        ...(this.data.mode === 'order' && !agent ? { mode: 'consult', error: '当前设备仅支持咨询或预约。' } : {})
      });
      this.watch();
    } catch (error) {
      if (revision === this.revision && this.__authOk) this.setData({ problem: error.message || '无法读取设备资料', unit: null });
    } finally {
      if (revision === this.revision && this.__authOk) this.setData({ loading: false });
    }
  },
  onCoverError() { this.setData({ brokenImage: true }); },
  onMode(e) {
    const mode = e.currentTarget.dataset.value;
    if (!this.locked() && this.data.tabs.some(item => item.value === mode)) this.setData({ mode, alerts: {}, error: '' });
  },
  update(field, value) {
    if (this.locked()) return;
    const alerts = { ...this.data.alerts };
    delete alerts[field];
    this.setData({
      form: { ...this.data.form, [field]: value }, alerts, error: '',
      ...(field === 'content' ? { presets: fields.presets(this.data.unitId, value) } : {})
    });
  },
  onInput(e) {
    const field = e.currentTarget.dataset.field;
    if (['name', 'phone', 'content'].includes(field)) this.update(field, e.detail.value);
  },
  onPreset(e) {
    const item = this.data.presets[e.currentTarget.dataset.index];
    if (!item || this.locked()) return;
    const current = this.data.form.content;
    const content = item.selected ? current.replace(item.text, '').trim() : [current.trim(), item.text].filter(Boolean).join('\n');
    if (content.length > 2000) return this.$toast('问题不能超过 2000 字');
    this.update('content', content);
  },
  onDate(e) {
    const value = e.currentTarget.dataset.date || e.detail.value;
    if (this.data.options && value >= this.data.options.minDate && value <= this.data.options.maxDate) this.update('date', value);
  },
  onSlot(e) {
    const value = this.data.options?.timeSlots[e.currentTarget.dataset.index];
    if (value) this.update('timeSlot', value);
  },
  top() { if (this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 0 }); },
  async onSubmit() {
    if (this.data.offline || !this.__visible || this.locked() || this.data.loading || this.data.problem) return;
    const alerts = fields.errors(this.data);
    const field = Object.keys(alerts)[0];
    if (field) {
      this.setData({ alerts, error: '' }, () => wx.pageScrollTo({ selector: '#field-' + field, duration: 180 }));
      return;
    }
    const identity = this.identity;
    const { mode, sourceShareId, unit, changed, options } = this.data;
    const epoch = network.epoch();
    live.stop(this);
    this.setData({ saving: true, error: '' });
    let row, actor, refresh = false;
    try {
      wx.hideKeyboard();
      if (mode === 'order' || changed) {
        const result = await confirmSensitive({
          title: mode === 'order' ? '确认保留这台设备' : '确认当前价格',
          content: unit.name + ' · ' + this.data.priceLabel + ' ¥' + money(unit.price) + '。' +
            (mode === 'order' ? (options?.lockMinutes ? '可保留 ' + options.lockMinutes + ' 分钟。' : '下单后短时保留。') +
              '由门店联系收款，当前不会扣款。' : '价格或渠道有变化。咨询和预约不会锁定设备或价格。'),
          confirmText: '确认提交', onlineOnly:true
        });
        if (!result.confirmed || !this.__visible || this.identity !== identity) return;
      }
      await auth.ensureWechatSession();
      if (!this.__visible || this.identity !== identity || !this.__authOk) return;
      if (network.changed(epoch)) throw Error('连接已变化，请先核对当前设备和预约时间');
      actor = auth.getCachedUser();
      row = receipt.begin(actor, mode);
      const record = await api.shop[mode](fields.body(this.data, row.requestKey), sourceShareId);
      if (!receipt.validId(record?.id) || record.kind !== mode) throw Error('回执不完整');
      receipt.clear(actor, row.requestKey);
      if (identity !== this.identity || !this.__authOk) return;
      this.showResult(record);
    } catch (error) {
      const code = Number(error.code);
      const uncertain = row && !(code >= 400 && code < 500 && code !== 408);
      if (row && !uncertain) receipt.clear(actor, row.requestKey);
      if (identity !== this.identity || !this.__authOk) return;
      this.readReceipt();
      this.setData({ error: uncertain ? '未收到回执，请核对原提交。' : error.message || '暂时无法提交，请稍后再试' });
      this.top();
      refresh = !uncertain && [400, 404, 409, 410].includes(code);
    } finally {
      if (this.__authOk && identity === this.identity) {
        this.setData({ saving: false });
        // 确认框打开期间可能已经重连。当时表单锁定，关框后补读一次，不能继续原提交。
        if (this.__visible && !network.offline() && !this.locked() && (refresh || network.changed(epoch))) {
          await this.load(true);
        } else this.watch();
      }
    }
  },
  showResult(record) {
    this.contactVersion = null;
    this.setData({
      result: fields.outcome(record), pending: null, form: fields.blank(), error: '', loading: false,
      unit: null, alerts: {}, presets: []
    });
    this.top();
  },
  async onCheck() {
    if (this.data.offline || this.data.saving || this.data.checking || !this.data.pending || !this.__visible) return;
    const identity = this.identity;
    this.setData({ checking: true, error: '' });
    try {
      const result = await receipt.check(this.actor, this.data.pending);
      if (this.identity !== identity || !this.__authOk) return;
      if (result.state === 'committed') {
        this.showResult(result);
        if (this.__visible) return this.$go(ROUTES.MY_REQUEST_DETAIL, { id: result.id });
        return;
      }
      this.setData({ checking: false, pending: null, error: '上次提交未生效。请核对内容，仍有需要时再提交。' });
      await this.load(true);
    } catch (error) {
      if (identity === this.identity && this.__authOk) {
        this.readReceipt();
        this.setData({ error: error.message || '暂时无法核对，请稍后重试' });
      }
    } finally { if (identity === this.identity && this.__authOk) this.setData({ checking: false }); }
  },
  onDetail() { if (this.data.result) this.$go(ROUTES.MY_REQUEST_DETAIL, { id: this.data.result.id }); },
  onBrowseShop() { channel.clear(); this.$go(ROUTES.SHOP); },
  onHistory() { this.$go(ROUTES.MY_REQUESTS); }
});
