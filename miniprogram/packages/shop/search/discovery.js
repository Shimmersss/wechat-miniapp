const api = require('../../../api/index');
const config = require('../../../config/index');
const selection = require('../../../utils/shop-selection');
const { render } = require('../../../utils/shop-render');
const { toQuery, PRICE_RANGES, removeTag } = require('../../../utils/shop-filter');
const saved = require('./saved');
const { interpret, proposals } = require('./interpret');

function budgetRows(preview) {
  return PRICE_RANGES.slice(1).map(({min,max,label},index) => ({
    min,max,label,count:preview.priceCounts?.[index] || 0
  })).filter(item => item.count > 0);
}

function current(page, revision) {
  return !page._shopHidden && page.revision === revision && page.scope === selection.identity();
}
function dropScope(filters) {
  return removeTag(filters, 'scope');
}

async function alternatives(filters, tags, keyword, alive) {
  if (!tags.length) return [];
  const limit = tags.some(tag => ['category','brand','brandKey','modelId'].includes(tag.key));
  const result = [];
  if (tags.some(tag => !['category','brand','brandKey','modelId'].includes(tag.key))) {
    const facts = await api.shop.facets({ ...toQuery(filters), keyword });
    if (facts.total || !alive()) return [];
    for (const { key, label } of tags) {
      const count = facts.clear[key];
      if (count) result.push({ key, label, count });
    }
  }
  if (!result.length && limit && alive()) {
    const test = await api.shop.facets({ ...toQuery(dropScope(filters)), keyword });
    const title = tags.filter(t => ['category','brand','brandKey','modelId'].includes(t.key)).map(t => t.label).join(' · ');
    if (test.total) result.push({ key:'scope', label:title, count:test.total });
  }
  return result.sort((a,b) => b.count-a.count).slice(0,3);
}

function sample(item) {
  const battery = String(item.battery ?? '').trim().replace(/%$/, '');
  const grade = item.condition === 'new' ? '全新' : item.grade;
  const health = battery && Number.isFinite(Number(battery)) ? '电池 ' + battery + '%' : '';
  return { id:item.id, name:item.name, price:item.price, priceType:item.priceType,
    cover:item.thumbUrl || item.posterUrl || item.cover || '', kind:item.mediaKind || '',
    specs:[item.storage,item.color,grade,health].filter(Boolean).join(' · ') };
}

function preview(filters, keyword) {
  return api.shop.units({ view:'cards', ...toQuery(filters), keyword, page:1, pageSize:2 });
}

const empty = { ideas: [], samples: [], simpler: [], budgets: [], discovering: false };

