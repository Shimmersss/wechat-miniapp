-- 返回顺序使用原采购行号；旧单据沿用原来的 id 顺序。
-- 新详情首屏不附带所有验收设备。旧客户端仍可读取原异常明细。
CREATE FUNCTION public.stock_purchase_record(target uuid,params jsonb,u jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE result jsonb;
BEGIN
  SELECT to_jsonb(o)||jsonb_build_object('supplier_name',s.name,'supplier_version',s.revision,
    'supplier_active',s.active AND s.deleted_at IS NULL,'owner',stock_operator(o.owner_id),
    'canVoid',u->>'role'='boss','today',(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date,
    'shipments',coalesce((
      SELECT jsonb_agg(to_jsonb(h)||jsonb_build_object(
        'signer',CASE WHEN h.signed_by IS NOT NULL THEN stock_operator(h.signed_by) END,
        'attached',CASE WHEN f.id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object(
          'id',f.id,'owner_id',f.owner_id,'mime',f.mime,'scope',f.scope,'field_key','shipmentReceipt')) END
      ) ORDER BY h.shipped_at,h.id) FROM shipments h LEFT JOIN files f ON f.id=h.receipt_file_id
        AND f.scope='internal' AND stock_can(u,'internalNote') AND params->>'view'='overview'
        WHERE h.purchase_id=target
    ),'[]'),
    'lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('name',m.name,'template_id',m.template_id)
        ORDER BY l.line_no,l.id) FROM purchase_lines l JOIN models m ON m.id=l.model_id WHERE l.purchase_id=target),'[]'),
    'unresolved',(SELECT count(*) FROM acceptance_items a JOIN acceptance_batches b ON b.id=a.batch_id
      WHERE b.purchase_id=target AND a.result='fail' AND a.resolution IN ('none','dispute')),
    'exceptions',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',a.id,'purchase_line_id',a.purchase_line_id,'model_id',a.model_id,
        'name',m.name,'imei1',a.imei1,'imei2',a.imei2,'serial_no',a.serial_no,'no_serial_reason',a.no_serial_reason,
        'reason',a.reason,'resolution',a.resolution,'attributes',jsonb_build_object('_observedModel',a.attributes->'_observedModel'))
        ORDER BY a.created_at,a.id)
      FROM acceptance_items a JOIN acceptance_batches b ON b.id=a.batch_id JOIN models m ON m.id=a.model_id
        WHERE b.purchase_id=target AND a.result='fail'
          AND (coalesce(params->>'view','')<>'overview' OR a.id=(params->>'exceptionId')::uuid)
    ),'[]')) INTO result FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id
    WHERE o.id=target AND o.status<>'voided';
  IF result IS NULL THEN PERFORM stock_error('P0404','采购单不存在或已删除'); END IF;
  RETURN result;
END $$;

