/** 扫码封装：IMEI 条码 / 运单号 / 设备标签 */
const { isImei, normalizeSerial } = require('./validate');
const { decodeDeviceLabel } = require('./device-label-code');

function scan({ onlyFromCamera = true, scanType = ['barCode', 'qrCode'] } = {}) {
  return new Promise((resolve, reject) => {
    wx.scanCode({
      onlyFromCamera,
      scanType,
      success: (res) => resolve(typeof res?.result === 'string' ? res.result.trim() : ''),
      fail: reject
    });
  });
}

/** 只接受单个完整条码。遇到两组双卡号码或更长的数字不能猜哪一段是 IMEI。 */
function imeiValue(raw) {
  const value = String(raw || '').trim();
  const explicit = value.match(/^IMEI(?:[12](?:\s*[:：#-]|\s+)|\s*[:：#-]?)\s*(\d{15})$/i);
  if (explicit) return explicit[1];
  const matches = value.match(/(?:^|\D)\d{15}(?!\d)/g);
  return matches?.length === 1 ? matches[0].slice(-15) : value;
}

/** “SN”本身可能是序列号的一部分。只有明确分隔符或 S/N 才视作字段名。 */
function serialValue(raw) {
  const value = String(raw || '').trim().replace(/^(?:S\/N\s*[:：#]?\s*|(?:SN|SERIAL(?:\s*NO\.?)?)(?:\s*[:：#]\s*|\s+))/i, '');
  return normalizeSerial(value);
}

function scanImei() {
  return scan().then(raw => {
    const imei = imeiValue(raw);
    return { imei, valid: isImei(imei), raw };
  });
}

function scanSerial() {
  return scan().then(raw => ({ serialNo: serialValue(raw), raw }));
}

/** 内部设备标签只编码设备 ID；IMEI 文本标签去掉明确前缀，不截取任意长数字。 */
function unitCode(raw) {
  const value = String(raw || '').trim();
  const match = value.match(/^IMEI[12]?\s*[:：]?\s*(\d{15})$/i);
  return match ? match[1] : decodeDeviceLabel(value);
}
module.exports = { scan, scanImei, scanSerial, unitCode, imeiValue, serialValue };
