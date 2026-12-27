/** 经营工作台。底栏可复用同账号的完整快照，工作台不能反过来复用只有数量的快照。 */
const { http } = require('../../utils/request');
const { getCachedUser } = require('../../utils/auth');
const { today } = require('../../utils/store-dates');
const events = require('../../utils/events');

const CACHE_MS = 15000;
let session = 0;
let snapshots = {};
events.on('auth:changed', () => {
  session++;
  snapshots = {};
});
events.on('business:changed', () => { snapshots = {}; });
events.on('network:changed', () => { session++; snapshots = {}; });

function retrieve(view, refresh, retry = true) {
  const userId = getCachedUser()?.id;
  const fetch = () => http.get('/staff/dashboard', { view }, { showError:false });
  if (!userId) return fetch();
  const day = today();
  const generation = session;
  const cache = snapshots;
  const reusable = entry => entry?.userId === userId && entry.day === day &&
    (entry.pending || (!refresh && Date.now() < entry.until));
  if (reusable(cache.work)) return cache.work.pending || Promise.resolve(cache.work.data);
  if (view === 'todos' && reusable(cache.todos)) return cache.todos.pending || Promise.resolve(cache.todos.data);

  const entry = { userId, day };
  cache[view] = entry;
  entry.pending = fetch().then(result => {
    if (generation !== session || userId !== getCachedUser()?.id) throw Error('登录状态已更新，请重试');
    // 在途读取期间可能刚完成业务提交。只重新读取一次，连续变更时不把旧响应写入新缓存。
    if (cache !== snapshots || day !== today()) {
      if (retry) return retrieve(view,false,false);
      throw Error('门店数据正在变化，请刷新');
    }
    if (view === 'todos' && reusable(cache.work)) return cache.work.pending || cache.work.data;
    if (!result?.counts || !result.day || !result.asOf) throw Error('工作台数据不完整，请刷新');
    entry.data = result;
    entry.until = Date.now()+CACHE_MS;
    if (view === 'work') delete cache.todos;
    return result;
  }).catch(error => {
    if (cache[view] === entry) delete cache[view];
    throw error;
  }).finally(() => { entry.pending = null; });
  return entry.pending;
}

module.exports = {
  /** {mode:exact|tail|ticket|label,value,kind?,page?,pageSize?} → {list,total,counts,page,pageSize}，仅返回可打开的单据摘要。 */
  lookup: data => http.post('/staff/dashboard/lookup',data,{ showError:false }),
  /** {refresh?} → { day, asOf, sales?, inventory?, visits?, counts }。按岗位返回本日可见数据。 */
  overview: ({ refresh = false } = {}) => retrieve('work',refresh),
  /** 底栏只取当前账号有权处理的待办数量，复用 15 秒内的经营快照。 */
  todos: () => retrieve('todos',false)
};
