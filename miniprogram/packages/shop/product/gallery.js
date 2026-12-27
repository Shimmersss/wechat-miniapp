// 只在使用时续签。提前一分钟复核待放大的原图，防止在长时间浏览后打开已过期的媒体。
const RECHECK = 4 * 60 * 1000;

function position(index, count) {
  const current = Math.min(Math.max(0, index), Math.max(0, count - 1));
  return { current, thumbAnchor: 'picture-' + Math.max(0, current - 2) };
}

function applyGallery(page, unit, share, same) {
  const stamp = share?.stamp || unit.stamp;
  if (!same || page.albumStamp !== stamp) page.videoPositions = {};
  page.albumStamp = stamp;
  page.photoReadAt = Date.now();
  const images = unit.images?.length || 0;
  const pane = unit.videos?.length && (!images || (same && page.data.pane === 'videos')) ? 'videos' : 'images';
  return { pane, broken: {}, movieTimes: { ...page.videoPositions }, ...position(same ? page.data.current : 0, images) };
}

function urlsFor(page, group) {
  return group ? page.data.photos.find(f => f.key === group)?.urls : page.data.unit?.images;
}

const methods = {
  onSwiperChange(e) {
    const n = this.data.unit?.images?.length || 0;
    if (n && e.detail.current !== this.data.current) this.setData(position(e.detail.current, n));
  },
  onThumb(e) {
    const index = Number(e.currentTarget.dataset.index);
    if (!this.data.unit?.images[index]) return;
    this.setData({ pane: 'images', ...position(index, this.data.unit.images.length) });
  },
  async onPane(e) {
    const { pane } = e.currentTarget.dataset;
    if (this.data.loading || !this.data.unit || this.data.pane === pane) return;
    if (Date.now() - this.photoReadAt > RECHECK) await this.load();
    if (this._shopHidden || !this.__authOk || !this.data.unit?.[pane]?.length) return;
    this.setData({ pane, movieTimes: { ...this.videoPositions } });
  },
  onVideoTime(e) {
    const { index, src } = e.currentTarget.dataset;
    if (this.data.unit?.videos?.[index] !== src) return;
    const { currentTime, duration } = e.detail;
    if (Number.isFinite(currentTime) && currentTime >= 0)
      this.videoPositions[index] = duration && currentTime >= duration - .5 ? 0 : Math.floor(currentTime);
  },
  onMediaError(e) {
    const { kind, index, group, src } = e.currentTarget.dataset;
    const { unit, photos } = this.data;
    if (this._shopHidden || !unit) return;
    const original = kind === 'report' ? photos[group]?.previews?.[index] : unit[kind]?.[index];
    if (!original || src !== original) return;
    if (kind === 'imagePreviews') {
      // 原图仍可滑动，单个缩略图失败不触发整册刷新。
      this.setData({ ['broken.thumb' + index]: true });
      return;
    }
    const key = kind === 'report' ? 'file' + group + '_' + index : kind + index;
    this.setData({ ['broken.' + key]: true });
    if (this.data.loading || Date.now() - this.photoReadAt <= RECHECK) return;
    return this.load();
  },
  onRetryMedia() {
    if (!this.data.loading && !this._shopHidden) return this.load();
  },
  async onPreview(e) {
    const { field: group, original, src } = e.currentTarget.dataset;
    let urls = urlsFor(this, group);
    const index = urls?.indexOf(original || src) ?? -1;
    if (index < 0 || this.data.loading || this._shopHidden) return;
    if (Date.now() - this.photoReadAt > RECHECK) {
      const stamp = this.albumStamp;
      await this.load();
      if (this._shopHidden || !this.data.unit || this.data.loading) return;
      if (stamp !== this.albumStamp) return this.$toast('现货信息已更新，请重新选择照片');
      urls = urlsFor(this, group);
      if (!urls?.[index]) return;
    }
    wx.previewImage({ urls, current: urls[index], fail: () => {
      if (!this._shopHidden) this.$toast('照片未能打开，请重新加载');
    } });
  }
};

module.exports = { methods, applyGallery };
