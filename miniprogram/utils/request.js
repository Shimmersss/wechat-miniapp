/**
 * 统一请求层。
 * 约定后端响应信封：{ code: 0, data: any, message: string }，code !== 0 视为业务错误。
 * 每个请求自动带上：登录令牌、渠道身份（分享来源）、匿名访客 ID。
 * 价格、成本、库存一律以服务端返回为准，前端提交的金额只作为“意图”，服务端必须重新计算。
 */
const config = require('../config/index');
const channel = require('./channel');
const events = require('./events');

const { storageKeys } = config;

class ApiError extends Error {
  constructor(code, message, data) {
    super(message || '请求失败');
    this.code = code;
    this.data = data;
  }
}

function buildHeaders(extra) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  const token = wx.getStorageSync(storageKeys.token);
  if (token) headers.Authorization = `Bearer ${token}`;
  const ch = channel.getHeaderValue();
  if (ch && !Object.prototype.hasOwnProperty.call(extra || {}, 'X-Channel')) headers['X-Channel'] = ch;
  const vid = wx.getStorageSync(storageKeys.visitorId);
  if (vid) headers['X-Visitor-Id'] = vid;
  return headers;
}

function handleError(err, showError, authorization) {
  if (err.code === 401 && authorization === `Bearer ${wx.getStorageSync(storageKeys.token)}`) {
    wx.removeStorageSync(storageKeys.token);
    events.emit('auth:expired');
  }
  if (showError) {
    wx.showToast({ title: err.message || '网络异常，请稍后重试', icon: 'none' });
  }
}

/**
 * @param {object} options
 * @param {string} options.url      以 / 开头的相对路径，如 /shop/units
 * @param {string} [options.method] GET | POST | PUT | PATCH | DELETE
 * @param {object} [options.data]
 * @param {boolean} [options.loading]   是否显示 loading
 * @param {boolean} [options.showError] 失败时是否自动 toast，默认 true
 * @param {boolean} [options.optionalSession] 公开接口在会话失效时重试一次匿名请求
 * @param {boolean} [options.requireSession] 需要账号的操作在调用前按需建立会话
 */
function request(options) {
  const { url, method = 'GET', data: rawData = {}, loading = false, showError = true, header, optionalSession, requireSession } = options;
  const data = method === 'GET' ? clean(rawData) : rawData;
  if (loading) wx.showLoading({ title: '加载中', mask: true });

  let authorization;
  const done = (promise) =>
    promise
      .catch(async (err) => {
        const apiErr = err instanceof ApiError ? err : await transportError(err);
        handleError(apiErr, showError, authorization);
        throw apiErr;
      })
      .finally(() => loading && wx.hideLoading());

  function send(headers) {
    if (config.useCloud) return callCloud({ url, method, data, headers });

    return new Promise((resolve, reject) => {
      wx.request({
        url: config.baseUrl + url,
        method,
        data,
        timeout: config.timeout,
        header: headers,
        success: (res) => {
          if (res.statusCode >= 400) {
            return reject(responseError(res));
          }
          try {
            resolve(unwrap(res.data));
          } catch (e) {
            reject(e);
          }
        },
        fail: reject
      });
    });
  }

  return done((async () => {
    if (requireSession) await require('./auth').ensureWechatSession();
    const headers = buildHeaders(header);
    authorization = headers.Authorization;
    try {
      const result = await send(headers);
      if (headers.Authorization && method !== 'GET' && !/^\/(auth|visits)(\/|$)/.test(url)) {
        events.emit('business:changed');
      }
      return result;
    } catch (err) {
      const invalidSession = err.code === 401;
      const sessionUnavailable = err.code === 503 && err.message === '会话服务暂不可用';
      if (!optionalSession || !headers.Authorization || (!invalidSession && !sessionUnavailable)) throw err;
      if (invalidSession) handleError(err, false, authorization);
      authorization = undefined;
      const { Authorization, ...guestHeaders } = headers;
      return send(guestHeaders);
    }
  })());
}

