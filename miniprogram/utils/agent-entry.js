const auth = require('./auth');
const network = require('./network');
const { isAgent } = require('./permission');
const { ROUTES } = require('./router');
const { maskMoney } = require('./format');

function applicationState(record = {}, privacy = false) {
  switch (record.status) {
    case 'active':
      return { status: 'active', title: '代理资格已开通', note: '每台最多加价 ¥' + maskMoney(record.markupMax, privacy), button: '进入代理中心' };
    case 'pending':
      return { status: 'pending', title: '门店审核中', note: '申请已提交，审核结果会显示在这里。', button: '刷新审核进度' };
    case 'rejected':
      return { status: 'rejected', title: '申请未通过', note: record.reviewRemark || '可以修改资料后重新提交。', button: '修改申请资料' };
    case 'disabled':
      return { status: 'disabled', title: '代理资格已停用', note: '如需恢复，请联系门店核实。', button: '联系门店' };
    case 'staff':
      return { status: 'staff', title: '当前为员工账号', note: '员工可在经营端处理授权范围内的业务。', button: '返回经营端' };
    default:
      return { status: 'none', title: '申请成为代理', note: '提交姓名、手机号和地区，由门店审核。', button: '填写申请' };
  }
}

async function openAgentCenter(page, refreshStatus, target = ROUTES.AGENT_CENTER) {
  const visit = page.__visit;
  const epoch = network.epoch();
  const current = () => page.__authOk && page.__visible && page.__visit === visit;
  if (!current() || page.data.checkingAgent) return;
  page.setData({ checkingAgent: true });
  try {
    const user = await auth.refreshMe(current);
    if (!current() || network.changed(epoch)) return;
    if (isAgent(user)) return page.$go(target);
    page.$toast(user?.agentStatus === 'disabled' ? '代理资格已停用，请联系门店' : '代理资格尚未开通');
    await refreshStatus();
  } catch (error) {
    if (current()) page.$toast(error.message || '无法确认代理身份，请重试');
  } finally {
    if (page.__authOk) page.setData({ checkingAgent: false });
  }
}

module.exports = { openAgentCenter, applicationState };
