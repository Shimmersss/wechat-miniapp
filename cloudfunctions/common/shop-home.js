/**
 * 顾客端首页自定义内容：校验老板保存的块，并为顾客端/后台签名图片。
 * 结构与小程序 packages/staff/shop-home/config.js 一致：
 *   { blocks: [{ id, type: 'text', enabled, position, title, body, tone }
 *            | { id, type: 'image', enabled, position, fileId, caption }] }
 */
const { fail } = require('./gateway');
const { resolveFiles } = require('./stock-files');

const POSITIONS = ['top', 'middle'];
const TONES = ['plain', 'accent'];
const LIMITS = { blocks: 10, title: 20, body: 300, caption: 30 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every(key => key in value);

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
  if (block.type === 'text') {
    if (!sameKeys(block, ['id', 'type', 'enabled', 'position', 'title', 'body', 'tone'])) fail(400, '文字块字段不完整');
    if (!TONES.includes(block.tone)) fail(400, '文字块样式无效');
    return {
      ...base,
      title: blockText(block.title, '标题', 0, LIMITS.title),
      body: blockText(block.body, '正文', 1, LIMITS.body, true),
      tone: block.tone
    };
  }
  if (block.type === 'image') {
    if (!sameKeys(block, ['id', 'type', 'enabled', 'position', 'fileId', 'caption'])) fail(400, '图片块字段不完整');
    if (typeof block.fileId !== 'string' || !UUID.test(block.fileId)) fail(400, '图片标识无效');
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
