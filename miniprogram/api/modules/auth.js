const { http } = require('../../utils/request');

module.exports = {
  /** 微信静默登录 → { token, user } */
  wxLogin: (data) => http.post('/auth/wx-login', data, { showError: false }),
  /** 微信员工登录：{ code } → { token, user }；未绑定时只签发普通微信会话 */
  staffWechatLogin: (data) => http.post('/auth/staff-wechat-login', data, { showError: false }),
  me: () => http.get('/auth/me', undefined, { showError: false }),
  logout: () => http.post('/auth/logout', {}, { showError: false })
};
