const { isBackendFileUrl } = require('../config/index');

let sequence = 0;

// 每次取用单独写一份临时副本。微信文件转发完成或取消后，仅删除本次生成的副本。
const privatePath = () => wx.env.USER_DATA_PATH + '/report_' + Date.now() + '_' + (++sequence) + '.csv';

function discardReport(filePath) {
  if (!filePath || !filePath.startsWith(wx.env.USER_DATA_PATH + '/report_')) return;
  const name = filePath.slice(wx.env.USER_DATA_PATH.length + 1);
  if (!/^report_\d+_\d+\.csv$/.test(name)) return;
  try { wx.getFileSystemManager().unlinkSync(filePath); } catch (_) {}
}

function writeReport(report) {
  return new Promise((resolve, reject) => {
    if (!report || !/^[A-Za-z0-9_-]{1,100}$/.test(report.id) ||
        (typeof report.csv !== 'string' && !isBackendFileUrl(report.url))) {
      return reject(new Error('报表内容无效'));
    }
    const fs = wx.getFileSystemManager(), filePath = privatePath();
    const fail = e => { discardReport(filePath); reject(e); };
    if (typeof report.csv === 'string') {
      return fs.writeFile({ filePath, data: report.csv, encoding: 'utf8', success: () => resolve(filePath), fail });
    }
    wx.downloadFile({
      url: report.url, filePath,
      success: res => res.statusCode === 200 ? resolve(filePath) : fail(new Error('报表下载失败 (' + res.statusCode + ')')),
      fail
    });
  });
}

function shareReport(filePath, fileName) {
  return new Promise((resolve,reject) => {
    if (!wx.shareFileMessage) return reject(new Error('当前微信版本不支持文件分享，请升级后重试'));
    wx.shareFileMessage({ filePath, fileName, success: resolve, fail: reject });
  });
}

module.exports = { writeReport, shareReport, discardReport };
