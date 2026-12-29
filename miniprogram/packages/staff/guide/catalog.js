const { PERM } = require('../../../constants/roles');
const { isStaff, can } = require('../../../utils/permission');
const ROUTES = require('../../../constants/routes');
const { forUser } = require('../dashboard/tools');
const { entries } = require('./entries');

const fixed = [
  { key:'profile', text:'员工中心', icon:'guide', url:ROUTES.STAFF_PROFILE },
  { key:'dashboard', text:'工作台', icon:'done', url:ROUTES.DASHBOARD, perm:PERM.DASHBOARD_VIEW },
  { key:'report', text:'经营报表', icon:'report', url:ROUTES.STATS, perm:[PERM.DASHBOARD_VIEW,PERM.STATS_VIEW] }
];
const preferred = {
  boss:['report','team','restock','audit'], manager:['agenda','visit','refund','team'],
  sales:['checkout','visit','hold','share'], warehouse:['inspect','single','label','count'],
  finance:['settle','report','refund','receipt'], purchaser:['order','parcels','inspect','supplier'],
  engineer:['intake','service','find']
};

const fold = raw => (raw.normalize ? raw.normalize('NFKC') : raw).toLowerCase().trim();
function available(user) {
  if (!isStaff(user) || !can(user,Object.values(PERM))) return [];
  const tools = [...forUser(user), ...fixed.filter(tool => can(user,tool.perm))];
  const links = new Map(tools.map(tool => [tool.key,tool]));
  return entries.filter(row => links.has(row.tool) && can(user,row.perm) && (!row.also || links.has(row.also)))
    .map(row => {
      const target = links.get(row.tool);
      return { ...row, label:target.text, icon:target.icon || target.key, url:target.url,
        search: [row.title,row.words + ' ' + target.text + ' ' + row.group,row.steps.join(' ') + ' ' + row.note].map(fold) };
    });
}
function brief(row) {
  return { id:row.id, group:row.group, title:row.title, icon:row.icon, label:row.label };
}
function suggested(list, role) {
  const order = [...(preferred[role] || []),'organize','find','access','privacy'];
  return order.map(id => list.find(row => row.id === id)).filter(Boolean).slice(0,3).map(brief);
}
const vocabulary = Array.from(new Set(entries.flatMap(row => row.words.split(' '))))
  .filter(word => word.length > 1).sort((a,b) => b.length-a.length);

// 连写的“重打小票”“库存盘点”也能匹配分散在同一条里的两个词。无法完整拆分时保留原词。
function splitKnown(term) {
  const parts = [];
  for (let i=0; i<term.length;) {
    const word = vocabulary.find(item => term.startsWith(item,i));
    if (!word) return [term];
    parts.push(word);
    i += word.length;
  }
  return parts;
}
function words(input) {
  return fold(input).replace(/怎么做|怎么办|怎么|如何|为什么|在哪[儿里]?|可以|请问|能否|吗|呢|[?？!！,，。和、]/g,' ')
    .split(/\s+/).filter(Boolean).flatMap(splitKnown);
}
// 搜标题、常用叫法和步骤正文。查询只留在本页面，不写搜索历史，也不传给服务端。
function search(list, input, group) {
  const terms = words(input);
  const hits = [];
  for (const row of list) {
    if (group && row.group !== group) continue;
    const positions = terms.map(term => row.search.findIndex(value => value.includes(term)));
    if (positions.includes(-1)) continue;
    hits.push({ row, score:positions.reduce((total,n) => total + n,0) });
  }
  hits.sort((a,b) => a.score - b.score);
  return hits.map(hit => brief(hit.row));
}

module.exports = { available, suggested, search };
