const { operations }=require('./operation-pending');
const { PERM }=require('../constants/roles');
const { can }=require('./permission');
const api=require('../api/index');

function receipt(section,title,reconcile) {
  return operations({
    name:title,keyPrefix:'store_'+section,titles:{[section]:title},
    allowed:user=>user?.role==='boss' && can(user,PERM.SHARE),
    needsId:()=>false,reconcile,
    valid:result=>Number.isInteger(result.version) && result.version>0
  });
}
module.exports={
  label:require('./label-pending').label,
  sort:receipt('sort','发布商城排序',data=>api.inventory.checkShopSort(data)),
  home:receipt('home','发布首页海报',data=>api.inventory.checkShopHome(data))
};