// 已迁移到云开发的接口：路径第一段 → 云函数名。未登记的路径直接报错，不回退旧服务器
const CLOUD_FUNCTIONS = {
  auth: 'auth', shop: 'shop', staff: 'staff-admin', roles: 'staff-admin', stats: 'staff-reports', 'audit-logs': 'staff-reports', 'staff/dashboard': 'staff-reports', agent: 'agent', share: 'agent', 'customer-requests': 'customer', visits: 'customer',
  'shop/shares': 'agent', 'shop/orders': 'customer', 'shop/requests': 'customer',
  'shop/contact-options': 'customer', 'shop/consults': 'customer', 'shop/appointments': 'customer',
  'admin/agent-settings': 'agent', 'admin/agent-applications': 'agent', 'admin/agents': 'agent', 'admin/agent-orders': 'agent', 'admin/agent-earnings': 'agent',
  catalog: 'staff-stock', models: 'staff-stock', templates: 'staff-stock',
  suppliers: 'staff-stock', 'purchase-orders': 'staff-stock', shipments: 'staff-stock',
  acceptances: 'staff-stock', inbound: 'staff-stock', pricing: 'staff-stock',
  units: 'staff-stock', 'label-template': 'staff-stock', 'shop-sort': 'staff-stock', stocktakes: 'staff-stock', 'stocktake-sessions': 'staff-stock',
  sales: 'staff-sales', 'sales-orders': 'staff-sales', files: 'files', loans: 'staff-loans', 'repair-orders': 'staff-repair', 'repair-parts': 'staff-repair'
};
function httpErrorMessage(status) {
  if (status === 401) return '登录已失效，请重新登录';
  if (status === 404) return '后端接口未部署';
  return status >= 500 ? '服务器开小差了，请稍后重试' : '请求未完成，请稍后重试';
}

function responseError(res) {
  const body = res.data;
  if (typeof body?.code === 'number' && body.code !== 0 && typeof body.message === 'string' && body.message) {
    return new ApiError(res.statusCode, body.message, body.data);
  }
  if (res.statusCode >= 500) console.warn('[request] HTTP', res.statusCode, body?.message || '');
  return new ApiError(res.statusCode, httpErrorMessage(res.statusCode));
}

async function transportError(err) {
  const detail = String(err?.errMsg || err?.message || err || '');
  console.warn('[request]', detail);
  if (/-505005|FUNCTIONS_NOT_FOUND/i.test(detail)) return new ApiError(-1, '后端接口未部署');
  if (/domain list|合法域名/i.test(detail)) return new ApiError(-1, '云开发网关未加入小程序的 request 合法域名');
  if (err?.statusCode >= 500) return new ApiError(err.statusCode, httpErrorMessage(err.statusCode));
  const network = await new Promise(resolve => {
    if (typeof wx.getNetworkType !== 'function') return resolve();
    wx.getNetworkType({ success: resolve, fail: () => resolve() });
  });
  if (network?.networkType === 'none') return new ApiError(-1, '当前没有网络');
  if (/timeout|timed out/i.test(detail)) return new ApiError(-1, '连接服务器超时，请稍后重试');
  return new ApiError(-1, '网络不稳定，请检查网络后重试');
}

/** HTTPS 网关传输；身份依靠会话及 wx.login code 换取，禁止回退默认云环境。 */
function callCloud({ url, method, data, headers }) {
  const [path, query] = url.split('?');
  const segments = path.split('/').filter(Boolean);
  const name = CLOUD_FUNCTIONS[segments.slice(0, 2).join('/')] || CLOUD_FUNCTIONS[segments[0]];
  if (!name) return Promise.reject(new ApiError(501, '请求的服务暂不可用'));
  if (!config.cloudHttpBaseUrl)
    return Promise.reject(new ApiError(503, '未配置云开发网关，请运行 node scripts/configure-cloud-preview.js <网关域名>'));
  const params = { ...(query ? parseQuery(query) : {}), ...(data || {}) };
  if (config.cloudHttpBaseUrl) {
    const base = config.cloudHttpBaseUrl.replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base))
      return Promise.reject(new ApiError(503, '云开发 HTTPS 地址配置无效'));
    return new Promise((resolve, reject) => {
      wx.request({
        url: base + '/xiamu-' + name,
        method: 'POST',
        data: { path, method, data: params },
        header: headers,
        timeout: config.timeout,
        success: (res) => {
          if (res.statusCode >= 400 && res.data?.code === undefined)
            return reject(responseError(res));
          try {
            resolve(unwrap(res.data));
          } catch (e) {
            reject(e);
          }
        },
        fail: reject
      });
    });
  }
}

function parseQuery(query) {
  const out = {};
  query.split('&').forEach((pair) => {
    if (!pair) return;
    const [k, v = ''] = pair.split('=');
    out[decodeURIComponent(k)] = decodeURIComponent(v);
  });
  return out;
}

/** 去掉 undefined / null / 空字符串参数，避免 GET 拼出 status=undefined */
function clean(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const out = {};
  Object.keys(data).forEach((k) => {
    if (data[k] !== undefined && data[k] !== null && data[k] !== '') out[k] = data[k];
  });
  return out;
}

function unwrap(body) {
  if (!body || typeof body !== 'object') throw new ApiError(-1, '响应格式错误');
  if (body.code === -505005 || /FUNCTIONS_NOT_FOUND/.test(body.message || '')) {
    console.warn('[request]', body.message || String(body.code));
    throw new ApiError(body.code, '后端接口未部署');
  }
  if (body.code !== 0) throw new ApiError(body.code, body.message, body.data);
  return body.data;
}

