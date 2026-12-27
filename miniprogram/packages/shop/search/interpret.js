// 只把明确写出的条件组成备选查询。原输入的检索照常执行，用户选中后才应用筛选。
const { showBattery, priceError, tagsFor, EMPTY_FILTERS } = require('../../../utils/shop-filter');
const { GRADE_OPTIONS } = require('../../../constants/status');

const fold = text => (text.normalize ? text.normalize('NFKC') : text).trim();
const amount = String.raw`(\d{1,9}(?:\.\d{1,2})?)\s*(千|万|[kK])?`;
const upper = new RegExp(String.raw`(?:不超过|最高(?:价)?|预算(?:在|为)?|<=|≤)\s*[¥￥]?\s*` + amount + String.raw`\s*(?:元|块)?\s*(?:以[内下])?(?![.\d%])`, 'g');
const lower = new RegExp(String.raw`(?:最低价?|不低于|>=|≥)\s*[¥￥]?\s*` + amount + String.raw`\s*(?:元|块)?\s*(?:以上)?(?![.\d%])`, 'g');
const suffix = new RegExp(String.raw`(^|[^\d.])[¥￥]?\s*` + amount + String.raw`\s*(?:元|块)?\s*(以内|以下|以上|起)`, 'g');
const range = new RegExp(String.raw`(^|[^\d.])(?:预算)?\s*[¥￥]?\s*` + amount + String.raw`\s*(?:元|块)?\s*[-–—~至到]\s*[¥￥]?\s*` + amount + String.raw`\s*(?:元|块)?(?![.\d%])`, 'g');

function budget(value, unit) {
  // 只解析用户的价格范围，不涉及商品报价。
  const [whole, part = ''] = value.split('.');
  const scale = unit === '万' ? 10000 : unit ? 1000 : 1;
  const cents = Number(whole + (part + '00').slice(0, 2)) * scale;
  return String(cents / 100);
}

function interpret(raw, filters = EMPTY_FILTERS) {
  const original = raw.trim();
  if (!original || original.length > 100 || /[\u0000-\u001f]/.test(original)) return null;
  // 容量前的逗号是分隔符，如 “16，256GB”。仅有明确金额语境时合并千位。
  let text = fold(original)
    .replace(/(?:预算|最低价?|最高价?|不超过|不低于|[¥￥≤≥=])\s*(?:[¥￥]\s*)?\d{1,3}(?:,\d{3})+(?!\d|\s*[gGtT])/g, n => n.replace(/,/g,''))
    .replace(/\d{1,3}(?:,\d{3})+(?=(?:\.\d{1,2})?\s*(?:元|块|以内|以下|以上|起|[-–—~至到]))/g, n => n.replace(/,/g,''))
    .replace(/([-–—~至到])\s*\d{1,3}(?:,\d{3})+(?!\d|\s*[gGtT])/g, n => n.replace(/,/g,''))
    .replace(/[,、;；]/g, ' ');
  const changes = {};
  let invalid = false;
  function take(key, value) {
    if (changes[key] !== undefined && value !== changes[key]) invalid = true;
    changes[key] = value;
    return ' ';
  }

  // 先识别电池，避免把百分比中的大于等于号理解为最低价。
  text = text.replace(/电池(?:健康(?:度)?)?\s*(?:不低于|不少于|至少|>=|≥)?\s*(\d{1,3})\s*%?\s*(?:以上|及以上|\+)?(?![.\d%]|\s*(?:以下|以内|及以下|至|到|[-–—~]))/g, (_, value) => {
    if (!showBattery(filters) || Number(value) > 100 || !Number(value)) invalid = true;
    return take('batteryMin', String(Number(value)));
  });
  if (/电池|%/.test(text)) return null;
  text = text.replace(range, (match, prefix, from, a, to, b) => {
    // “4 到 6 千”两个端点共用千元单位。避免误拆 “12-16” 这类型号。
    if (!a && b && Number(from) <= Number(to) && Number(to) < 100) a = b;
    if ((!a && Number(from) < 100) || (!b && Number(to) < 100)) return match;
    take('priceMin', budget(from,a));
    return prefix + take('priceMax', budget(to,b));
  }).replace(upper, (_,value,unit) => take('priceMax', budget(value,unit)))
    .replace(lower, (_,value,unit) => take('priceMin', budget(value,unit)))
    .replace(suffix, (_,prefix,value,unit,cue) => prefix + take(['以上','起'].includes(cue) ? 'priceMin' : 'priceMax', budget(value,unit)));
  if (/(?:准新|\d{1,2}成?新)\s*(?:及?以上|及?以下|起)|(?:全新|新机|二手)\s*(?:以外|除外)/.test(text)) return null;
  text = text.replace(/全新|新机|二手/g, word => take('condition', word === '二手' ? 'used' : 'new'));
  text = text.replace(/准新|\d{1,2}成?新/g, word => GRADE_OPTIONS.includes(word) ? take('grade',word) : word);

  // 容量须在本次查询的公开选项中找到对应值后才能作为筛选，5G 等网络名称保留。
  const capacities = [];
  text = text.replace(/(^|[^\d.])((?:16|32|64|128|256|512|1024|2048)\s*[gG]|(?:1|2|4|8|16)\s*[tT])[bB]?(?![a-zA-Z])/g,
    (_, before, value) => {
      capacities.push(capacity(value));
      return before + ' ';
    });
  if (capacities.length > 1 || invalid) return null;
  const storage = capacities[0] || '';
  // 连写型号拆成可搜索的部件，保留原有数字、标点和不认识的词。
  const keyword = text
    .replace(/(苹果|华为|荣耀|小米|红米|三星|一加|真我|魅族)(?=[a-z\d])/gi, '$1 ')
    .replace(/(iphone|ipad|watch|mate|pura|nova|redmi|galaxy|pixel|xiaomi|oppo|vivo|honor)(?=\d)/gi, '$1 ')
    .replace(/(^|[^\d])(\d{1,3})\s*(?:pro\s*max|pm)(?![a-z])/gi, '$1$2 Pro Max ')
    .replace(/(\d)(plus|pro|ultra|max|mini|air)(?![a-z])/gi, '$1 $2 ')
    .replace(/\s\+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (keyword.length > 100 || (!Object.keys(changes).length && !storage && keyword.toLowerCase() === original.toLowerCase())) return null;
  if (!keyword && !Object.keys(changes).length && !storage) return null;
  if (priceError(changes.priceMin || '',changes.priceMax || '')) return null;
  const draft = { ...filters, ...changes };
  if (storage) draft.storage = '';
  if (priceError(draft.priceMin,draft.priceMax)) return null;
  return { original, keyword, draft, changes, storage };
}

function capacity(value) {
  return fold(String(value)).replace(/\s+/g, '').toUpperCase().replace(/([GT])B$/, '$1');
}

function proposals(idea, facts, base) {
  if (!facts?.total) return [];
  const options = idea.storage
    ? (facts.values?.storage || []).filter(s => s.count > 0 && capacity(s.value) === idea.storage)
    : [{ value:'', count:facts.total }];
  return options.map(option => {
    const filters = { ...idea.draft };
    const changes = { ...idea.changes };
    if (option.value) changes.storage = filters.storage = option.value;
    const replacing = Object.keys(changes).some(k => base[k] && base[k] !== changes[k]);
    const chips = tagsFor({ ...EMPTY_FILTERS, ...changes });
    if (idea.keyword) chips.unshift({ key:'keyword', label:idea.keyword });
    return { filters, keyword:idea.keyword, chips, count:option.count, replacing };
  }).slice(0,3);
}

module.exports = { interpret, proposals };
