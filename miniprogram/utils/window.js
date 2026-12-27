/** 自定义标题跟随系统状态栏与右上角胶囊。小程序横屏、分屏及桌面窗口变化时重新读取。 */
function titleLayout() {
  const info = wx.getWindowInfo();
  let button;
  try { button = wx.getMenuButtonBoundingClientRect(); } catch (_) {}
  const top = Math.max(0, info.statusBarHeight || 0);
  const valid = button?.height > 0 && button.top >= top && button.left > 0 && button.left < info.windowWidth;
  const height = valid ? Math.max(40, (button.top - top) * 2 + button.height) : 46;
  const right = valid ? info.windowWidth - button.left + 12 : 102;
  // 扣除系统栏与底部安全区，按剩余的 rpx 决定首屏密度。预留首排实拍、报价和底栏。
  const inset = Math.max(0, (info.screenHeight || info.windowHeight) - (info.safeArea?.bottom || Infinity));
  const room = (info.windowHeight - top - height - inset) * 750 / info.windowWidth;
  const homeSize = room < 1140 ? 'short' : room < 1260 ? 'slim' : room < 1420 ? 'compact' : 'full';
  const inlineSearch = info.windowWidth >= 540 && info.windowWidth > info.windowHeight && right < info.windowWidth * .35;
  const searchHeight = inlineSearch ? 0 : homeSize === 'short' || homeSize === 'slim' ? 92 : 106;
  return { titleTop: top, titleHeight: height, titleRight: right, titleBottom: top + height, homeSize, searchHeight, inlineSearch };
}

module.exports = { titleLayout };
