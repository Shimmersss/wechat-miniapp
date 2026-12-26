const { salesMetrics, trafficMetrics, dateLine, plot } = require('./insights');

function chart(rows, grain, metrics, key, index, focus = '') {
  const metric = metrics.find(x => x.key === key) || metrics[0];
  const graph = plot(rows, grain, metric, index);
  return { metrics, graph, focus, point: rows[graph.index] };
}

module.exports = {
  updateChart(keep = false) {
    const { section, overview, graph } = this.data;
    if (!overview || !['sales','visits'].includes(section)) return;
    const metrics = section === 'visits' ? trafficMetrics : salesMetrics.filter(m => m.key !== 'profit' || overview.profit !== undefined);
    this.plotRows = this.report.trend;
    this.setData(chart(this.plotRows, this.report.grain, metrics, this.selected[section], keep ? graph?.index : undefined));
  },
  onMetric(e) {
    const { section, metrics, focus, graph } = this.data;
    const key = e.currentTarget.dataset.value;
    if (graph.metric.key === key) return;
    this.selected[section] = key;
    this.setData(chart(this.plotRows, focus ? 'day' : this.report.grain, metrics, key, graph.index, focus));
  },
  onExpandTrend() {
    const { graph, point, metrics } = this.data;
    if (!graph.grouped) return;
    this.previousIndex = graph.index;
    this.plotRows = this.report.daily.filter(row => row.from >= point.from && row.to <= point.to);
    if (!this.plotRows.length) return;
    this.setData(chart(this.plotRows, 'day', metrics, graph.metric.key, undefined, dateLine(point)));
  },
  onCollapseTrend() {
    const { metrics, graph } = this.data;
    this.plotRows = this.report.trend;
    this.setData(chart(this.plotRows, this.report.grain, metrics, graph.metric.key, this.previousIndex));
  },
  onPlotTap(e) { this.selectPoint(Number(e.currentTarget.dataset.index)); },
  onStep(e) { this.selectPoint(this.data.graph.index + Number(e.currentTarget.dataset.step)); },
  selectPoint(index) {
    const { graph } = this.data;
    if (!Number.isInteger(index) || !graph || index === graph.index || index < 0 || index >= graph.available) return;
    this.setData({ 'graph.index': index, point: this.plotRows[index] });
  },
  onPlotStart(e) {
    const finger = e.touches[0];
    const gesture = this.gesture = { x: finger.clientX, y: finger.clientY };
    wx.createSelectorQuery().select('#trend-bars').boundingClientRect(rect => {
      if (rect && this.gesture === gesture) gesture.rect = rect;
    }).exec();
  },
  onPlotMove(e) {
    const start = this.gesture;
    if (!start?.rect?.width || !e.touches.length) return;
    const { clientX, clientY } = e.touches[0];
    if (Math.abs(clientY - start.y) > Math.abs(clientX - start.x)) return;
    const { width, left } = start.rect;
    const { graph } = this.data;
    const index = Math.floor(graph.bars.length * (clientX - left) / width);
    this.selectPoint(Math.max(0, Math.min(graph.available - 1,index)));
  },
  onPlotEnd() { this.gesture = null; },
  onTrendDay() {
    if (this.data.graph.grouped) return this.onExpandTrend();
    return this.openSalesDay(this.data.point.from, true);
  }
};
