const moduleStarted = process.hrtime.bigint();
const { createHandler, rpc, fail } = require('./shared/gateway');
const { requireUser } = require('./shared/identity');
const { PERM } = require('./shared/roles');
const { prepare, money, text } = require('./input');
const stocktake = require('./stocktake');
const { view, canSee } = require('./view');
const { resolveFiles, resolveThumbnails } = require('./files');
const { normalizeLabelTemplate, normalizeLegacyLabelTemplate } = require('./shared/label-template');
const publish = require('./publish');
const labels = require('./labels');
// 每个内层数组表示一组可替代权限；外层数组中的每组都必须满足。
const readModels=[PERM.TEMPLATE_MANAGE,PERM.INBOUND,PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE,PERM.INVENTORY_VIEW];
const readTemplate=readModels.filter(p=>p!==PERM.INVENTORY_VIEW);
const inv=[PERM.INVENTORY_VIEW], count=[PERM.STOCKTAKE,PERM.INVENTORY_VIEW];
const routes=[];
function add(method,path,action,permissions) {
  routes.push([method,path,async ctx=>{
    const user=await requireUser(ctx);
    if(!user.staffNo)fail(403,'仅员工可执行该操作');
    if(action==='units.void' && user.role!=='boss')fail(403,'仅老板账号可以删除库存设备');
    if(action==='purchase.void' && user.role!=='boss')fail(403,'仅老板账号可以删除采购单');
    for(const group of permissions.map(x=>Array.isArray(x)?x:[x])) if(!group.some(p=>user.permissions.includes(p)))fail(403,'无权限执行该操作');
    if(action.startsWith('suppliers.')||['purchase.create','purchase.update','purchase.preview'].includes(action)||(action==='purchase.list'&&ctx.data.supplierId)) {
      if(!user.permissions.includes(PERM.SUPPLIER_VIEW)||!canSee(user,'supplier'))fail(403,'无权限查看供应商');
    }
    if (action === 'models.levels' || action === 'models.setLevel') return require('./levels')(action,ctx,user);
    if (labels.handles(action,ctx.data)) return labels.run(action,ctx,user);
    if (action.startsWith('shopSort.')) return publish.run('sort',action.split('.')[1],ctx,user);
    if (action.startsWith('shopHome.')) return publish.run('home',action.split('.')[1],ctx,user);
    if (action.startsWith('parcels.')) return require('./parcels')(action.split('.')[1],ctx,user);
    if (action==='purchase.reconcile' && ctx.data.kind==='batchReceive') return require('./parcels')('reconcile',ctx,user);
    const {d,p}=prepare(action,ctx.data,ctx.params,user);
    if (stocktake.handles(action,d)) return stocktake.run(action,p,d,user,ctx.requestId);
    if (action === 'suppliers.delete') {
      if (user.role !== 'boss') fail(403, '仅老板可以删除供应商');
      d.reason = text(d.reason, '删除原因', 200);
    }
    if (action.startsWith('suppliers.')) {
      return rpc('api_supply_directory', { p_action:action, p_params:p, p_data:d, p_user:user, p_request_id:ctx.requestId });
    }
    if (action === 'purchase.list' && d.view === 'cards') {
      return rpc('api_purchase_board', { p_params:p, p_data:d, p_user:user });
    }
    if (action === 'purchase.acceptance' && d.view === 'overview') {
      return rpc('api_receiving_form',{p_id:p.id,p_exception_id:d.exceptionId||null,p_user:user});
    }
    if (action === 'acceptance.verify') return rpc('api_acceptance_verify', { p_id:p.id, p_data:d, p_user:user });
    if (action === 'acceptance.list') return rpc('api_acceptance_journal', { p_params:p, p_data:d, p_user:user });
    if (action === 'acceptance.evidence') {
      const result=await rpc('api_acceptance_evidence',{p_id:p.id,p_user:user});
      await resolveFiles(result,user);
      return view(action,result,p,user);
    }
    const handling = (action === 'purchase.reconcile' && ['bind','receive','void','return','dispute'].includes(d.kind)) ||
      (d.requestKey && (['purchase.shipment','shipment.receive','purchase.void'].includes(action) ||
        action === 'acceptance.resolve' && d.action !== 'reinspect'));
    if (handling) return rpc('api_purchase_handling',{ p_action:action, p_params:p, p_data:d, p_user:user, p_request_id:ctx.requestId });
    if (action === 'acceptance.submit' || action === 'acceptance.resolve') {
      return rpc('api_acceptance_action', { p_action:action, p_params:p, p_data:d, p_user:user, p_request_id:ctx.requestId });
    }
    if (/^(purchase|shipment)\./.test(action) && !['purchase.list','shipment.tracks'].includes(action)) {
      const result = await rpc('api_procurement', { p_action:action, p_params:p, p_data:d, p_user:user, p_request_id:ctx.requestId });
      if (action === 'purchase.get') await resolveFiles(result,user);
      return view(action,result,p,user);
    }
    if (action === 'models.library') return rpc('api_model_library', { p_data: d, p_user: user });
    if (['models.profile','models.create','models.update','models.delete','categories.create','categories.update'].includes(action)) {
      return rpc('api_catalog_change', { p_action: action, p_params: p, p_data: d, p_user: user, p_request_id: ctx.requestId });
    }
    if (action === 'inbound.verify') return rpc('api_inbound_verify', { p_data: d, p_user: user });
    if (action === 'inbound.reconcile' || (d.requestKey && ['inbound.single','inbound.batch'].includes(action))) {
      return rpc('api_inbound_submission', { p_action: action, p_data: d, p_user: user, p_request_id: ctx.requestId });
    }
    if (action === 'models.identify') return rpc('api_imei_model_lookup', { p_imei: d.imei });
    if (action === 'units.label') return rpc('api_stock_label', { p_id: p.id, p_user: user });
    if (action === 'units.labels.export') return rpc('api_stock_label_export', {
      p_ids: d.unitIds, p_user: user, p_request_id: ctx.requestId, p_reason: d.reason
    });
    if (action === 'labelTemplate.get' || action === 'labelTemplate.save') {
      const save = action === 'labelTemplate.save';
      if (save && user.role !== 'boss') fail(403, '仅老板账号可以修改标签样式');
      const useLayout = String(d.layout) === '2' || (save && d.config?.layout === 2);
      const args = { p_user: user, p_request_id: ctx.requestId };
      const current = await rpc('api_label_template', { ...args, p_action: 'get', p_data: null });
      const stored = current.config;
      const versions = stored.layout2 || stored.legacy
        ? stored
        : stored.layout === 2 ? { layout2: stored } : { legacy: stored };
      if (!save) return { ...current, config: (useLayout ? versions.layout2 || versions.legacy : versions.legacy) || {} };
      if (!Number.isSafeInteger(d.version) || d.version < 0) fail(400, '标签样式版本无效');
      const config = useLayout ? normalizeLabelTemplate(d.config) : normalizeLegacyLabelTemplate(d.config);
      const key = useLayout ? 'layout2' : 'legacy';
      const result = await rpc('api_label_template', {
        ...args, p_action: 'save', p_data: { config: { ...versions, [key]: config }, version: d.version }
      });
      return { ...result, config };
    }
    if (action === 'units.album' || action === 'units.saveAlbum') {
      const save = action === 'units.saveAlbum';
      const album = await rpc('api_stock_album', {
        p_id: p.id, p_user: user, p_request_id: ctx.requestId, p_data: save ? d : null
      });
      if (save) return album;
      const count = album.attached.length;
      await resolveFiles(album, user);
      if (album.attached.length !== count) fail(409, '部分设备实拍不可访问，请刷新后核对');
      return view(action, album, p, user);
    }
    if (action === 'units.editForm' || action === 'units.edit') {
      return rpc('api_stock_unit_edit', { p_id: p.id, p_data: action === 'units.edit' ? d : null, p_user: user, p_request_id: ctx.requestId });
    }
    if (action === 'units.soldArchive') {
      if (user.role !== 'boss') fail(403, '仅老板账号可以归档或恢复已售设备');
      if (typeof d.archived !== 'boolean' || typeof d.cycle !== 'string' || !/^\d{0,20}$/.test(d.cycle)
          || Object.keys(d).some(key => !['archived', 'reason', 'cycle'].includes(key)))
        fail(400, '归档参数无效');
      d.reason = text(d.reason, '操作原因', 200);
      return rpc('api_sold_archive', { p_id: p.id, p_data: d, p_user: user, p_request_id: ctx.requestId });
    }
    if (action === 'units.withdrawal') {
      if (user.role !== 'boss') fail(403, '仅老板账号可以移出或恢复可售库存');
      if (typeof d.withdrawn !== 'boolean' || typeof d.cycle !== 'string' || !/^\d{0,20}$/.test(d.cycle)
          || Object.keys(d).some(key => !['withdrawn', 'cycle', 'reason'].includes(key)))
        fail(400, '库存操作参数无效');
      d.reason = text(d.reason, '操作原因', 200);
      return rpc('api_stock_withdrawal', { p_id: p.id, p_data: d, p_user: user, p_request_id: ctx.requestId });
    }
    if (action === 'units.restock') {
      return rpc('api_stock_restock',{p_id:p.id,p_data:d,p_user:user,p_request_id:ctx.requestId});
    }
    if(action==='pricing.suggest') {
      return require('./shared/pricing-suggest').suggest(d, process.env.WHOLESALE_DISCOUNT || '0');
    }
    if (action === 'units.flags.check') {
      return rpc('api_stock_visibility_check', { p_ids: d.unitIds, p_user: user });
    }
    if (action === 'units.flags' || action === 'units.flags.batch') {
      return rpc('api_stock_visibility', { p_id: p.id || null, p_data: d, p_user: user, p_request_id: ctx.requestId });
    }
    if (action === 'units.ledger') {
      if (d.view !== undefined && d.view !== 'timeline') fail(400, '流水视图无效');
      const history = await rpc('api_stock_timeline', { p_id: p.id, p_params: { ...p, view: d.view || '' }, p_user: user });
      // 未授权的关联单据不可经库存页读取自由填写的备注。
      const staffOnly = ['inbound', 'recheck', 'inventory_withdrawal', 'inventory_void', 'restock'];
      const list = history.rows.map(item => item.reason && !item.document && !staffOnly.includes(item.docType)
        ? { ...item, reason: null } : item);
      return { list, total: Number(history.total), page: p.page, pageSize: p.pageSize, includesAudit: history.includesAudit };
    }
    if (action === 'units.price' && (
      (d.wholesale !== undefined && !canSee(user, 'wholesalePrice')) ||
      (d.agentBase !== undefined && !canSee(user, 'agentBase'))
    )) fail(403, '不能修改无权查看的价格');
    if (action === 'units.list' && p.view === 'cards') {
      const result = await rpc('api_stock_cards', { p_params: p, p_data: d, p_user: user });
      await resolveThumbnails(result.rows, user);
      return view(action, result, p, user);
    }
    const result=await rpc(action === 'sales.create' ? 'api_sales_submission' : 'api_stock',
      {p_action:action,p_params:p,p_data:d,p_user:user,p_request_id:ctx.requestId});
    await resolveFiles(result,user);
    return view(action,result,p,user);
  }]);
}
add('GET','/catalog/categories','categories.list',[readModels]);
add('POST','/catalog/categories','categories.create',[PERM.TEMPLATE_MANAGE]);
add('PUT','/catalog/categories/:id','categories.update',[PERM.TEMPLATE_MANAGE]);
add('GET','/models/brands','models.brands',[readModels]);
add('GET','/models/series','models.series',[PERM.TEMPLATE_MANAGE]);
add('GET','/models/levels','models.levels',inv);
add('PUT','/models/:id/level','models.setLevel',inv);
add('GET','/models/library','models.library',[readModels]);
add('GET','/models/:id/profile','models.profile',[PERM.TEMPLATE_MANAGE]);
add('GET','/models/tree','models.list',[readModels]);
add('GET','/models/:id/form','models.form',[readTemplate]);
add('POST','/models','models.create',[PERM.TEMPLATE_MANAGE]);
add('PUT','/models/:id','models.update',[PERM.TEMPLATE_MANAGE]);
add('DELETE','/models/:id','models.delete',[PERM.TEMPLATE_MANAGE]);
add('GET','/templates','templates.list',[PERM.TEMPLATE_MANAGE]);
add('GET','/templates/:id/versions','templates.versions',[PERM.TEMPLATE_MANAGE]);
add('POST','/templates/:id/versions','templates.publish',[PERM.TEMPLATE_MANAGE]);
add('GET','/templates/:id','templates.get',[readTemplate]);
add('GET','/suppliers','suppliers.list',[PERM.SUPPLIER_VIEW]);
add('GET','/suppliers/:id','suppliers.get',[PERM.SUPPLIER_VIEW]);
add('POST','/suppliers','suppliers.create',[PERM.PURCHASE_MANAGE,PERM.SUPPLIER_VIEW]);
add('PUT','/suppliers/:id','suppliers.update',[PERM.PURCHASE_MANAGE,PERM.SUPPLIER_VIEW]);
add('DELETE','/suppliers/:id','suppliers.delete',[PERM.PURCHASE_MANAGE,PERM.SUPPLIER_VIEW]);
add('GET','/purchase-orders','purchase.list',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('POST','/purchase-orders/preview','purchase.preview',[PERM.PURCHASE_MANAGE,PERM.SUPPLIER_VIEW]);
add('POST','/purchase-orders/reconcile','purchase.reconcile',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('POST','/purchase-orders','purchase.create',[PERM.PURCHASE_MANAGE,PERM.SUPPLIER_VIEW]);
add('PUT','/purchase-orders/:id','purchase.update',[PERM.PURCHASE_MANAGE,PERM.SUPPLIER_VIEW]);
add('GET','/purchase-orders/:id','purchase.get',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('DELETE','/purchase-orders/:id','purchase.void',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('POST','/purchase-orders/:id/shipments','purchase.shipment',[PERM.PURCHASE_MANAGE]);
add('GET','/purchase-orders/:id/acceptance','purchase.acceptance',[PERM.ACCEPTANCE]);
add('POST','/purchase-orders/:id/acceptance','acceptance.submit',[PERM.ACCEPTANCE]);
add('POST','/shipments/preview','parcels.preview',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('POST','/shipments/receive-batch','parcels.receive',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('POST','/shipments/:id/receive','shipment.receive',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('GET','/shipments/:id/tracks','shipment.tracks',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('POST','/purchase-orders/:id/verify','acceptance.verify',[PERM.ACCEPTANCE]);
add('GET','/purchase-orders/:id/receipts','acceptance.list',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('GET','/acceptances/:id/evidence','acceptance.evidence',[[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]]);
add('POST','/acceptances/:id/resolve','acceptance.resolve',[PERM.ACCEPTANCE]);
add('POST','/inbound/identify-model','models.identify',[PERM.INBOUND]);
add('POST','/inbound/check-imei','inbound.check',[[PERM.INBOUND,PERM.ACCEPTANCE]]);
add('POST','/inbound/check-serial','inbound.checkSerial',[[PERM.INBOUND,PERM.ACCEPTANCE]]);
add('POST','/inbound/verify','inbound.verify',[[PERM.INBOUND,PERM.ACCEPTANCE]]);
add('POST','/inbound/reconcile','inbound.reconcile',[PERM.INBOUND,PERM.ACCEPTANCE]);
add('POST','/inbound/units','inbound.single',[PERM.INBOUND,PERM.ACCEPTANCE]);
add('POST','/inbound/batch','inbound.batch',[PERM.INBOUND,PERM.ACCEPTANCE]);
add('POST','/pricing/suggest','pricing.suggest',[PERM.INBOUND]);
add('GET','/pricing/cost-presets','pricing.presets',[PERM.INBOUND]);
add('GET','/units','units.list',inv);
add('PATCH','/units/share-flags','units.flags.batch',[PERM.SHARE,...inv]);
add('POST','/units/share-flags/check','units.flags.check',[PERM.SHARE,...inv]);
add('GET','/units/:id','units.get',inv);
add('DELETE','/units/:id','units.void',inv);
const editUnit = [...inv, [PERM.INBOUND, PERM.PRICE_EDIT]];
add('GET','/units/:id/public-media','units.album',[PERM.INBOUND,...inv]);
add('PUT','/units/:id/public-media','units.saveAlbum',[PERM.INBOUND,...inv]);
add('GET','/units/:id/edit-form','units.editForm',editUnit);
add('PATCH','/units/:id/details','units.edit',editUnit);
add('PATCH','/units/:id/sold-archive','units.soldArchive',inv);
add('PATCH','/units/:id/withdrawal','units.withdrawal',inv);
add('PATCH','/units/:id/price','units.price',[PERM.PRICE_EDIT,...inv]);
add('PATCH','/units/:id/share-flags','units.flags',[PERM.SHARE,...inv]);
add('GET','/units/:id/ledger','units.ledger',inv);
add('GET','/units/:id/label','units.label',[PERM.LABEL_PRINT,...inv]);
add('POST','/units/labels/preview','labels.preview',[PERM.LABEL_PRINT,...inv]);
add('POST','/units/labels/reconcile','labels.reconcile',[PERM.LABEL_PRINT,...inv]);
add('POST','/units/labels/export','units.labels.export',[PERM.LABEL_PRINT,...inv]);
add('GET','/label-template','labelTemplate.get',[PERM.LABEL_PRINT]);
add('PUT','/label-template','labelTemplate.save',[PERM.LABEL_PRINT]);
add('POST','/label-template/preview','studio.preview',[PERM.LABEL_PRINT]);
add('POST','/label-template/reconcile','studio.reconcile',[PERM.LABEL_PRINT]);
add('GET','/label-template/history','studio.history',[PERM.LABEL_PRINT]);
add('GET','/label-template/history/:version','studio.revision',[PERM.LABEL_PRINT]);
add('GET','/shop-sort','shopSort.get',[PERM.SHARE]);
add('PUT','/shop-sort','shopSort.save',[PERM.SHARE]);
add('PUT','/shop-sort/pins','shopSort.pins',[PERM.SHARE]);
add('POST','/shop-sort/selection','shopSort.selection',[PERM.SHARE,PERM.INVENTORY_VIEW]);
add('POST','/shop-sort/preview','shopSort.preview',[PERM.SHARE]);
add('POST','/shop-sort/reconcile','shopSort.reconcile',[PERM.SHARE]);
add('GET','/shop-sort/history','shopSort.history',[PERM.SHARE]);
add('GET','/shop-sort/history/:version','shopSort.revision',[PERM.SHARE]);
add('GET','/shop-home','shopHome.get',[PERM.SHARE]);
add('PUT','/shop-home','shopHome.save',[PERM.SHARE]);
add('POST','/shop-home/preview','shopHome.preview',[PERM.SHARE]);
add('POST','/shop-home/reconcile','shopHome.reconcile',[PERM.SHARE]);
add('GET','/shop-home/history','shopHome.history',[PERM.SHARE]);
add('GET','/shop-home/history/:version','shopHome.revision',[PERM.SHARE]);
add('GET','/units/:id/recheck-form','units.recheckForm',[PERM.ACCEPTANCE,...inv]);
add('POST','/units/:id/recheck','units.recheck',[PERM.ACCEPTANCE,...inv]);
add('POST','/units/:id/restock','units.restock',[PERM.INBOUND,...inv]);
add('GET','/stocktakes','records.list',count);
add('GET','/stocktakes/:id','records.get',count);
add('GET','/stocktakes/:id/items','records.items',count);
add('GET','/stocktakes/:id/extra','records.extra',count);
add('GET','/stocktakes/:id/resolutions','records.history',count);
add('POST','/stocktakes/:id/resolutions','records.resolve',count);
add('GET','/stocktake-sessions','sessions.list',count);
add('POST','/stocktake-sessions','sessions.create',count);
add('POST','/stocktake-sessions/preview','sessions.preview',count);
add('POST','/stocktake-sessions/reconcile','sessions.check',count);
add('GET','/stocktake-sessions/:id','sessions.get',count);
add('GET','/stocktake-sessions/:id/units','sessions.units',count);
add('GET','/stocktake-sessions/:id/extra','sessions.extra',count);
add('POST','/stocktake-sessions/:id/scans','sessions.scan',count);
add('POST','/stocktake-sessions/:id/undo','sessions.undo',count);
add('GET','/stocktake-sessions/:id/review','sessions.review',count);
add('POST','/stocktake-sessions/:id/close','sessions.close',count);
add('POST','/stocktake-sessions/:id/cancel','sessions.cancel',count);
add('GET','/sales/lookup','sales.lookup',[PERM.SALES_CREATE]);
add('POST','/sales/quote','sales.quote',[PERM.SALES_CREATE]);
add('POST','/sales-orders','sales.create',[PERM.SALES_CREATE]);
exports.main=require('./shared/startup-timing')(createHandler(routes),moduleStarted);
