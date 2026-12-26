/**
 * 顾客端首页自定义内容：校验老板保存的块，并为顾客端/后台签名图片。
 * 与小程序 packages/staff/shop-home/config.js 一致。两类都支持 startAt、endAt、keyword。
 *   { blocks: [{ id, type: 'text', enabled, position, title, body, tone }
 *            | { id, type: 'image', enabled, position, fileId, caption }] }
 */
const { fail } = require('./gateway');
const { resolveFiles } = require('./stock-files');

const POSITIONS = ['top', 'middle'];
const TONES = ['plain','accent','ink'];
const LIMITS = { blocks: 10, title: 20, body: 300, caption: 30 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value, keys, extra=[]) => keys.every(key=>Object.prototype.hasOwnProperty.call(value,key))
  && Object.keys(value).every(k=>keys.includes(k) || extra.includes(k));
const options=['startAt','endAt','keyword'];

// 时间字段只接受北京时间分钟。用 UTC 校验日历有效性，避免运行环境时区影响。
function minute(value) {
  if (typeof value!=='string' || !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d$/.test(value) ||
    !Number.isFinite(Date.parse(value+'Z')) || new Date(value+'Z').toISOString().slice(0,16)!==value)
    fail(400,'海报展示时间无效');
  return value;
}

/** 单行文字不允许控制字符；正文允许换行，最多连续两个空行。 */
function blockText(value, label, min, max, multiline = false) {
  if (typeof value !== 'string') fail(400, `${label}格式无效`);
  const text = multiline ? value.replace(/\r\n?/g, '\n').trim().replace(/\n{3,}/g, '\n\n') : value.trim();
  const banned = multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (text.length < min || text.length > max || banned.test(text)) fail(400, `${label}需为 ${min}～${max} 个字`);
  return text;
}

function normalizeBlock(block) {
  if (!isObject(block)) fail(400, '首页内容格式无效');
  if (typeof block.id !== 'string' || !/^[a-z0-9]{4,20}$/.test(block.id)) fail(400, '首页内容标识无效');
  if (typeof block.enabled !== 'boolean' || !POSITIONS.includes(block.position)) fail(400, '首页内容显示设置无效');
  const base = { id: block.id, type: block.type, enabled: block.enabled, position: block.position };
  if (block.startAt!==undefined) base.startAt=minute(block.startAt);
  if (block.endAt!==undefined) base.endAt=minute(block.endAt);
  if (base.startAt && base.endAt && base.startAt>=base.endAt) fail(400,'结束时间应晚于开始时间');
  if (block.keyword!==undefined) {
    base.keyword=blockText(block.keyword,'关联搜索词',1,40).normalize('NFKC').trim();
    if (!base.keyword || base.keyword.length>40 || /[:?&=#/\\]/.test(base.keyword)) fail(400,'只能关联店内搜索词');
  }
  if (block.type === 'text') {
    if (!sameKeys(block, ['id', 'type', 'enabled', 'position', 'title', 'body', 'tone'],options)) fail(400, '文字块字段不完整');
    if (!TONES.includes(block.tone)) fail(400, '文字块样式无效');
    return {
      ...base,
      title: blockText(block.title, '标题', 0, LIMITS.title),
      body: blockText(block.body, '正文', 1, LIMITS.body, true),
      tone: block.tone
    };
  }
  if (block.type === 'image') {
    if (!sameKeys(block, ['id', 'type', 'enabled', 'position', 'fileId', 'caption'],[...options,'fit'])) fail(400, '图片块字段不完整');
    if (typeof block.fileId !== 'string' || !UUID.test(block.fileId)) fail(400, '图片标识无效');
    if (block.fit!==undefined) {
      if (!['contain','cover'].includes(block.fit)) fail(400,'图片显示设置无效');
      base.fit=block.fit;
    }
    return { ...base, fileId: block.fileId.toLowerCase(), caption: blockText(block.caption, '图片说明', 0, LIMITS.caption) };
  }
  fail(400, '首页内容类型无效');
}

function normalizeShopHome(input) {
  if (!isObject(input) || !sameKeys(input, ['blocks'])) fail(400, '首页内容格式无效');
  if (!Array.isArray(input.blocks) || input.blocks.length > LIMITS.blocks) fail(400, `首页内容最多 ${LIMITS.blocks} 块`);
  const blocks = input.blocks.map(normalizeBlock);
  if (new Set(blocks.map(block => block.id)).size !== blocks.length) fail(400, '首页内容标识重复');
  return { blocks };
}

/** 为图片块签名公开图片地址（imageUrl）；图片已不存在时顾客端不返回该块，后台保留并留空地址。 */
async function signBlocks(blocks, { keepMissing = false } = {}) {
  const holders = blocks.map(block => (block.type === 'image'
    ? { attached: [{ id: block.fileId, scope: 'public' }] } : null));
  const rows = holders.filter(Boolean);
  if (rows.length) await resolveFiles(rows, null);
  return blocks
    .map((block, i) => (holders[i] ? { ...block, imageUrl: holders[i].attached[0]?.resolved_url || '' } : block))
    .filter(block => keepMissing || block.type !== 'image' || block.imageUrl);
}

module.exports = { normalizeShopHome, signBlocks, LIMITS };
