const { createPage } = require('../../../utils/page');
const { brand } = require('../../../config/index');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { AGENT_STATUS } = require('../../../constants/status');
const { storeTime } = require('../../../utils/format');
const { invoke } = require('../../../utils/canvas-poster');
const { draw } = require('./draw');

createPage({
  requireAgent: true,
  data: {
    statusMap: AGENT_STATUS, inviteCode: '', shareId: '', list: [], page: 0, active: 0, total: 0, hasMore: false,
    loading: true, error: '', posterAvailable: false, posterError: '', drawing: false, albumDenied: false
  },
  onLoad() { this.revision = 0; },
  onShow() { if (!this.data.drawing) return this.load(true); },
  onUnload() { this.revision++; },
  onPullDownRefresh() { return this.load(true).finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() {
    if (!this.data.loading && !this.data.error && this.data.hasMore) return this.load(false);
  },
  onRetry() { return this.load(this.retryReset); },
  async load(reset) {
    if (this.data.drawing) return;
    this.retryReset = reset;
    const revision = ++this.revision;
    const page = reset ? 1 : this.data.page + 1;
    this.setData({ loading: true, error: '', posterError: '' });
    try {
      const result = await api.agent.invite({ page, pageSize: 20 });
      if (revision !== this.revision || !this.__authOk) return;
      if (!/^[A-Z0-9]{8}$/.test(result.inviteCode) || !/^[A-Za-z0-9_-]{16}$/.test(result.shareId))
        throw new Error('无法核对邀请码，请重新加载');
      const rows = result.list.map((row, index) => ({
        ...row, key: (page - 1) * 20 + index, appliedText: storeTime(row.appliedAt, 'YYYY-MM-DD')
      }));
      const list = reset ? rows : this.data.list.concat(rows);
      this.setData({
        inviteCode: result.inviteCode, shareId: result.shareId, active: result.active, total: result.total,
        posterAvailable: result.posterAvailable, list, page, hasMore: rows.length > 0 && list.length < result.total
      });
    } catch (error) {
      if (revision === this.revision && this.__authOk) this.setData({
        error: error.message || '无法获取邀请记录',
        ...(reset ? { inviteCode: '', shareId: '', list: [], posterAvailable: false } : {})
      });
    } finally {
      if (revision === this.revision && this.__authOk) this.setData({ loading: false });
    }
  },
  onCopy() {
    if (!this.data.inviteCode || !this.__authOk || this.data.loading) return;
    wx.setClipboardData({ data: this.data.inviteCode, fail: () => this.$toast('复制失败，请长按邀请码复制') });
  },
  async onSave() {
    if (!this.__authOk || !this.data.posterAvailable || this.data.drawing || this.data.loading) return;
    const revision = this.revision;
    const current = () => revision === this.revision && this.__authOk;
    this.setData({ drawing: true, posterError: '', albumDenied: false });
    try {
      const poster = await api.agent.invitePoster();
      if (!current() || !this.__visible) return;
      if (poster.shareId !== this.data.shareId || poster.inviteCode !== this.data.inviteCode)
        throw new Error('邀请码已变化，请下拉刷新后重试');
      if (poster.qrcodeStatus === 'unconfigured') this.setData({ posterAvailable: false });
      const filePath = await draw(this, poster, brand);
      if (!current() || !this.__visible) return;
      await invoke('saveImageToPhotosAlbum', { filePath });
      if (current()) this.$toast('邀请海报已保存', 'success');
    } catch (error) {
      if (!current()) return;
      const denied = /auth|deny|denied/i.test(error.errMsg || '');
      this.setData({
        posterError: denied ? '保存海报需要相册权限' : error.message || '未保存海报，请重试或分享邀请卡',
        albumDenied: denied
      });
    } finally {
      if (current()) this.setData({ drawing: false });
    }
  },
  onSettings() { wx.openSetting({}); },
  onShareAppMessage() {
    if (!this.__authOk || !this.data.shareId || this.data.loading) return { title: brand.name, path: ROUTES.AGENT_LANDING };
    return {
      title: '邀请你成为' + brand.name + '代理',
      path: ROUTES.AGENT_APPLY + '?s=' + this.data.shareId
    };
  }
});
