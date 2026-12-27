const assert = require('node:assert/strict');
const {openPage,tap} = require('./page-driver');
const ROUTES = require('../../miniprogram/constants/routes');
const path = key => ROUTES[key].slice(1);

async function confirm(frame, fn) {
  const task = fn();
  await frame.idle();
  const modal = frame.confirm();
  await task;
  await frame.idle();
  return modal;
}

module.exports = async function storeJourney(t,{app,call,owner,session,boss,add,fixturePhone}) {
  await t.test('双端独立页面栈，从筛选和对比预约到到店成交、顾客联、整机退货、复检和重新开放展示',async sub=>{
    const buyer = await session();
    const one = await add('CASE-FIRST','735.15');
    const two = await add('CASE-SECOND','890.50');
    for (const {id} of [one,two])
      await call('PATCH','/units/'+id+'/share-flags',{showInShop:true},boss.token);
    const home = await openPage(sub,{app,call,token:buyer.token,route:path('SHOP')});
    home.page.onSearchTap();
    const search = await home.follow(path('SEARCH'));
    search.page.onInput(tap({},'核对耳机'));
    await search.page.onSearch();
    const picker = search.mount('#search-filter','components/shop-filter/index',{
      value:search.page.data.filters,keyword:search.page.data.input,names:search.page.data.names||{}
    },{change:'onFilterChange',overlay:'onFilterOverlay'});
    await picker.onPanel();
    picker.onPriceInput(tap({field:'priceMin'},'730'));
    picker.onPriceInput(tap({field:'priceMax'},'900'));
    await picker.onRetry();
    assert.equal(picker.data.previewTotal,2);
    picker.onConfirm();
    await search.idle();
    assert.equal(search.page.data.total,2);
    const select = id=>search.mount('#card-'+id,'components/product-card/index',
      {actions:true,unit:search.page.data.list.find(row=>row.id===id)}, {favorite:'onFavorite',compare:'onCompare'});
    const card = select(one.id);
    card.onFavorite();
    await card.event;
    assert.equal(home.page.data.favoriteCount,1);
    assert.ok(search.page.data.list.find(row=>row.id===one.id).favorite);
    card.onCompare();
    select(two.id).onCompare();
    const tray = search.mount('#tray','components/compare-tray/index',{rows:search.page.data.compareRows},{view:'onViewCompare'});
    assert.equal(tray.data.rows.length,2);
    tray.onView();
    const board = await search.follow(path('COMPARE'));
    assert.equal(board.page.data.referenceId,one.id);
    assert.equal(board.page.data.list[1].priceDifference,155.35);
    board.page.onSelect(tap({id:one.id}));
    const product = await board.follow(path('PRODUCT'));
    assert.equal(product.page.data.unit.favorite,true);
    assert.ok(product.page.data.comparing[one.id]);
    product.page.onAppointment();
    const booking = await product.follow(path('CONSULT'));
    const form = booking.page;
    assert.equal(form.data.mode,'appointment');
    form.onInput(tap({field:'name'},'预约试用'));
    form.onInput(tap({field:'phone'},fixturePhone));
    form.onDate(tap({date:form.data.options.minDate}));
    form.onSlot(tap({index:0}));
    await form.onSubmit();
    assert.ok(form.data.result?.id,form.data.error);
    const id = form.data.result.id;
    form.onDetail();
    const status = await booking.follow(path('MY_REQUEST_DETAIL'));
    assert.equal(status.page.data.detail.id,id);
    assert.equal(status.page.data.detail.status,'new');

    const desk = await openPage(sub,{app,call,token:boss.token,route:path('CUSTOMER_REQUESTS')});
    desk.page.onInput(tap({},id));
    await desk.page.onSearch();
    assert.equal(desk.page.data.total,1);
    desk.page.onSelect(tap({id}));
    const reception = await desk.follow(path('CUSTOMER_REQUEST_DETAIL'));
    await confirm(reception,()=>reception.page.onChange(tap({value:'confirmed'})));
    await status.page.onPullDownRefresh();
    assert.equal(status.page.data.detail.status,'confirmed');
    assert.equal(status.page.data.detail.saleRecorded,false);
    reception.page.onSale();
    const till = await reception.follow(path('POS'));
    assert.equal(till.page.data.total,735.15);
    assert.equal(till.page.data.referral.unitId,one.id);
    till.page.onToPay();
    await confirm(till,()=>till.page.onCheckout());
    assert.equal(till.page.data.order?.amount,735.15,till.page.data.error);
    till.page.onOrder();
    const sale = await till.follow(path('SALES_DETAIL'));
    assert.equal(sale.page.data.detail.customerRequestId,id);
    sale.page.onTicket();
    const ticket = await sale.follow(path('SALES_TICKET'));
    assert.equal(ticket.page.data.summary.amount,735.15);
    assert.equal(ticket.page.data.summary.refundCount,0);
    ticket.page.$back();
    assert.equal((await ticket.follow(path('SALES_DETAIL'))).page,sale.page);
    await status.page.onPullDownRefresh();
    assert.equal(status.page.data.detail.label,'已成交');

    sale.page.onRefund();
    await sale.page.onReviewRefund();
    assert.equal(sale.page.data.preview?.total,735.15);
    await confirm(sale,()=>sale.page.onSubmitRefund());
    assert.equal(sale.page.data.detail.netAmount,0);
    await status.page.onPullDownRefresh();
    assert.equal(status.page.data.detail.label,'已退货');
    assert.equal(status.page.data.detail.saleProgress.returns,1);
    sale.page.onTicket();
    const replacement = await sale.follow(path('SALES_TICKET'));
    assert.notEqual(ticket.page,replacement.page);
    assert.equal(replacement.page.data.summary.amount,0);
    assert.equal(replacement.page.data.summary.refundCount,1);
    replacement.page.$back();
    await sale.follow(path('SALES_DETAIL'));
    sale.page.onUnit(tap({id:one.id}));
    const inventory = await sale.follow(path('INVENTORY_DETAIL'));
    assert.equal(inventory.page.data.detail.status,'recheck');

    status.wx.navigateBack({delta:3});
    assert.equal((await status.follow(path('COMPARE'))).page,board.page);
    assert.equal(board.page.data.active,1);
    assert.equal(board.page.data.referenceId,two.id);
    assert.equal(board.page.data.list[0].unavailable,true);
    board.page.$back();
    await board.follow(path('SEARCH'));
    assert.equal(search.page.data.total,1);
    assert.equal(search.page.data.list[0].id,two.id);
    search.page.$back();
    await search.follow(path('SHOP'));
    home.page.onOpenFavorites();
    const favorites = await home.follow(path('FAVORITES'));
    assert.equal(favorites.page.data.counts.unavailable,1);
    assert.equal(favorites.page.data.list[0].price,undefined);
    await inventory.page.onAction(tap({key:'recheck'}));
    inventory.page.onResult(tap({value:'pass'}));
    await confirm(inventory,()=>inventory.page.onSave());
    assert.equal(inventory.page.data.detail.status,'in_stock');
    await favorites.page.onPullDownRefresh();
    assert.equal(favorites.page.data.counts.unavailable,1);
    await confirm(inventory,()=>inventory.page.onFlag(tap({key:'showInShop'})));
    await favorites.page.onPullDownRefresh();
    assert.equal(favorites.page.data.counts.available,1);
    assert.equal(favorites.page.data.list[0].price,735.15);
    assert.equal(favorites.page.data.list[0].priceDelta,0);
    assert.doesNotMatch(JSON.stringify(home.navigation),/CASE-FIRST|CASE-SECOND|price|phone|cost|token/);
    assert.equal(home.navigation.some(url=>url.includes(fixturePhone)),false);
    const audit = await owner.query(`SELECT
      (SELECT count(*) FROM sales_attributions WHERE customer_request_id=$1) AS sales,
      (SELECT count(*) FROM sales_refunds WHERE order_id=$2) AS refunds,
      (SELECT count(*) FROM inventory_ledger WHERE unit_id=$3 AND to_status='sold') AS sold`,
    [id,till.page.data.order.id,one.id]);
    assert.deepEqual(Object.values(audit.rows[0]).map(Number),[1,1,1]);
  });
};
