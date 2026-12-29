const theme = require('./theme');
const network = require('./network');

/**
 * 敏感操作二次确认（框架文档 十一）：退款、改价、导出、代理收益标记转账、权限变更。
 * 点击操作后再点一次弹窗“确认”即可，不再要求手动输入文字。
 * needReason 的操作以弹窗标题作为原因随请求提交，由服务端写入审计日志。
 * 需记录原因的业务默认要求联网，普通本机操作可在离线时确认。
 * @returns {Promise<{ confirmed: boolean, reason: string }>}
 */
function confirmSensitive({ title = '请确认操作', content = '', needReason = false, confirmText = '确认', onlineOnly = needReason } = {}) {
  const epoch = network.epoch();
  return new Promise((resolve) => {
    const cancel = () => resolve({ confirmed:false, reason:'' });
    const interrupted = () => {
      if (!onlineOnly || !network.changed(epoch)) return false;
      wx.showToast({title:network.offline() ? '请联网后再确认' : '连接已变化，请重新核对',icon:'none'});
      cancel();
      return true;
    };
    if (interrupted()) return;
    wx.showModal({
      title,
      content: needReason ? describe(content) : content,
      confirmText,
      confirmColor: theme.get() === 'retail' ? '#276339' : '#006C60',
      success: res => {
        if (!res.confirm) return cancel();
        if (!interrupted()) resolve({ confirmed:true, reason:needReason ? title : '' });
      },
      fail: cancel
    });
  });
}

/** 去掉原提示里“填写…”的输入要求，只保留说明；没有说明时提示会记日志 */
function describe(content) {
  // 只删原来要求手输说明的整句。保留千分位、订单号和确认对象中的标点。
  const text = String(content || '').trim()
    .replace(/(^|[，,。；;])\s*(?:(?:请)?填写[^，,。；;]*(?:原因|说明)[^，,。；;]*|如[:：][^，,。；;]*)(?=[，,。；;]|$)/g, '')
    .replace(/^[，,。；;]\s*/, '').trim();
  return text || '确认后将记录到操作日志';
}

module.exports = { confirmSensitive, describe };
