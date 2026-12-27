const { createPage } = require('../../../utils/page');
const { ROLE_LABELS, PERM } = require('../../../constants/roles');
const { available, suggested, search } = require('./catalog');
const theme = require('../../../utils/theme');

createPage({
  requireStaff: true, permission: Object.values(PERM),
  data: {
    roleLabel:'', dark:false, input:'', group:'', groups:[], recommended:[], list:[], entry:null
  },
  onLoad(query = {}) {
    const { user } = this.data;
    this.entries = available(user);
    const groups = Array.from(new Set(this.entries.map(row => row.group)));
    const recommended = suggested(this.entries,user.role);
    const top = new Set(['verify',...recommended.map(item => item.id)]);
    this.remaining = search(this.entries,'','').filter(item => !top.has(item.id));
    this.setData({ groups, roleLabel:ROLE_LABELS[user.role], recommended, list:this.remaining });
    if (query.topic) this.open(query.topic);
  },
  onShow() {
    this.jumping = false;
    this.setData({ dark:theme.get() === 'dark' });
  },
  filter(input, group) {
    this.setData({ input, group, list:input || group ? search(this.entries,input,group) : this.remaining });
    wx.pageScrollTo?.({ scrollTop:0, duration:0 });
  },
  onType(e) { this.filter(e.detail.value,this.data.group); },
  onClear() { this.filter('',this.data.group); },
  onAll() { this.filter('',''); },
  onGroup(e) {
    const group = e.currentTarget.dataset.group;
    if (!group || this.data.groups.includes(group)) this.filter(this.data.input,group || '');
  },
  onOpen(e) { this.open(e.currentTarget.dataset.id); },
  open(id) {
    const entry = this.entries.find(row => row.id === id);
    if (!entry || !this.__authOk) return;
    wx.hideKeyboard?.();
    const { title, steps, note, icon, label, group } = entry;
    this.setData({ entry:{ id, title, steps, note, icon, label, group } });
  },
  onClose() { this.setData({ entry:null }); },
  keepOpen() {},
  onAction() {
    if (!this.__authOk || !this.__visible || this.jumping) return;
    const target = available(this.data.user).find(row => row.id === this.data.entry?.id);
    if (!target) return;
    this.jumping = true;
    const pages = getCurrentPages();
    const parent = pages[pages.length - 2];
    if (parent && '/' + parent.route === target.url) {
      wx.navigateBack({ delta:1, fail:() => this.failed() });
    } else {
      this.$go(target.url,undefined,() => this.failed());
    }
  },
  failed() {
    this.jumping = false;
    if (this.__authOk && this.__visible) this.$toast('未能打开，请重试');
  }
});