-- 预览与写入共用一套采购规格及金额计算，仅使用本次输入的成本，绝不从库存倒查。
CREATE FUNCTION public.stock_purchase_plan(d jsonb,u jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  supplier suppliers; model_form jsonb; f jsonb; v jsonb; k text; attrs jsonb;
  line jsonb; i int; goods numeric:=0; qty int:=0; n int; unit_cost numeric;
  freight numeric:=stock_money(coalesce(d->'freight','0')); lines jsonb:='[]'; forms jsonb:='{}'; mid text;
BEGIN
  SELECT * INTO supplier FROM suppliers WHERE id=stock_text(d->'supplierId','供应商',36)::uuid AND active AND deleted_at IS NULL;
  IF NOT FOUND THEN PERFORM stock_error('P0400','供应商不存在或已停用'); END IF;
  IF d ? 'supplierVersion' AND (d->>'supplierVersion')::bigint IS DISTINCT FROM supplier.revision THEN
    PERFORM stock_error('P0409','供应商已变更，请重新选择后核对');
  END IF;
  IF jsonb_typeof(d->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(d->'lines') NOT BETWEEN 1 AND 100 THEN
    PERFORM stock_error('P0400','采购明细须为 1～100 行');
  END IF;
  FOR line,i IN SELECT value,ordinality::int FROM jsonb_array_elements(d->'lines') WITH ORDINALITY LOOP
    n:=(line->>'quantity')::int; unit_cost:=stock_money(line->'unitCost');
    IF n IS NULL OR n NOT BETWEEN 1 AND 1000 THEN PERFORM stock_error('P0400','单行数量须为 1～1000'); END IF;
    goods:=goods+unit_cost*n; qty:=qty+n;
    IF qty>10000 OR goods+freight>999999999999.99 THEN PERFORM stock_error('P0400','采购数量超过 10000 台或合计金额超限'); END IF;
    mid:=stock_text(line->'modelId','采购型号',60);
    IF NOT forms ? mid THEN forms:=forms||jsonb_build_object(mid,stock_form(mid)); END IF;
    model_form:=forms->mid;
    attrs:='{}';
    FOREACH k IN ARRAY ARRAY['storage','ram','color','version'] LOOP
      v:=line->'attributes'->k;
      CONTINUE WHEN v IS NULL OR v IN ('null','""');
      SELECT value INTO f FROM jsonb_array_elements(model_form->'fields') WHERE value->>'key'=k;
      IF NOT FOUND OR f->>'type' NOT IN ('select','number','text') THEN
        PERFORM stock_error('P0400','第 '||i||' 行型号规格已变更，请重新选择');
      END IF;
      IF length(v#>>'{}')>100 THEN PERFORM stock_error('P0400','单项规格最多 100 字'); END IF;
      BEGIN
        PERFORM stock_values(jsonb_build_array(f),jsonb_build_object(k,v));
      EXCEPTION WHEN SQLSTATE 'P0400' THEN PERFORM stock_error('P0400','第 '||i||' 行，'||SQLERRM); END;
      attrs:=attrs||jsonb_build_object(k,v);
    END LOOP;
    lines:=lines||jsonb_build_array(jsonb_build_object('modelId',mid,'modelName',model_form->>'modelName','attributes',attrs,
      'quantity',n,'unitCost',unit_cost,'amount',round(unit_cost*n,2)));
  END LOOP;
  RETURN jsonb_build_object('supplierId',supplier.id,'supplier',supplier.name,'supplierVersion',supplier.revision,
    'freight',freight,'goods',round(goods,2),'amount',round(goods+freight,2),'qty',qty,'lines',lines,
    'expectedAt',(d->>'expectedAt')::date);
END $$;

-- 采购写入和验收共用核对记录。只留结果编号，打开历史单据时再检查当前权限。
CREATE TABLE public.purchase_submissions (
  actor_id uuid NOT NULL REFERENCES public.users(id),request_key varchar(80) NOT NULL,
  kind text NOT NULL CHECK (kind IN ('create','update','accept','reinspect')),
  payload_hash text, receipt jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((payload_hash IS NULL) = (receipt IS NULL)),
  PRIMARY KEY(actor_id,request_key)
);
ALTER TABLE public.purchase_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.purchase_submissions FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.purchase_submissions TO service_role;

CREATE FUNCTION public.api_procurement(p_action text,p_params jsonb,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid;
  perms jsonb:=coalesce(p_user->'permissions','[]'); target uuid:=(p_params->>'id')::uuid;
  pid uuid; old purchase_orders; shipment shipments; sid uuid; plan jsonb; note text;
  result jsonb; receipt jsonb; prior purchase_submissions; fingerprint text;
  key_v text:=p_data->>'requestKey'; kind_v text;
BEGIN
  IF actor IS NULL OR nullif(p_user->>'staffNo','') IS NULL OR NOT perms ?| ARRAY['purchase:manage','acceptance:do'] THEN
    PERFORM stock_error('P0403','无权限查看采购单');
  END IF;
  IF p_action='purchase.get' THEN RETURN stock_purchase_record(target,p_data,p_user); END IF;
  IF p_action='purchase.acceptance' THEN
    IF NOT perms ? 'acceptance:do' THEN PERFORM stock_error('P0403','无权限验收设备'); END IF;
    RETURN stock_purchase_record(target,p_data,p_user);
  END IF;
  kind_v:=CASE p_action WHEN 'purchase.preview' THEN 'preview' WHEN 'purchase.create' THEN 'create'
    WHEN 'purchase.update' THEN 'update' WHEN 'purchase.reconcile' THEN p_data->>'kind'
    WHEN 'acceptance.submit' THEN 'accept' WHEN 'acceptance.resolve' THEN
      CASE WHEN p_data->>'action'='reinspect' THEN 'reinspect' ELSE 'resolve' END ELSE NULL END;
  IF kind_v IN ('create','update','preview') AND (NOT perms ?& ARRAY['purchase:manage','supplier:view'] OR NOT stock_can(p_user,'supplier')) THEN
    PERFORM stock_error('P0403','无权限维护采购单');
  END IF;
  IF kind_v IN ('accept','reinspect','resolve') AND NOT perms ? 'acceptance:do' THEN PERFORM stock_error('P0403','无权限验收设备'); END IF;
  IF p_action='purchase.preview' THEN RETURN stock_purchase_plan(p_data,p_user); END IF;
  IF p_action='purchase.reconcile' AND (kind_v IS NULL OR kind_v NOT IN ('create','update','accept','reinspect') OR key_v IS NULL) THEN
    PERFORM stock_error('P0400','核对信息无效');
  END IF;

  IF key_v IS NOT NULL AND kind_v IN ('create','update','accept','reinspect') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('purchase:'||actor::text||':'||key_v,0));
    SELECT * INTO prior FROM purchase_submissions WHERE actor_id=actor AND request_key=key_v;
    IF FOUND AND prior.kind<>kind_v THEN PERFORM stock_error('P0409','核对编号对应其他采购操作'); END IF;
    IF p_action='purchase.reconcile' THEN
      IF prior.receipt IS NOT NULL THEN RETURN prior.receipt||jsonb_build_object('state','committed'); END IF;
      IF prior.actor_id IS NULL THEN
        INSERT INTO purchase_submissions(actor_id,request_key,kind) VALUES(actor,key_v,kind_v);
        PERFORM stock_audit(p_user,p_request_id,'结束未写入的采购提交',key_v,NULL,jsonb_build_object('kind',kind_v));
      END IF;
      RETURN jsonb_build_object('state','closed');
    END IF;
    fingerprint:=encode(sha256(convert_to(jsonb_build_array(p_action,target,p_data-'requestKey')::text,'UTF8')),'hex');
    IF prior.actor_id IS NOT NULL THEN
      IF prior.receipt IS NULL THEN PERFORM stock_error('P0409','本次操作已结束，请重新核对'); END IF;
      IF prior.payload_hash<>fingerprint THEN PERFORM stock_error('P0409','该编号已用于其他采购内容'); END IF;
      IF kind_v IN ('create','update') THEN
        RETURN stock_purchase_record((prior.receipt->>'id')::uuid,'{"view":"overview"}',p_user);
      END IF;
      RETURN prior.receipt;
    END IF;
  END IF;

  IF p_action IN ('purchase.update','purchase.shipment','purchase.void','shipment.receive','acceptance.submit','acceptance.resolve') THEN
    IF p_action='shipment.receive' THEN
      SELECT purchase_id INTO pid FROM shipments WHERE id=target;
    ELSIF p_action='acceptance.resolve' THEN
      SELECT b.purchase_id INTO pid FROM acceptance_items i JOIN acceptance_batches b ON b.id=i.batch_id WHERE i.id=target;
    ELSE pid:=target; END IF;
    SELECT * INTO old FROM purchase_orders WHERE id=pid FOR UPDATE;
    IF NOT FOUND OR old.status='voided' THEN PERFORM stock_error('P0404','采购单不存在或已删除'); END IF;
    IF p_data ? 'version' AND old.revision IS DISTINCT FROM (p_data->>'version')::bigint THEN
      PERFORM stock_error('P0409','采购单已有变化，请核对最新进度');
    END IF;
  END IF;
  CASE p_action
  WHEN 'purchase.create','purchase.update' THEN
    IF kind_v='update' AND old.status<>'pending_ship' THEN PERFORM stock_error('P0409','已发货的采购单不能修改明细'); END IF;
    IF kind_v='update' AND NOT stock_can(p_user,'cost') THEN PERFORM stock_error('P0403','无权限修改原采购成本'); END IF;
    pid:=coalesce(target,gen_random_uuid());
    sid:=(p_data->>'supplierId')::uuid;
    PERFORM 1 FROM suppliers WHERE id=sid FOR SHARE;
    PERFORM 1 FROM models WHERE id IN (SELECT value->>'modelId' FROM jsonb_array_elements(p_data->'lines')) ORDER BY id FOR SHARE;
    plan:=stock_purchase_plan(p_data,p_user);
    note:=CASE WHEN stock_can(p_user,'internalNote') THEN stock_text(p_data->'remark','采购备注',1000,true) ELSE coalesce(old.remark,'') END;
    IF kind_v='create' THEN
      INSERT INTO purchase_orders(id,no,supplier_id,expected_at,freight,amount,quantity,owner_id,remark)
        VALUES(pid,'PO'||to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYYMMDD')||'-'||left(replace(pid::text,'-',''),16),
          sid,(plan->>'expectedAt')::date,(plan->>'freight')::numeric,(plan->>'amount')::numeric,(plan->>'qty')::int,actor,note);
    ELSE
      UPDATE purchase_orders SET supplier_id=sid,expected_at=(plan->>'expectedAt')::date,freight=(plan->>'freight')::numeric,
        amount=(plan->>'amount')::numeric,quantity=(plan->>'qty')::int,remark=note WHERE id=pid;
      DELETE FROM purchase_lines WHERE purchase_id=pid;
    END IF;
    INSERT INTO purchase_lines(id,purchase_id,line_no,model_id,expected_attributes,quantity,unit_cost)
      SELECT gen_random_uuid(),pid,ordinality::int,value->>'modelId',value->'attributes',(value->>'quantity')::int,(value->>'unitCost')::numeric
      FROM jsonb_array_elements(plan->'lines') WITH ORDINALITY;
    PERFORM stock_audit(p_user,p_request_id,CASE WHEN kind_v='create' THEN '创建采购单' ELSE '修改采购单' END,pid::text,
      CASE WHEN old.id IS NOT NULL THEN jsonb_build_object('qty',old.quantity,'supplierId',old.supplier_id) END,
      jsonb_build_object('qty',plan->'qty','supplierId',sid));
    IF p_data ? 'shipment' THEN
      PERFORM api_stock('purchase.shipment',jsonb_build_object('id',pid),p_data->'shipment',p_user,p_request_id);
    END IF;
    result:=stock_purchase_record(pid,'{"view":"overview"}',p_user);
    receipt:=jsonb_build_object('id',pid,'no',result->>'no','qty',result->'quantity');
  WHEN 'purchase.shipment','purchase.void' THEN
    IF p_action='purchase.shipment' AND NOT perms ? 'purchase:manage' THEN PERFORM stock_error('P0403','无权限登记快递'); END IF;
    RETURN api_stock(p_action,p_params,p_data,p_user,p_request_id);
  WHEN 'shipment.receive' THEN
    SELECT * INTO shipment FROM shipments WHERE id=target FOR UPDATE;
    IF shipment.status='signed' THEN RETURN jsonb_build_object('received',true,'alreadySigned',true,'purchaseStatus',old.status); END IF;
    result:=api_stock(p_action,p_params,p_data,p_user,p_request_id);
    UPDATE shipments SET signed_by=actor,receipt_note=CASE WHEN stock_can(p_user,'internalNote') THEN
      stock_text(p_data->'note','签收备注',500,true) ELSE '' END WHERE id=target;
    RETURN result;
  WHEN 'acceptance.submit','acceptance.resolve' THEN
    IF kind_v='accept' AND EXISTS(SELECT FROM acceptance_batches WHERE request_key=key_v AND operator_id<>actor) THEN
      PERFORM stock_error('P0409','验收编号已被使用');
    END IF;
    result:=api_stock(p_action,p_params,p_data,p_user,p_request_id);
    receipt:=result||jsonb_build_object('poId',pid);
    result:=receipt;
  ELSE PERFORM stock_error('P0400','不支持的采购操作');
  END CASE;
  IF key_v IS NOT NULL AND kind_v IN ('create','update','accept','reinspect') THEN
    INSERT INTO purchase_submissions(actor_id,request_key,kind,payload_hash,receipt) VALUES(actor,key_v,kind_v,fingerprint,receipt);
  END IF;
  RETURN result;
EXCEPTION
  WHEN unique_violation THEN PERFORM stock_error('P0409','单据或串码已存在，请核对');
  WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow OR invalid_datetime_format
    OR foreign_key_violation OR check_violation OR not_null_violation OR string_data_right_truncation THEN
    PERFORM stock_error('P0400','采购资料无效或记录不存在');
  WHEN deadlock_detected OR serialization_failure OR lock_not_available THEN
    PERFORM stock_error('P0409','其他员工正在操作，请核对最新进度');
END $$;

REVOKE ALL ON FUNCTION stock_purchase_record(uuid,jsonb,jsonb),stock_purchase_plan(jsonb,jsonb),
  api_procurement(text,jsonb,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stock_purchase_record(uuid,jsonb,jsonb),stock_purchase_plan(jsonb,jsonb),
  api_procurement(text,jsonb,jsonb,jsonb,text) TO service_role;
