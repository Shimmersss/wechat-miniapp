// 97 是小票前缀，98 保留给设备标签。两者均长于普通串码。
// 只编码已印在顾客联上的销售单号。扫回原单仍经员工身份和权限核验。
function encodeTicket(no) {
  if (!/^SO[0-9a-f]{32}$/.test(no||'')) return '';
  return '97'+BigInt('0x'+no.slice(2)).toString(10).padStart(40,'0');
}
function readTicket(raw) {
  const value=String(raw||'').trim();
  if (!/^97\d{40}$/.test(value)) return '';
  const hex=BigInt(value.slice(2)).toString(16);
  if (hex.length>32) return '';
  return hex.padStart(32,'0').replace(/^(........)(....)(....)(....)(............)$/,'$1-$2-$3-$4-$5');
}
module.exports={encodeTicket,readTicket};
