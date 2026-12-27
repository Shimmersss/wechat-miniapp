const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const channel = require('../../../utils/channel');
const live = require('../../../utils/shop-live');
const auth = require('../../../utils/auth');
const { accessKey } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');
const { confirmSensitive } = require('../../../utils/confirm');
const { storeTime } = require('../../../utils/format');
const { invoke } = require('../../../utils/canvas-poster');
const sharing = require('../../../utils/share');
const track = require('../../../utils/track');
const poster = require('./draw');

function layout() {
  const { windowWidth, windowHeight } = wx.getWindowInfo();
  const height = Math.round(Math.max(482, Math.min(824, windowHeight * 750 / windowWidth - 610)));
  return { height, width: Math.round(height * 900 / 1280) };
}

function meta(share) {
  return { count: share.units.length, owned: share.owned, peer: share.channel === 'peer',
    label: sharing.channelNames[share.channel], tail: share.shareId.slice(-6), expires: storeTime(share.expireAt) };
}

createPage({
  trackView: false,
  data: {
    loading: true, error: '', issue: '', styles: poster.styles, style: 'teal', width: 506, height: 720,
    shareId: '', info: null, posterPath: '', withCode: false, codePossible: false,
    drawing: false, busy: '', albumDenied: false, stopped: false, created: false
  },
  onLoad(query = {}) {
    this._version = 0;
    this._paint = 0;
    this._files = new Map();
    this._access = accessKey(this.data.user);
    const id = channel.entry(query);
    this._invalid = id === null;
    this._fromId = !!id;
    this._unit = query.unitId;
    this._channel = query.channel || 'customer';
    this.setData({ shareId: id || '', ...layout() });
  },
  onShow() {
    live.show(this);
    if (!this._started) {
      this._started = true;
      return this.load();
    }
    if (this._record && !this.data.busy && !this.data.loading) return this.recheck();
  },
  onReady() {
    this._canPaint = true;
    if (this._record && !this.data.loading) return this.draw();
  },
  onHide() { live.hide(this); },
  onResize() { this.setData(layout()); },
  onUnload() { this.clearPrivate(); },
  onReconnect() { if (this.data.shareId && !this.disabled()) return this.recheck(); },
  onPullDownRefresh() { return this.load().finally(() => wx.stopPullDownRefresh()); },
  onUserChanged(user) {
    const next = accessKey(user);
    if (next === this._access) return;
    const firstLogin = !this._access && this._signingIn;
    this._access = next;
    if (firstLogin) return;
    this.clearPrivate();
    this.setData({ info: null, posterPath: '', loading: false, drawing: false, busy: '',
      stopped: true, issue: '', error: '账号已更新，请返回后重新进入' });
  },
  clearPrivate() {
    this._version++;
    this._paint++;
    this._record = null;
    this._files = new Map();
    live.stop(this);
  },
  valid(version) { return this.__authOk && version === this._version; },
  disabled() { return !this.__visible || this.data.loading || !!this.data.busy || !this._record; },
  watch() {
    if (!this._record || !this.__visible) return;
    live.watch(this, this._record.stamp, () => this.load());
  },
  fail(error) {
    this.clearPrivate();
    const unknown = !this._fromId && !this.data.shareId && (!error.code || error.code < 0 || error.code >= 500);
    this.setData({ info: null, posterPath: '', error: unknown && this._submitted ?
      '未收到分享结果，请先在「我的分享」里核对' : error.message || '分享读取失败，请稍后重试',
      stopped: [404, 410].includes(error.code), issue: '', loading: false, drawing: false, busy: '' });
  },
  async load(preference) {
    if (this.data.busy || this.data.stopped) return;
    if (this._creating) return;
    const last = this._record;
    this.clearPrivate();
    const version = this._version;
    this.setData({ loading: true, info: null, error: '', issue: '', drawing: false, posterPath: '', albumDenied: false });
    try {
      if (this._invalid) throw Error('分享编号无效');
      let id = this.data.shareId;
      if (!id) {
        if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(this._unit || '')) throw Error('缺少分享设备');
        this._creating = this._signingIn = true;
        try {
          await auth.ensureWechatSession();
          this._signingIn = false;
          if (!this.valid(version)) return;
          this._submitted = true;
          const result = await api.share.createLink({ unitId: this._unit, channel: this._channel });
          if (!this.valid(version)) return;
          id = result.shareId;
          this.setData({ shareId: id, created: true });
        } finally { this._creating = this._signingIn = false; }
      }
      const wantCode = typeof preference === 'boolean' ? preference : last ? this.data.withCode : true;
      let reply, issue = '';
      try { reply = await api.share.poster(id, wantCode ? 'code' : 'photo'); }
      catch (e) {
        if (!this.valid(version) || !wantCode || e.code !== 503) throw e;
        reply = await api.share.poster(id, 'photo');
        issue = '暂时无法取得小程序码，已切换为普通商品图';
      }
      if (!this.valid(version)) return;
      if (reply.shareId !== id || !reply.units?.length || !reply.stamp) throw Error('分享资料不完整，请刷新');
      this._record = reply;
      const withCode = wantCode && reply.qrcodeStatus === 'ready' && !!reply.qrcode?.base64;
      this.setData({ info: meta(reply), loading: false, codePossible: withCode || !!reply.posterAvailable,
        withCode, issue });
      this.watch();
      return this.draw();
    } catch (e) {
      if (this.valid(version)) this.fail(e);
    }
  },
  async recheck() {
    const version = this._version;
    live.stop(this);
    try {
      const next = await api.share.resolve(this.data.shareId, true);
      if (!this.valid(version)) return;
      if (this._record?.stamp !== next.stamp || this._record.owned !== next.owned) return this.load();
      if (!this.data.posterPath && !this.data.drawing) await this.draw();
      this.watch();
    } catch (e) {
      if (this.valid(version)) this.fail(e);
    }
  },
  async draw() {
    const record = this._record;
    if (!record || !this._canPaint || this.data.privacy) return;
    const serial = ++this._paint;
    const { style, withCode } = this.data;
    const cache = this._files;
    this.setData({ drawing: true, posterPath: '' });
    try {
      // 同一页面只有一个原生画布。等上一次导出结束再绘制，避免切换样式时交叉写入。
      const work = this._job = (this._job || Promise.resolve()).catch(() => {}).then(() => {
        if (serial === this._paint) return poster.draw(this, record, style, withCode, cache);
      });
      const path = await work;
      if (serial === this._paint && path) this.setData({ posterPath: path });
    } catch (e) {
      if (serial === this._paint) this.setData({ issue: e.message || '排版失败，可刷新后重试' });
    } finally {
      if (serial === this._paint) this.setData({ drawing: false });
    }
  },
  onStyle(e) {
    const next = e.currentTarget.dataset.id;
    if (this.disabled() || next === this.data.style || !poster.styles.some(v => v.id === next)) return;
    this.setData({ style: next, issue: '' });
    return this.draw();
  },
  onFormat(e) {
    const code = e.currentTarget.dataset.format === 'code';
    if (this.disabled() || code === this.data.withCode || (code && !this.data.codePossible)) return;
    if (code && !this._record.qrcode?.base64) return this.load(true);
    this.setData({ withCode: code, issue: '' });
    return this.draw();
  },
  onPrivacy() {
    if (this.disabled()) return;
    this.togglePrivacy();
    if (!this.data.privacy && !this.data.posterPath) return this.draw();
  },
  onZoom() {
    const path = this.data.posterPath;
    if (path && !this.data.privacy && !this.disabled()) wx.previewImage({ urls: [path], current: path });
  },
  onPreview() {
    if (this.disabled() || this.data.privacy) return;
    this.$go(this._record.units.length === 1 ? ROUTES.PRODUCT : ROUTES.COLLECTION, { s: this.data.shareId, preview: '1' });
  },
  onHistory() { if (!this.data.busy) this.$go(ROUTES.SHARES); },
  onBack() { this.$back(); },
  onSettings() { wx.openSetting({}); },
  async perform(kind) {
    if (this.disabled() || this.data.privacy || (kind === 'save' && !this.data.posterPath)) return;
    const version = this._version, record = this._record;
    const { shareId, posterPath } = this.data;
    const valid = () => this.valid(version) && this.__visible;
    live.stop(this);
    this.setData({ busy: kind, issue: '', albumDenied: false });
    try {
      if (record.channel === 'peer') {
        const { confirmed } = await confirmSensitive({
          title: kind === 'save' ? '保存同行图片' : '复制同行文案',
          content: '内容含批发价。请仅发给授权同行，撤销链接无法收回这份内容。'
        });
        if (!confirmed || !valid()) return;
      }
      if (kind === 'save') {
        const next = await api.share.resolve(shareId, true);
        if (!valid()) return;
        if (next.stamp !== record.stamp || next.owned !== record.owned) {
          this.setData({ busy: '' });
          this.$toast('资料有更新，请重新核对');
          return this.load();
        }
        await invoke('saveImageToPhotosAlbum', { filePath: posterPath });
        if (valid()) {
          track.event('poster_save', { unitId: this._unit || undefined });
          this.$toast(this.data.withCode ? '海报已保存' : '商品图已保存', 'success');
        }
      } else {
        const copy = await api.share.copywriting(shareId);
        if (valid() && copy.shareId === shareId) await invoke('setClipboardData', { data: copy.text });
      }
    } catch (e) {
      if (!this.valid(version)) return;
      if ([401, 403, 404, 410].includes(e.code)) return this.fail(e);
      if (/cancel/i.test(e.errMsg || '')) return;
      const denied = kind === 'save' && /auth|deny|denied/i.test(e.errMsg || '');
      this.setData({ albumDenied: denied, issue: denied ? '保存需要相册权限' :
        e.message || (kind === 'save' ? '图片未保存，请重试' : '复制未完成，请重试') });
    } finally {
      if (this.valid(version)) { this.setData({ busy: '' }); this.watch(); }
    }
  },
  onCopy() { return this.perform('copy'); },
  onSave() { return this.perform('save'); },
  async onRevoke() {
    if (this.disabled() || !this._record.owned) return;
    const version = this._version;
    const { shareId, channel, units } = this._record;
    this.setData({ busy: 'revoke' });
    live.stop(this);
    try {
      const confirm = await confirmSensitive(sharing.revokeQuestion(shareId, channel, units.length));
      if (!confirm.confirmed || !this.valid(version) || !this.__visible) return;
      await api.share.revoke(shareId, { reason: confirm.reason });
      if (this.valid(version)) this.fail({ code: 404, message: '分享已撤销' });
    } catch (e) {
      if (this.valid(version)) this.fail(e);
    } finally {
      if (this.valid(version)) { this.setData({ busy: '' }); this.watch(); }
    }
  },
  onShareAppMessage() { return sharing.message(this.data.privacy ? null : this._record); }
});