const methods = {
  savedKey() {
    if (this.data.scoped || this.scope !== selection.identity()) return '';
    return [config.storageKeys.searchHistory,'saved_v1',config.backend,config.env,config.gatewayBaseUrl,
      this.data.user?.id || 'guest',this.data.user?.role || 'guest'].map(encodeURIComponent).join(':');
  },
  readSaved() {
    const key = this.savedKey();
    this.saved = saved.read(key);
    render(this, { stored:this.saved.map(({ title, subtitle }) => ({ title, subtitle })), managing:false, ...this.bookmark(key) });
  },
  bookmark(key) {
    const { input, filters, names, tags } = this.data;
    if (!input.trim() && !tags.length) return { canBookmark:false, bookmarked:false };
    const item = (key ?? this.savedKey()) ? saved.condition(input.trim(),filters,names) : null;
    const checked = !!item && this.saved.some(row => saved.signature(row) === saved.signature(item));
    return { canBookmark: !!item, bookmarked: checked };
  },
  toggleSaved(item, remove = false) {
    const key = this.savedKey();
    if (!key) return;
    try {
      const recent = saved.read(key,true);
      const others = recent.filter(row => saved.signature(row) !== saved.signature(item));
      const added = !remove && others.length === recent.length;
      saved.write(key, added ? [item,...others] : others);
      this.readSaved();
      this.$toast(added ? '已存到本机常用条件' : '已移除常用条件');
    } catch (e) { this.$toast(e.message || '常用条件未更新'); }
  },
  onBookmark() {
    const { input, filters, names, loading } = this.data;
    if (!this.savedKey() || loading) return;
    const item = saved.condition(input.trim(),filters,names);
    if (item) this.toggleSaved(item);
  },
  onManageSaved() {
    this.setData({ managing:!this.data.managing });
  },
  onSaved(e) {
    const row = this.saved[e.currentTarget.dataset.index];
    const key = this.savedKey();
    if (!row || !key) return;
    if (this.data.managing) {
      this.toggleSaved(row,true);
      if (this.saved.length) this.setData({ managing:true });
      return;
    }
    this.setData({ input:row.keyword, names:row.names });
    return this.setFilters(row.filters);
  },
  resetIdeas(patch = {}) {
    this.restoreQuery = null;
    this.suggestions = [];
    render(this, { ...empty, restoreText:'', managing:false, ...patch });
  },

  async discover(revision, pendingBudgets) {
    const { keyword, filters, tags, total } = this.data;
    const alive = () => current(this,revision);
    if (!alive()) return;
    const home = !keyword && !tags.length;
    if ((!home && total) || (home && !total)) return render(this, empty);
    const idea = keyword ? interpret(keyword,filters) : null;
    if (!home && !idea && !tags.length) return render(this, empty);
    if (!home) this.setData({ discovering:true });
    try {
      if (home) {
        const facts = await (pendingBudgets || api.shop.facets({}));
        if (alive()) render(this, { budgets:facts ? budgetRows(facts) : [] });
        return;
      }
      if (idea) {
        // 容量写法可能不同，先和公开规格核对。其他条件从同一次查找拿到款数与前两款。
        const facts = idea.storage ? await api.shop.facets({ ...toQuery(idea.draft), keyword:idea.keyword })
          : await preview(idea.draft,idea.keyword);
        if (!alive()) return;
        const suggestions = proposals(idea,facts,filters);
        let examples = facts.list || [];
        if (idea.storage && suggestions.length === 1) {
          const first = suggestions[0];
          const result = await preview(first.filters,first.keyword);
          if (!alive()) return;
          if (!result.total) suggestions.length = 0;
          else {
            first.count = result.total;
            examples = result.list;
          }
        }
        if (suggestions.length) {
          this.suggestions = suggestions;
          const ideas = suggestions.map(({ chips, count, replacing }, id) => ({ chips, count, replacing, id }));
          this.setData({ ideas, samples:examples.map(sample), simpler:[] });
          return;
        }
      }
      const simpler = await alternatives(filters,tags,keyword,alive);
      if (alive()) this.setData({ simpler, ideas:[], samples:[] });
    } catch (_) {
      // 辅助统计失败不改变本次查询的真实结果。
      if (alive()) render(this, empty);
    } finally { if (alive()) render(this, { discovering:false }); }
  },
  onBudget(e) {
    const entry = this.data.budgets[e.currentTarget.dataset.index];
    if (!entry || this.scope !== selection.identity()) return;
    return this.setFilters({ ...this.data.filters, priceMin:entry.min, priceMax:entry.max });
  },
  onSample(e) {
    const id = e.currentTarget.dataset.id;
    if (this._shopHidden || !this.data.samples.some(item => item.id === id) || this.scope !== selection.identity()) return;
    this.onUnitSelect({ detail:{ id } });
  },
  onSuggestion(e) {
    const item = this.suggestions?.[e.currentTarget.dataset.index];
    if (!item || !this.data.ideas.length || this.scope !== selection.identity()) return;
    const { keyword, filters, names } = this.data;
    this.saveHistory(keyword);
    this.restoreQuery = { keyword, filters, names };
    this.setData({ input:item.keyword, restoreText:keyword });
    return this.setFilters(item.filters,true);
  },
  onRestoreQuery() {
    if (!this.restoreQuery || this.scope !== selection.identity()) return;
    const { keyword, filters, names } = this.restoreQuery;
    this.setData({ input:keyword, names });
    return this.setFilters(filters);
  },
  onLoosen(e) {
    const entry = this.data.simpler[e.currentTarget.dataset.index];
    if (!entry || this.scope !== selection.identity()) return;
    return this.setFilters(removeTag(this.data.filters,entry.key));
  }
};

module.exports = { empty, methods };
