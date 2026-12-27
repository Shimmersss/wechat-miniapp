const { modelView } = require('../../utils/shop-models');
const { SHOP_BRANDS, PHONE_CATEGORY, brandRank } = require('../../constants/shop-brands');

/** 只统计服务端已允许展示的机型。这里的数量与现货列表一致，同批无串码设备按一款计。 */
function groupsFor(categories, category, condition, imageBase, webp = false) {
  const groups = [];
  let models = 0, total = 0;
  for (const kind of categories) {
    if (category && kind.value !== category) continue;
    for (const brand of kind.brands) {
      const series = [];
      let count = 0;
      for (const range of brand.series) {
        const entries = range.models.map(model => modelView(model, condition)).filter(model => model.count > 0);
        if (!entries.length) continue;
        models += entries.length;
        count += entries.reduce((sum, model) => sum + model.count, 0);
        series.push({ label: range.label, models: entries });
      }
      if (!count) continue;
      total += count;
      const icon = kind.value === PHONE_CATEGORY ? SHOP_BRANDS[brandRank(brand.value, brand.label)]
        : SHOP_BRANDS.find(entry => entry.category === kind.value);
      groups.push({ key: kind.value + '/' + brand.value, category: kind.value, categoryName: kind.label,
        brand: brand.value, name: brand.label || brand.value, series, count,
        icon: icon && imageBase ? imageBase + '/' + icon.key + (webp ? '.png?format=webp' : '.png') : '' });
    }
  }
  return { groups, models, total };
}

module.exports = { groupsFor };
