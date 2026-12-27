// 切换实拍、放大原图时提前一分钟复核签名，不在后台轮询媒体。
const RECHECK = 4 * 60 * 1000;

function position(current) {
  return { current, thumbAnchor: 'picture-' + Math.max(0, current - 2) };
}

// 只在切换或重新签名时把进度交给视图。播放中更新 initial-time 会让播放器反复跳转。
function playback(page, clip) {
  const movieTimes = { ...page.videoPositions };
  const resume = {};
  for (const [key, seconds] of Object.entries(movieTimes)) {
    if (seconds > 0) resume[key] = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  return { clip, clipAnchor: 'clip-' + Math.max(0, clip - 1), movieTimes, resume };
}

function applyGallery(page, unit, share, same) {
  const stamp = share?.stamp || unit.stamp;
  const keep = same && page.albumStamp === stamp && page.data.unit?.id === unit.id;
  if (!keep) page.videoPositions = {};
  page.albumStamp = stamp;
  page.photoReadAt = Date.now();
  const current = keep && unit.images?.[page.data.current] ? page.data.current : 0;
  const clip = keep && unit.videos?.[page.data.clip] ? page.data.clip : 0;
  const pane = unit.videos?.length && (!unit.images?.length || (keep && page.data.pane === 'videos')) ? 'videos' : 'images';
  return { pane, broken: {}, ...playback(page, clip), ...position(current) };
}

function urlsFor(page, group) {
  return group ? page.data.photos.find(f => f.key === group)?.urls : page.data.unit?.images;
}

function active(page) {
  return !page._shopHidden && page.__authOk && page.data.unit && !page.data.loading;
}

// 续签期间切页、换身份或重新读取后，先前的点击不再决定新相册的位置。
async function renew(page) {
  if (page.data.offline) {
    page.$toast('联网后可重新加载实拍');
    return false;
  }
  const stamp = page.albumStamp;
  const request = page.load();
  const revision = page._revision;
  await request;
  if (!active(page) || page._revision !== revision) return false;
  if (stamp === page.albumStamp) return true;
  page.$toast('现货信息已更新，请重新选择实拍');
  return false;
}

async function select(page, pane, index, src) {
  if (!active(page) || !Number.isInteger(index) || index < 0) return;
  const url = page.data.unit[pane]?.[index];
  if (!url || (src && src !== url)) return;
  const video = pane === 'videos';
  if (pane === page.data.pane && index === (video ? page.data.clip : page.data.current)) return;
  if (Date.now() - page.photoReadAt > RECHECK && !(await renew(page))) return;
  if (!page.data.unit?.[pane]?.[index]) return;
  page.setData({ pane, ...(video ? playback(page, index) : position(index)) });
}

function currentClip(page, e) {
  const { index, src } = e.currentTarget.dataset;
  return !page._shopHidden && page.data.pane === 'videos' && page.data.clip === index &&
    src && page.data.unit?.videos?.[index] === src;
}

const methods = {
  onSwiperChange(e) {
    const { current, source } = e.detail;
    // 程序指定 current 也会触发 change，迟到的回调不能盖掉下一次点选。
    if (source === '' || this._shopHidden || this.data.pane !== 'images' || !Number.isInteger(current)) return;
    if (this.data.unit?.images?.[current] && current !== this.data.current) this.setData(position(current));
  },
  onThumb(e) {
    const { index, src } = e.currentTarget.dataset;
    return select(this, 'images', Number(index), src);
  },
  onPane(e) {
    const { pane, index, src } = e.currentTarget.dataset;
    if (pane === 'images') return select(this, pane, this.data.current, src);
    if (pane === 'videos') return select(this, pane, Number(index ?? this.data.clip), src);
  },
  onVideoTime(e) {
    if (!currentClip(this, e)) return;
    const { currentTime, duration } = e.detail;
    if (Number.isFinite(currentTime) && currentTime >= 0)
      this.videoPositions[this.data.clip] = duration && currentTime >= duration - .5 ? 0 : Math.floor(currentTime);
  },
  onVideoEnded(e) {
    if (currentClip(this, e)) this.videoPositions[this.data.clip] = 0;
  },
  onMediaError(e) {
    const { kind, index, group, src } = e.currentTarget.dataset;
    const { unit, photos } = this.data;
    if (this._shopHidden || !unit) return;
    if (kind === 'videos' && !currentClip(this, e) || kind === 'images' && this.data.pane !== 'images') return;
    const original = kind === 'report' ? photos[group]?.previews?.[index] : unit[kind]?.[index];
    if (!original || src !== original) return;
    if (kind === 'imagePreviews') {
      // 原图仍可滑动，单个缩略图失败不触发整册刷新。
      this.setData({ ['broken.thumb' + index]: true });
      return;
    }
    const key = kind === 'report' ? 'file' + group + '_' + index : kind + index;
    this.setData({ ['broken.' + key]: true });
    if (this.data.loading || this.data.offline || Date.now() - this.photoReadAt <= RECHECK) return;
    return this.load();
  },
  onRetryMedia() {
    if (!active(this)) return;
    if (this.data.offline) return this.$toast('联网后可重新加载实拍');
    return this.load();
  },
  async onPreview(e) {
    const { field: group, original, src } = e.currentTarget.dataset;
    let urls = urlsFor(this, group);
    const index = urls?.indexOf(original || src) ?? -1;
    if (index < 0 || !active(this)) return;
    if (Date.now() - this.photoReadAt > RECHECK) {
      if (!(await renew(this))) return;
      urls = urlsFor(this, group);
      if (!urls?.[index]) return;
    }
    wx.previewImage({ urls, current: urls[index], fail: () => {
      if (!this._shopHidden) this.$toast('照片未能打开，请重新加载');
    } });
  }
};

module.exports = { methods, applyGallery };
