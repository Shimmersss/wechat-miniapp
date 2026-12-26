const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { UNIT_TRANSITIONS, UNIT_STATUS } = require('../../../constants/status');
const { can } = require('../../../utils/permission');
const { display } = require('../../../utils/product-info');
const { money, storeTime } = require('../../../utils/format');

const PRICES = { retail: '零售价', wholesale: '批发价', agentBase: '代理底价', cost: '成本' };
const FLAGS = { showInShop: '商城展示', sharePeer: '同行可见', shareAgent: '代理转发' };
const DOCUMENTS = {
  sale: ['销售单', ROUTES.SALES_DETAIL, [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW]],
  loan: ['借还单', ROUTES.LOAN_DETAIL, PERM.LOAN_MANAGE],
  repair: ['维修单', ROUTES.REPAIR_DETAIL, [PERM.REPAIR_HANDLE, PERM.REPAIR_CASH, PERM.REPAIR_QUOTE]],
  purchase: ['采购单', ROUTES.PURCHASE_DETAIL, [PERM.PURCHASE_MANAGE, PERM.ACCEPTANCE]],
  agent: ['代理订单', ROUTES.AGENT_ORDERS_ADMIN, [PERM.SALES_CREATE, PERM.AGENT_REVIEW, PERM.AGENT_SETTLE]]
};
const MOVEMENTS = {
  inbound: '独立入库', acceptance: '采购验收', inventory_void: '删除库存设备', restock: '重新入库',
  loan_void: '借还单已删除', loan_out: '出借设备', loan_return: '出借归还', borrow_in: '借入设备',
  borrow_return: '归还借入设备', repair_order: '设备送修', repair_done: '维修结束', sales_order: '销售出库',
  refund: '退货退款', repair_cancel: '取消维修'
};

function documentLink(doc, user) {
  const meta = doc && DOCUMENTS[doc.type];
  if (!Array.isArray(meta) || !doc.id || !can(user, meta[2])) return null;
  const no = String(doc.no || doc.id).replace(/-/g, '');
  return { label: meta[0], suffix: no.slice(-8).toUpperCase(), route: meta[1],
    query: doc.type === 'agent' ? { orderId: doc.id } : { id: doc.id } };
}

function movementName(row) {
  if (row.docType === 'audit') return row.action;
  if (row.docType === 'inventory_withdrawal') return row.to === 'withdrawn' ? '移出可售库存' : '恢复可售库存';
  if (row.docType === 'agent_order') return row.to === 'locked' ? '代理订单锁定' : '解除订单锁定';
  if (row.docType === 'recheck') return row.to === 'in_stock' ? '复检通过' : '复检未通过';
  return MOVEMENTS[row.docType] || '库存变动';
}

function movement(row, user) {
  const from = UNIT_STATUS[row.from]?.label;
  const to = UNIT_STATUS[row.to]?.label;
  const changes = (row.changes || []).filter(x => PRICES[x.key] || FLAGS[x.key]).map(change => ({
    ...change, isPrice: !!PRICES[change.key], label: PRICES[change.key] || FLAGS[change.key]
  }));
  const log = row.docType === 'audit' && can(user, PERM.AUDIT_VIEW) && /^a-[1-9][0-9]*$/.test(row.key);
  const link = log ? { label:'操作明细', suffix:'', route:ROUTES.AUDIT_DETAIL, query:{id:row.key.slice(2)} }
    : documentLink(row.document, user);
  return {
    key: row.key || 's-' + row.id, title: movementName(row), audit: row.docType === 'audit',
    at: storeTime(row.time), operator: row.operator, from, to, status: row.to,
    reason: row.reason, changes, link
  };
}

function info(detail) {
  const files = detail.publicImages || [];
  const cover = files.find(file => file.mediaType !== 'video') || files.find(file => file.posterUrl);
  const hidden = new Set(['supplier', 'internalNote', 'publicImages', 'receipt', 'imei1', 'imei2', 'serialNo']);
  const specs = [];
  const facts = [];
  const primary = new Set(['ram', 'storage', 'color', 'version', 'battery', 'grade']);
  const labels = { warrantyUntil: '官保到期', shopWarranty: '店铺保修', idLock: 'ID 锁', repairStatus: '拆修情况' };
  const media = [];
  const add = (key, label, value) => {
    if (hidden.has(key)) return;
    let text = display(key, value);
    if (key === 'shopWarranty' && text && /^\d+$/.test(text)) text = Number(text) === 0 ? '无店保' : text + ' 天';
    if (text) {
      const target = primary.has(key) ? specs : facts;
      target.push({ key, label: labels[key] || label, text });
      hidden.add(key);
    }
  };
  if (detail.condition) add('condition', '新旧状态', detail.condition === 'new' ? '全新' : '二手');
  for (const [key, label] of [['storage', '存储容量'], ['ram', '运行内存'], ['color', '机身颜色'],
    ['grade', '成色'], ['battery', '电池健康'], ['version', '版本']]) add(key, label, detail[key]);
  for (const field of detail.parameters || []) {
    if (hidden.has(field.key)) continue;
    if (field.type !== 'image') add(field.key, field.label, field.value);
    else {
      const items = (field.value || []).filter(f => f.scope === 'public' && f.url);
      if (items.length) media.push({ key: field.key, label: field.label, files: items });
    }
  }
  const priority = ['warrantyUntil', 'shopWarranty', 'repairStatus', 'activation', 'idLock', 'networkLock'];
  const rank = key => priority.includes(key) ? priority.indexOf(key) : priority.length;
  facts.sort((a, b) => rank(a.key) - rank(b.key));
  if (facts.length < 2) facts.push(...specs.splice(0));
  return {
    facts, specs, media, cover: cover?.posterUrl || cover?.url || '', fileCount: files.length,
    fileSummary: [detail.ram, detail.storage, detail.color, detail.version].filter(Boolean).join(' · '),
    quality: [detail.condition === 'new' ? '全新' : detail.grade || (detail.condition === 'used' ? '二手' : ''),
      display('battery', detail.battery) && '电池 ' + display('battery', detail.battery)].filter(Boolean).join(' · '),
    received: storeTime(detail.createdAt),
    canReveal: !!(detail.imei1 || detail.imei2 || detail.serialNo),
    widePrice: [detail.cost, detail.agentBase, detail.wholesale].some(value => Number(value) >= 1000000)
  };
}

