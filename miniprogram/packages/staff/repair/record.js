const { PAYMENT_TYPES } = require('../../../constants/repair');
const { stamp, describe } = require('./common');
const api = require('../../../api/index');

const categories = { appearance:'检修照片', pickup:'交接凭证', payment:'收退款凭证', expense:'费用凭证' };
const entries = { create:'登记接修', update:'更新进度', transition:'阶段变更', close:'交机结单',
  quote:'报价记录', confirm:'确认方案', issue:'领用配件', return_parts:'退回配件' };
const types = { events:'维修记录', payments:'收支', summary:'工单' };
function record(row) {
  const groups = Object.keys(categories).filter(key => row.media[key]).map(key=>({
    key, label:categories[key], count:row.media[key]
  }));
  const tabs = ['summary','events',...(row.canCash ? ['payments'] : [])].map(key=>({ key, label:types[key] }));
  const result = describe(row);
  const canUpdate = row.active && row.canManage;
  const canClose = row.active && row.canCash && !row.waitingParts;
  return { ...result, tabs, groups, canUpdate, canClose,
    hasCost:row.totalCost != null, hasProfit:row.profit != null, hasCode:!!(row.serialMasked || row.imeiMasked),
    number:row.no.slice(-10).toUpperCase(), term:row.warrantyDays == null ? '未约定' :
      row.warrantyDays ? row.warrantyDays + ' 天 · 至 ' + row.warrantyUntil : '无质保' };
}
function journalItem(item) {
  const { action, kind, to } = item;
  const payment = !action || action === 'payment';
  const title = payment ? PAYMENT_TYPES[kind] || '收支记录' : to === 'cancelled' ? '取消维修' : entries[action] || '工单变更';
  const lines = [];
  if (item.assigned) lines.push('工程师 · ' + (item.engineer || '未分派'));
  if (item.waitingParts != null) lines.push(item.waitingParts ? '等待配件' : '不再等待配件');
  if (item.dateChanged) lines.push('预计完成 · ' + (item.expectedAt || '待定'));
  if (item.contactChanged) lines.push('已变更联系资料');
  if (item.fault) lines.push('故障 · ' + item.fault);
  if (item.diagnosis) lines.push(item.diagnosis);
  if (item.result) lines.push(item.result);
  if (item.quantity) lines.push('数量 · ' + item.quantity);
  const photos = (item.media || []).map(g=>({ ...g, label:categories[g.purpose] }));
  return { id:item.id, title, lines, photos, time:stamp(item.time), operator:item.operator || '门店员工',
    method:item.method || '', reason:item.reason && !['更新维修进度','确认交机结单','确认登记实际退款','确认取消维修'].includes(item.reason) ? item.reason : '',
    showAmount:item.amount != null && (payment || action === 'close' || action === 'quote'),
    amount:item.amount ?? null, out:kind === 'refund' || kind === 'expense' };
}
const journalState = () => ({ logPage:0, logTotal:0, logList:[], logBusy:false, logError:'', logMore:false });
const journal = {
  onTab(e) {
    const { key } = e.currentTarget.dataset;
    if (!this.idle() || this.data.mode || !this.data.order?.tabs.some(t=>t.key === key) || key === this.data.tab) return;
    this.logSeq++;
    this.setData({ tab:key, ...journalState() });
    if (key !== 'summary') return this.readJournal();
  },
  async readJournal() {
    const { order, tab, logPage, logBusy, mode } = this.data;
    if (!order || tab === 'summary' || mode || logBusy || !this.alive()) return;
    const seq = ++this.logSeq;
    const page = logPage + 1;
    this.setData({ logBusy:true, logError:'' });
    try {
      const res = await api.repair.journal(order.id,{ view:tab, version:order.version, page, pageSize:15 });
      if (!this.alive() || seq !== this.logSeq) return;
      const list = res.list.map(journalItem);
      const patch = {};
      list.forEach((item,i) => { patch['logList['+(this.data.logList.length+i)+']'] = item; });
      this.setData({ ...patch, logTotal:res.total, logMore:page*res.pageSize < res.total, logPage:page });
    } catch (err) {
      if (!this.alive() || seq !== this.logSeq || this.handleAccess(err)) return;
      if (Number(err.code) === 409) return this.load();
      this.setData({ logError:err.message || '记录读取失败' });
    } finally {
      if (this.alive() && seq === this.logSeq) this.setData({ logBusy:false });
    }
  },
  onReachBottom() {
    if (this.data.logMore && !this.data.logError && !this.data.logBusy) return this.readJournal();
  },
  async onEvidence(e) {
    if (!this.idle() || !this.data.order || this.data.mode) return;
    const { key, id } = e.currentTarget.dataset;
    const order = this.data.order, rev = this.rev;
    this.setData({ busy:true });
    try {
      const result = await api.repair.evidence(order.id,{ version:order.version, purpose:key, ...(id ? { eventId:id } : {}) });
      if (this.alive() && rev === this.rev) {
        const urls = result.list.map(f=>f.url);
        if (!urls.length) return this.$toast('未找到对应凭证');
        wx.previewImage({ urls, current:urls[0], fail:()=>this.$toast('凭证预览失败，请重试') });
      }
    } catch (err) {
      if (!this.alive() || rev !== this.rev || this.handleAccess(err)) return;
      if (Number(err.code) === 409) return this.load();
      this.$toast(err.message || '凭证未能读取');
    } finally { if (this.alive() && rev === this.rev) this.setData({ busy:false }); }
  },
  hideSensitive() {
    clearTimeout(this.sensitiveTimer);
    this.setData({ phone:'', identity:'' });
  },
  async onReveal(e) {
    if (!this.idle() || !this.data.order || this.data.mode) return;
    const { order } = this.data;
    const rev = this.rev;
    const what = e.currentTarget.dataset.key;
    if (what === 'identity' && !order.canReveal || what !== 'identity' && order.inventory) return;
    if (what !== 'call' && this.data[what]) return this.hideSensitive();
    this.hideSensitive();
    this.setData({ busy:true });
    try {
      if (what === 'identity') {
        const d = await api.repair.identity(order.id);
        if (!this.alive() || rev !== this.rev) return;
        this.setData({ identity:[d.identifier,d.imei2,d.serialNo].filter(Boolean).join(' · ') });
      } else {
        const { phone } = await api.repair.contact(order.id);
        if (!this.alive() || rev !== this.rev) return;
        if (what === 'call') {
          wx.makePhoneCall({ phoneNumber:phone, fail:e=>{
            if (!String(e?.errMsg).includes('cancel') && this.alive()) this.$toast('请核对号码后重试');
          } });
          return;
        }
        this.setData({ phone });
      }
      clearTimeout(this.sensitiveTimer);
      this.sensitiveTimer = setTimeout(()=>{ if (this.alive()) this.hideSensitive(); },30000);
    } catch (err) {
      if (this.alive() && rev === this.rev && !this.handleAccess(err)) this.$toast(err.message || '暂时无法读取');
    } finally { if (this.alive() && rev === this.rev) this.setData({ busy:false }); }
  }
};
module.exports = { record, journal, journalState };
