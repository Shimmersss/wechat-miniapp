const {createPage}=require('../../utils/page');
const api=require('../../api/index');
const { brandAssetsBaseUrl, brand, brandTitle } = require('../../config/index');
const live=require('../../utils/shop-live');
const events=require('../../utils/events');
const {snapshot,save}=require('../../utils/shop-snapshot');
const channel=require('../../utils/channel');
const {ROUTES}=require('../../utils/router');
const {EMPTY_FILTERS,brandTiles,applyBrandTile,toQuery}=require('../../utils/shop-filter');
createPage({
 data:{homeBlocks:[],homeSlide:0,homePosterHeight:304,homeImageWidths:{},tilePages:brandTiles(brandAssetsBaseUrl),brandImagesReady:{},tilePage:0,filters:EMPTY_FILTERS,filterRaised:false,list:[],page:1,hasMore:true,loading:false,error:'',scoped:false},
 onLoad(){
  const invalidate=()=>{
   this._dirty=true;
   save('banners',null);
   if(this._visible)this.refresh();
  };
  this._offShop=['auth:changed','business:changed'].map(name=>events.on(name,invalidate));
  wx.setNavigationBarTitle({title:brand.name});this._context=channel.getHeaderValue();
  if(!this._context)this.setData({homeBlocks:snapshot('banners')||[]});
  return this.refresh();
 },
 onShow(){
  live.show(this);this._visible=true;
  const source=channel.getHeaderValue();
  if(source!==this._context){
   this._context=source;
   this.setData({filters:EMPTY_FILTERS,homeBlocks:[],homeSlide:0});
   return this.refresh();
  }
  if(this._dirty||this._returning){this._returning=false;return this.refresh();}
 },
 onHide(){
  live.hide(this);this._visible=false;this._returning=true;
  const filter=this.selectComponent('#filter');if(filter)filter.close();
 },
 onUnload(){live.hide(this);this._offShop?.forEach(off=>off());this._units=(this._units||0)+1;},
 onPullDownRefresh(){return this.refresh().finally(()=>wx.stopPullDownRefresh());},
 refresh(){
  this._dirty=false;this._returning=false;
  this.setData({scoped:!!channel.getHeaderValue()});
  return this.loadUnits(true);
 },
 onReachBottom(){if(this.data.hasMore)this.loadUnits(false);},
 applyBanners(blocks){
  const homeBlocks=Array.isArray(blocks)?blocks:[];
  save('banners',homeBlocks);
  this.setData({homeBlocks,homeSlide:Math.min(this.data.homeSlide,Math.max(0,homeBlocks.length-1))});
 },
 onHomeSlide(e){this.setData({homeSlide:e.detail.current});},
 onHomeImageLoad(e){
  const {file}=e.currentTarget.dataset;
  const {width,height}=e.detail;
  const ratio=width/height;
  if(!file||!Number.isFinite(ratio)||ratio<=0)return;
  const displayWidth=Math.max(1,Math.floor(this.data.homePosterHeight*ratio));
  if(this.data.homeImageWidths[file]===displayWidth)return;
  this.setData({homeImageWidths:{...this.data.homeImageWidths,[file]:displayWidth}});
 },
 /** 首页图片点击放大，可左右切换同一页的其他图片 */
 onBlockImage(e){const urls=this.data.homeBlocks.filter(b=>b.type==='image'&&b.imageUrl).map(b=>b.imageUrl);if(urls.length)wx.previewImage({current:e.currentTarget.dataset.url,urls});},
 async loadUnits(reset){
  if(this.data.loading&&!reset)return;
  const oldStamp=this._watch?.stamp;
  live.stop(this);
  const revision=this._units=(this._units||0)+1,page=reset?1:this.data.page+1;
  const includeHome=reset&&!channel.getHeaderValue();
  this.setData({loading:true,error:'',...(reset?{list:[]}:{} )});
  try{
   const r=await api.shop.units({...toQuery(this.data.filters),page,pageSize:20,...(includeHome?{includeHome:true}:{})});
   if(revision!==this._units)return;
   if(!reset&&oldStamp&&oldStamp!==r.stamp)return this.refresh();
   live.watch(this,r.stamp,()=>this.refresh());
   const list=reset?r.list:this.data.list.concat(r.list);
   this.setData({list,page,hasMore:list.length<r.total});
   if(includeHome){
    // 兼容尚未升级的网关。海报失败不影响在售列表。
    try{
     const blocks=r.blocks||(await api.shop.home({blocksOnly:true})).blocks;
     if(revision===this._units)this.applyBanners(blocks);
    }catch(_){if(revision===this._units)this.applyBanners([]);}
   }
  }catch(e){if(revision===this._units)this.setData({error:e.message});}
  finally{if(revision===this._units)this.setData({loading:false});}
 },
 /** 首页入口再点一次取消；入口、品牌、分类、型号互斥 */
 onBrandTap(e){this.setData({filters:applyBrandTile(this.data.filters,e.currentTarget.dataset.key)});return this.loadUnits(true);},
 /** 记住当前页，选中第 2 页入口后刷新也不跳回第 1 页 */
 onBrandImageLoad(e){const key=e.currentTarget.dataset.key;this.setData({brandImagesReady:{...this.data.brandImagesReady,[key]:true}});},
 onTilePage(e){this.setData({tilePage:e.detail.current});},
 onTileDot(e){this.setData({tilePage:Number(e.currentTarget.dataset.index)});},
 onFilterChange(e){this.setData({filters:e.detail});return this.loadUnits(true);},
 /** 面板展开时隐藏底栏；下拉面板先把筛选栏滚到吸顶位置，全屏层把层级提到搜索框之上 */
 onFilterOverlay(e){
  const {open,full}=e.detail,tabBar=this.getTabBar&&this.getTabBar();
  if(tabBar&&tabBar.setHidden)tabBar.setHidden(open);
  this.setData({filterRaised:!!full});
  if(open&&!full)wx.pageScrollTo({selector:'#filter-anchor',offsetTop:-(112*wx.getWindowInfo().windowWidth/750),duration:150});
 },
 onBrowseAll(){channel.clear();this._context='';this.setData({filters:EMPTY_FILTERS});return this.refresh();},
 onSearchTap(){this.$go(ROUTES.SEARCH);},
 onUnitSelect(e){this.$go(ROUTES.PRODUCT,{id:e.detail.id});},
 onShareAppMessage(){return{title:brandTitle,path:ROUTES.SHOP};}
});
