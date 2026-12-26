/** 自定义标题跟随系统状态栏与右上角胶囊。小程序横屏、分屏及桌面窗口变化时重新读取。 */
function titleLayout() {
  const info = wx.getWindowInfo();
  let button;
  try { button = wx.getMenuButtonBoundingClientRect(); } catch (_) {}
  const top = Math.max(0, info.statusBarHeight || 0);
  const valid = button?.height > 0 && button.top >= top && button.left > 0 && button.left < info.windowWidth;
  const height = valid ? Math.max(40, (button.top - top) * 2 + button.height) : 46;
  const right = valid ? info.windowWidth - button.left + 12 : 102;
  return { titleTop: top, titleHeight: height, titleRight: right, titleBottom: top + height,
    shortWindow: info.windowHeight < info.windowWidth * 1.28 };
}

module.exports = { titleLayout };
