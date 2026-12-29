const { ROUTES } = require('./router');
const { storeTime } = require('./format');

const minute = date=>storeTime(date,'YYYY-MM-DDTHH:mm');
function stateAt(item,now) {
  if (!item.enabled) return 'hidden';
  if (item.startAt && item.startAt>now) return 'planned';
  if (item.endAt && item.endAt<=now) return 'ended';
  return 'visible';
}
function presentation(item) {
  if (item.type!=='text') return item;
  const body=String(item.body || '');
  const title=String(item.title || '');
  // 小屏标题只显示一行。可能截断时，点正文读全文，点按钮仍可直达相关现货。
  return {...item, longTitle:title.length>8,
    extended:body.length>20 || body.includes('\n') || title.length>10 || title.includes('\n')};
}
function current(rows,time=Date.now()) {
  const now=minute(time);
  return (rows || []).filter(item=>stateAt(item,now)==='visible').map(presentation);
}
function find(page,e) {
  const id=e.currentTarget.dataset.id;
  const item=page.data.homeBlocks?.find(row=>row.id===id);
  if (!item || page.data.scoped || !page.__visible || page.bannerAvailable && !page.bannerAvailable(item)) return null;
  return item;
}
const methods={
  onBannerRead(e) {
    const item=find(this,e);
    if (!item) return;
    if (item.keyword && !item.extended) return this.onBannerSearch(e);
    this.getTabBar?.()?.setHidden?.(true);
    this.setData({readingBanner:item});
  },
  onCloseBanner() {
    if (!this.data.readingBanner) return;
    this.getTabBar?.()?.setHidden?.(false);
    this.setData({readingBanner:null});
  },
  onBannerHold() {},
  onBannerSearch(e) {
    const item=find(this,e);
    if (!item?.keyword) return;
    this.onCloseBanner();
    this.$go(ROUTES.SEARCH,{keyword:item.keyword});
  },
  onBlockImage(e) {
    const item=find(this,e);
    if (!item?.imageUrl) return;
    const urls=this.data.homeBlocks.filter(b=>b.type==='image' && b.imageUrl).map(b=>b.imageUrl);
    wx.previewImage({current:item.imageUrl,urls,fail:()=>this.$toast('图片暂时无法打开')});
  }
};
module.exports={minute,stateAt,presentation,current,methods};