function actions(detail, user, ledger) {
  const boss = user.role === 'boss', own = detail.ownership === 'own';
  const stock = detail.status === 'in_stock', sold = own && detail.status === 'sold';
  const transitions = UNIT_TRANSITIONS[detail.status] || {};
  const inbound = can(user, PERM.INBOUND);
  const canPrice = stock && can(user, PERM.PRICE_EDIT);
  const canEdit = own && (stock && (inbound || (detail.cost !== undefined && canPrice)) || sold && boss && inbound);
  const canAlbum = own && stock && inbound;
  const canShare = stock && can(user, PERM.SHARE);
  const canLabel = can(user, PERM.LABEL_PRINT);
  const enabled = new Set(detail.availableActions || []);
  const canRecheck = can(user, PERM.ACCEPTANCE) && enabled.has('recheck');
  const canSell = can(user, PERM.SALES_CREATE) && transitions.sold === 'sales_order' && own;
  const canRestore = boss && typeof detail.withdrawalCycle === 'string';
  const loan = detail.loan && documentLink({ ...detail.loan, type: 'loan' }, user);
  const last = ledger.find(item => !item.audit);
  const link = loan || (last && last.status === detail.status && last.link) || null;
  let primary = null;
  if (canSell) primary = { key: 'sell', label: '加入收银单' };
  else if (canRecheck) primary = { key: 'recheck', label: '填写复检' };
  else if (canRestore && !stock) primary = { key: 'withdraw', label: '恢复可售' };
  else if (link && (!stock || loan)) primary = { key: 'document', label: '查看' + link.label };
  else if (canLabel) primary = { key: 'label', label: '打印标签' };
  else if (canEdit) primary = { key: 'edit', label: '编辑资料' };
  const quick = [];
  if (canLabel && primary?.key !== 'label') quick.push({ key: 'label', label: '标签', icon: 'tag' });
  const peerOnly = !detail.flags?.showInShop && detail.flags?.sharePeer && user.visibleFields?.includes('wholesalePrice');
  if (canShare && (detail.flags?.showInShop || peerOnly)) {
    quick.push({ key: 'share', label: '分享', icon: 'send' });
  }
  const more = [];
  if (canEdit && primary?.key !== 'edit') more.push({ key: 'edit', label: '编辑设备资料' });
  if (canAlbum) more.push({ key: 'media', label: '管理实拍' });
  if (can(user, PERM.LOAN_MANAGE) && transitions.loaned_out && own && !detail.loan) more.push({ key: 'lend', label: '出借给同行' });
  if (can(user, PERM.REPAIR_HANDLE) && stock && own) more.push({ key: 'repair', label: '本店设备送修' });
  if (own && inbound && transitions.in_stock === 'restock' && typeof detail.restockToken === 'string') more.push({ key: 'restock', label: '重新入库' });
  if (sold && boss && typeof detail.soldArchiveToken === 'string') more.push({ key: 'archive', label: detail.soldArchived ? '恢复到已售列表' : '归档已售设备' });
  if (canRestore && stock) more.push({ key: 'withdraw', label: '移出可售库存', caution: true });
  if (boss && enabled.has('void')) more.push({ key: 'remove', label: '删除库存设备', caution: true });
  if (more.length) quick.push({ key: 'more', label: '更多', icon: 'more' });
  return { primary, quick, more, link, canPrice, canEdit, canShare, canAlbum, canRecheck, channel: peerOnly ? 'peer' : 'customer' };
}

function priceDraft(detail) {
  const rows = Object.keys(PRICES).filter(key => key !== 'cost' && detail[key] != null)
    .map(key => ({ key, label: PRICES[key], old: detail[key], value: String(detail[key]) }));
  return { rows, priceVersion: detail.priceVersion };
}

function priceChange(draft) {
  const patch = { priceVersion: draft.priceVersion }, lines = [];
  for (const row of draft.rows) {
    const value = String(row.value).trim();
    if (!/^\d{1,12}(\.\d{1,2})?$/.test(value)) throw new Error(row.label + '须为非负金额，最多两位小数');
    if (Number(value) === Number(row.old)) continue;
    lines.push(row.label + '从 ¥' + money(row.old) + ' 改为 ¥' + money(value));
    patch[row.key] = value;
  }
  if (!lines.length) throw new Error('价格未修改');
  return { patch, content: lines.join('\n') };
}

module.exports = { PRICES, FLAGS, movement, info, actions, priceDraft, priceChange };
