/** 顾客端首页自定义内容：字段与限制和服务端 cloudfunctions/common/shop-home.js 一致。 */
const LIMITS = { blocks: 10, title: 20, body: 300, caption: 30 };
const POSITION_OPTIONS = [
  { value: 'top', label: '搜索框下方' },
  { value: 'middle', label: '品牌入口下方' }
];
const TONE_OPTIONS = [
  { value: 'plain', label: '普通' },
  { value: 'accent', label: '醒目' }
];

/** 块标识只用于区分列表项，本机生成即可。 */
function newBlockId() {
  return (Date.now().toString(36) + Math.random().toString(36).slice(2, 8)).slice(0, 16);
}

function newTextBlock() {
  return { id: newBlockId(), type: 'text', enabled: true, position: 'top', title: '', body: '', tone: 'plain' };
}

function newImageBlock(file) {
  return { id: newBlockId(), type: 'image', enabled: true, position: 'top', fileId: file.fileId, caption: '', imageUrl: file.url || '' };
}

/** 提交前去掉只用于显示的 imageUrl，并检查必填内容；返回 { blocks } 或 { error }。 */
function prepareForSave(blocks) {
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.type === 'text') {
      const body = block.body.trim();
      if (!body) return { error: `第 ${i + 1} 块文字还没有填写正文` };
      out.push({ id: block.id, type: 'text', enabled: block.enabled, position: block.position, title: block.title.trim(), body, tone: block.tone });
    } else {
      out.push({ id: block.id, type: 'image', enabled: block.enabled, position: block.position, fileId: block.fileId, caption: block.caption.trim() });
    }
  }
  return { blocks: out };
}

module.exports = { LIMITS, POSITION_OPTIONS, TONE_OPTIONS, newTextBlock, newImageBlock, prepareForSave };
