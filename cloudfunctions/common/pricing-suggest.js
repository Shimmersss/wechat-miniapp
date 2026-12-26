const { fail } = require('./gateway');
const { money } = require('./stock-input');

function cents(value) {
  const [whole, fraction = ''] = money(value).split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

function suggest(d, discount = '0') {
  const cost = cents(d.cost);
  const result = {};
  function add(key, channel, total) {
    if (total > 99999999999999n) fail(400, '金额合计超出允许范围');
    result[key] = Number(total) / 100;
    result[channel + 'Profit'] = Number(total - cost) / 100;
  }
  if (d.targetProfit !== undefined) {
    const retail = cost + cents(d.targetProfit);
    const peer = retail - cents(discount);
    add('retail', 'retail', retail);
    add('wholesale', 'wholesale', peer < cost ? cost : peer);
    add('agentBase', 'agent', peer < cost ? cost : peer);
    return result;
  }
  for (const channel of ['retail', 'wholesale', 'agent']) {
    const key = channel === 'agent' ? 'agentBase' : channel;
    const amount = d[channel + 'Profit'];
    const margin = d[channel + 'Margin'];
    if (margin !== undefined) {
      if (amount !== undefined) fail(400, '同一渠道只能选择目标毛利或毛利率');
      const rate = cents(margin);
      if (rate >= 10000n) fail(400, '目标毛利率须小于 100%');
      if (cost === 0n && rate > 0n) fail(400, '零成本请按目标毛利或直接定价');
      // 毛利率按售价计算。先转基点再向上取整到分，确保建议价满足目标。
      const divisor = 10000n - rate;
      add(key, channel, (cost * 10000n + divisor - 1n) / divisor);
    } else if (amount !== undefined) {
      add(key, channel, cost + cents(amount));
    } else if (channel === 'agent' && result.wholesale !== undefined) {
      // TODO(confirm): 代理目标留空暂随批发目标。
      result.agentBase = result.wholesale;
      result.agentProfit = result.wholesaleProfit;
    }
  }
  return result;
}
module.exports = { suggest };
