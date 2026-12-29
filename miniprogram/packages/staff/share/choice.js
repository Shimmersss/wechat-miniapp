const LIMIT = 50;

function decorate(unit) {
  const capacity = [unit.ram, unit.storage].filter(Boolean).join('+');
  const specs = [capacity, unit.color, unit.condition === 'new' ? '全新' : unit.grade].filter(Boolean);
  return { ...unit, specs: specs.join(' · ') };
}

function selection(rows) {
  const order = {};
  rows.forEach(({ id }, i) => { order[id] = i + 1; });
  return { chosen: rows, order, unavailable: rows.filter(u => u.unavailable).length };
}

function reconcile(chosen, authorized) {
  const current = new Map(authorized.map(u => [u.id, u]));
  return chosen.map(previous => {
    const unit = current.get(previous.id);
    if (!unit) return { id: previous.id, name: previous.name, unavailable: true };
    const changed = previous.priceType === unit.priceType && previous.priceVersion !== unit.priceVersion;
    return { ...decorate(unit), changed, oldPrice: changed ? previous.price : null };
  });
}

function addPage(chosen, list) {
  const ids = new Set(chosen.map(u => u.id));
  return chosen.concat(list.filter(u => !ids.has(u.id))).slice(0, LIMIT);
}
module.exports = { LIMIT, decorate, selection, reconcile, addPage };