/**
 * 文件上传。scope 区分公开设备照片(public)与内部收货凭证(internal)，服务端按 scope 分桶并控制访问权限。
 * @returns {Promise<{ fileId: string, url: string }>}
 */
async function upload(options) {
  try {
    return await sendUpload(options);
  } catch (err) {
    if (err.code === 401) throw err;
    console.warn('[upload]', err.errMsg || err.message);
    throw new ApiError(err.code, '上传未完成，请重试');
  }
}

function sendUpload({ filePath, scope = 'public', bizType = '', mediaType, posterId, size }) {
  if (config.useCloud) {
    return uploadCloud({ filePath, scope, bizType, mediaType, posterId, size });
  }
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: `${config.baseUrl}/files`,
      filePath,
      name: 'file',
      formData: { scope, bizType },
      header: buildHeaders(),
      success: (res) => {
        try {
          resolve(unwrap(JSON.parse(res.data)));
        } catch (e) {
          reject(e);
        }
      },
      fail: reject
    });
  });
}

/** 暂存签名只允许写本次对象；正式登记成功后才向页面返回文件。 */
async function uploadCloud({ filePath, scope, bizType, mediaType, posterId, size }) {
  const fs = wx.getFileSystemManager();
  const readBytes = () => new Promise((resolve, reject) => fs.readFile({ filePath, success: r => resolve(r.data), fail: reject }));
  const isValidBytes = (data) => !!data && Object.prototype.toString.call(data) === '[object ArrayBuffer]' && data.byteLength && data.byteLength <= 32 * 1024 * 1024;
  const knownSize = Number.isInteger(size) && size > 0 && size <= 32 * 1024 * 1024;
  const newKey = () => 'upload-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  const requestKey = newKey();
  const postIntent = (byteSize, key = requestKey) => request({
    url: '/files/upload-intent',
    method: 'POST',
    data: { scope, size: byteSize, bizType, requestKey: key, ...(mediaType ? { mediaType } : {}), ...(posterId ? { posterId } : {}) },
    showError: false
  });

  let intent;
  let bytes;
  if (knownSize && size <= 5 * 1024 * 1024) {
    // 小于等于 5MB（图片/封面）：读盘与 /upload-intent 并发，减少一次串行等待；guarded 避免 intent 提前报错时读盘产生未捕获异常。
    const readPromise = readBytes();
    readPromise.catch(() => {});
    intent = await postIntent(size);
    if (intent.file) return intent.file;
    bytes = await readPromise;
    if (!isValidBytes(bytes)) throw new ApiError(413, '文件须为1～32MB');
    if (bytes.byteLength !== size) {
      intent = await postIntent(bytes.byteLength, newKey());
      if (intent.file) return intent.file;
    }
  } else if (knownSize) {
    // 大于 5MB（视频）：先申请 upload-intent 再读盘，失败时不占用 20MB+ 内存。
    intent = await postIntent(size);
    if (intent.file) return intent.file;
    bytes = await readBytes();
    if (!isValidBytes(bytes)) throw new ApiError(413, '文件须为1～32MB');
    if (bytes.byteLength !== size) {
      intent = await postIntent(bytes.byteLength, newKey());
      if (intent.file) return intent.file;
    }
  } else {
    bytes = await readBytes();
    if (!isValidBytes(bytes)) throw new ApiError(413, '文件须为1～32MB');
    intent = await postIntent(bytes.byteLength);
    if (intent.file) return intent.file;
  }

  // signed PUT 不携带员工令牌，更不携带存储密钥。上传失败不会继续登记。
  await new Promise((resolve, reject) => wx.request({
    url: intent.uploadUrl, method: 'PUT', data: bytes,
    header: { 'Content-Type': 'application/octet-stream' }, timeout: 120000,
    success: r => r.statusCode >= 200 && r.statusCode < 300 ? resolve() : reject(new ApiError(r.statusCode, '文件传输失败，请重新上传')),
    fail: reject
  }));
  bytes = null;
  // 分段核验中的响应不是文件成功；只在最终登记完成后返回页面。
  for (let step = 0; step < 130; step++) {
    const result = await request({ url: '/files/' + encodeURIComponent(intent.uploadId) + '/complete', method: 'POST', data: {}, loading: false, showError: false });
    if (result.fileId) return result;
    if (!result.processing) throw new ApiError(500, '文件核验响应无效');
  }
  throw new ApiError(409, '文件核验未完成，请重试');
}

const http = {
  get: (url, data, opts) => request({ url, method: 'GET', data, ...opts }),
  post: (url, data, opts) => request({ url, method: 'POST', data, ...opts }),
  put: (url, data, opts) => request({ url, method: 'PUT', data, ...opts }),
  patch: (url, data, opts) => request({ url, method: 'PATCH', data, ...opts }),
  del: (url, data, opts) => request({ url, method: 'DELETE', data, ...opts })
};

module.exports = { request, upload, http, ApiError, transportError };
