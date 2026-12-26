// 只在双方都改动同一配置且改法不同时要求选择。比较时不把对象属性的排列视为变更。
const equal = (a,b) => {
  if (Object.is(a,b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.prototype.hasOwnProperty.call(b,k) && equal(a[k],b[k]));
};

function resolver(conflicts,decisions) {
  const decide = (id,label,was,left,right,describe) => {
    if (equal(left,right) || equal(was,right)) return left;
    if (equal(was,left)) return right;
    const choice = decisions[id] || '';
    conflicts.push({ id, label, choice, local: describe(left), remote: describe(right) });
    return choice === 'remote' ? right : left;
  };
  return decide;
}

// 比较共有条目的相对顺序，保留双方新增项及其最近的前项。
function weave(preferred,secondary,kept) {
  const keys = preferred.filter(key => kept.has(key));
  secondary.forEach((key, i) => {
    if (!kept.has(key) || keys.includes(key)) return;
    const anchor = secondary.slice(0,i).reverse().find(id => keys.includes(id));
    keys.splice(anchor ? keys.indexOf(anchor) + 1 : 0,0,key);
  });
  return keys;
}

function order(base,local,remote,keep,decide,key,label,display) {
  const shared = k=>base.includes(k) && local.includes(k) && remote.includes(k) && keep.has(k);
  const mine=local.filter(shared),theirs=remote.filter(shared);
  const sequence=decide(key,label,base.filter(shared),mine,theirs,keys=>keys.map(display).join('、'));
  return equal(sequence,mine) ? weave(local,remote,keep) : weave(remote,local,keep);
}

module.exports={equal,resolver,order};
