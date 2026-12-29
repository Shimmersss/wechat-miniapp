-- 借还认机只接受完整标签或完整串码。归还优先从本单交接快照核对，禁止从搜索结果猜测。
CREATE FUNCTION public.loan_identity(v jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  mid text:=v->>'modelId'; form_v jsonb:=stock_form(mid); mode_v text:=stock_unit_mode(mid);
  sn text:=nullif(v->>'serialNo',''); a text:=nullif(v->>'imei1',''); b text:=nullif(v->>'imei2','');
  key_v text; col jsonb; attrs jsonb:='{}'; prior uuid[]; u units; code text;
BEGIN
  IF mode_v='imei' THEN
    IF sn IS NOT NULL THEN PERFORM stock_error('P0400','该型号须登记 IMEI，不可用序列号代替'); END IF;
    PERFORM stock_imei(a);
  ELSE
    sn:=stock_serial(sn);
    IF mode_v='serial' AND (a IS NOT NULL OR b IS NOT NULL) THEN PERFORM stock_error('P0400','该型号只登记序列号'); END IF;
  END IF;
  IF b IS NOT NULL AND (a IS NULL OR a=b) THEN PERFORM stock_error('P0400','请先填主卡，主副卡不能重复'); END IF;
  FOR code IN SELECT c FROM unnest(ARRAY[a,b]) c WHERE c IS NOT NULL LOOP
    PERFORM stock_imei(code);
    IF EXISTS(SELECT FROM tac_mappings WHERE tac=left(code,8) AND model_id<>mid) THEN
      PERFORM stock_error('P0409','IMEI 与已登记的型号不符，请核对');
    END IF;
  END LOOP;
  FOREACH key_v IN ARRAY ARRAY['grade','storage','color','ram'] LOOP
    IF nullif(v->>key_v,'') IS NOT NULL THEN
      SELECT f INTO col FROM jsonb_array_elements(form_v->'fields') f WHERE f->>'key'=key_v;
      IF NOT FOUND THEN PERFORM stock_error('P0400','该型号未配置相应参数，请刷新型号'); END IF;
      PERFORM stock_values(jsonb_build_array(col),jsonb_build_object(key_v,v->key_v));
      attrs:=attrs||jsonb_build_object(key_v,v->key_v);
    END IF;
  END LOOP;
  IF EXISTS(SELECT FROM repair_external_slots WHERE identifier IN (a,b,sn)) THEN
    PERFORM stock_error('P0409','该设备仍在外部维修中');
  END IF;
  IF EXISTS(SELECT FROM unit_identifiers WHERE imei IN (a,b) AND unit_id IS NULL)
    OR EXISTS(SELECT FROM acceptance_items i JOIN acceptance_batches bat ON bat.id=i.batch_id
      JOIN purchase_orders po ON po.id=bat.purchase_id WHERE i.result='fail' AND i.unit_id IS NULL
        AND i.resolution IN ('none','dispute') AND po.status<>'voided'
        AND (i.imei1 IN (a,b) OR i.imei2 IN (a,b) OR (i.serial_no=sn AND i.model_id=mid))) THEN
    PERFORM stock_error('P0409','该串码尚有未处理的验收异常');
  END IF;
  SELECT array_agg(id) INTO prior FROM (
    SELECT id FROM units WHERE model_id=mid AND serial_no=sn AND status<>'voided'
    UNION SELECT unit_id FROM unit_identifiers WHERE imei IN (a,b)
  ) existing;
  IF cardinality(prior)>0 THEN
    SELECT * INTO u FROM units WHERE id=prior[1];
    IF NOT FOUND OR cardinality(prior)<>1 OR u.ownership<>'borrowed' OR u.status<>'returned' OR u.model_id<>mid
      OR u.serial_no IS DISTINCT FROM sn OR u.imei1 IS DISTINCT FROM a OR u.imei2 IS DISTINCT FROM b
      OR EXISTS(SELECT FROM loan_active_units WHERE unit_id=u.id)
      OR (SELECT count(*) FROM unit_identifiers WHERE unit_id=u.id AND imei IN (a,b))<>num_nonnulls(a,b) THEN
      PERFORM stock_error('P0409','串码已被占用，重借时须与已归还设备的型号、主副卡和序列号一致');
    END IF;
  END IF;
  RETURN attrs||jsonb_build_object('modelId',mid,'name',form_v->>'modelName','condition',coalesce(v->>'condition','used'),
    'imei1',a,'imei2',b,'serialNo',sn,'templateVersion',form_v->'version','unitId',u.id,
    'ledger',(SELECT max(id) FROM inventory_ledger WHERE unit_id=u.id));
END $$;

CREATE FUNCTION public.loan_codes(s jsonb,full_codes boolean) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('imeiMasked',CASE WHEN length(s->>'imei1')>6
      THEN left(s->>'imei1',2)||'****'||right(s->>'imei1',4) END,
    'serialMasked',stock_mask_serial(s->>'serialNo'))) || CASE WHEN full_codes
    THEN jsonb_strip_nulls(jsonb_build_object('imei1',s->>'imei1','imei2',nullif(s->>'imei2',''),'serialNo',s->>'serialNo'))
    ELSE '{}'::jsonb END
$$;

CREATE FUNCTION public.loan_device_plan(d jsonb,usr jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  typ text:=d->>'type'; bor boolean:=typ='borrow_in'; back boolean:=typ='return';
  inp jsonb:=CASE WHEN bor THEN d->'devices' ELSE coalesce(d->'unitIds',d->'codes') END;
  oid uuid:=(d->>'id')::uuid; dev jsonb; i int:=0; code text; uid uuid; same_ids uuid[];
  u units; row_v jsonb; row_state text; seen text[]:='{}'; plan_v jsonb:='[]'; msg text;
BEGIN
  PERFORM loan_staff(usr);
  IF typ IS NULL OR typ NOT IN ('loan_out','borrow_in','return') OR jsonb_typeof(inp) IS DISTINCT FROM 'array'
    OR jsonb_array_length(inp) NOT BETWEEN 1 AND 50 THEN PERFORM stock_error('P0400','每次核对 1 至 50 台设备'); END IF;
  IF typ='loan_out' AND NOT coalesce(usr->'permissions' ? 'inventory:view',false) THEN
    PERFORM stock_error('P0403','无权限查看库存');
  END IF;
  IF back AND NOT EXISTS(SELECT FROM loan_states WHERE order_id=oid AND status<>'voided') THEN
    PERFORM stock_error('P0404','借还单不存在或已作废');
  END IF;
  FOR dev IN SELECT value FROM jsonb_array_elements(inp) LOOP
    i:=i+1; code:=trim(dev#>>'{}');
    IF back THEN
      SELECT array_agg(li.unit_id) INTO same_ids FROM loan_items li WHERE li.order_id=oid AND
        (li.unit_id::text=lower(code) OR li.snapshot->>'imei1'=code OR li.snapshot->>'imei2'=code OR li.snapshot->>'serialNo'=upper(code));
      IF cardinality(same_ids)>1 THEN PERFORM stock_error('P0409','本单有多台使用相同序列号，请扫设备标签或手动选择'); END IF;
      uid:=same_ids[1];
      SELECT li.snapshot,ls.status INTO row_v,row_state FROM loan_items li JOIN loan_item_states ls ON ls.item_id=li.id
        WHERE li.order_id=oid AND li.unit_id=uid;
      IF NOT FOUND THEN PERFORM stock_error('P0404','没有在这张借还单找到该设备'); END IF;
      IF row_state<>'active' THEN PERFORM stock_error('P0409','该设备已归还，请刷新单据'); END IF;
      row_v:=row_v||jsonb_build_object('unitId',uid);
    ELSIF bor THEN
      row_v:=loan_identity(dev);
      uid:=(row_v->>'unitId')::uuid;
      FOR code IN SELECT c FROM unnest(ARRAY[row_v->>'imei1',row_v->>'imei2',
          (row_v->>'modelId')||':'||(row_v->>'serialNo')]) c WHERE c IS NOT NULL LOOP
        IF code=ANY(seen) THEN PERFORM stock_error('P0400','本批已有相同串码'); END IF;
        seen:=array_append(seen,code);
      END LOOP;
    ELSE
      uid:=CASE WHEN d ? 'unitIds' THEN code::uuid ELSE stock_find_unit(lower(code)) END;
      SELECT * INTO u FROM units WHERE id=uid;
      IF NOT FOUND THEN PERFORM stock_error('P0404','没有匹配的设备，请核对完整串码或设备标签'); END IF;
      IF u.status<>'in_stock' OR u.ownership<>'own' OR EXISTS(SELECT FROM loan_active_units WHERE unit_id=uid) THEN
        PERFORM stock_error('P0409','仅限自有可售设备，曾出借的请先完成归还复检并结单');
      END IF;
      row_v:=jsonb_build_object('unitId',uid,'name',(SELECT name FROM models WHERE id=u.model_id),
        'modelId',u.model_id,'condition',u.condition_type,'imei1',u.imei1,'imei2',u.imei2,'serialNo',u.serial_no,
        'storage',u.attributes->'storage','color',u.attributes->'color','grade',u.attributes->'grade','ram',u.attributes->'ram',
        'ledger',(SELECT max(id) FROM inventory_ledger WHERE unit_id=uid));
    END IF;
    IF uid::text=ANY(seen) THEN PERFORM stock_error('P0400','设备已在本批中，主副卡属于同一台'); END IF;
    IF uid IS NOT NULL THEN seen:=array_append(seen,uid::text); END IF;
    plan_v:=plan_v||jsonb_build_array(row_v||jsonb_build_object('position',i));
  END LOOP;
  RETURN plan_v;
EXCEPTION WHEN SQLSTATE 'P0400' OR SQLSTATE 'P0404' OR SQLSTATE 'P0409' THEN
  GET STACKED DIAGNOSTICS msg=MESSAGE_TEXT;
  PERFORM stock_error(SQLSTATE,CASE WHEN i>0 AND jsonb_array_length(inp)>1 THEN '第 '||i||' 台，' ELSE '' END||msg);
END $$;

CREATE FUNCTION public.loan_plan_version(plan_v jsonb,d jsonb,usr jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT md5((usr->>'id')||':'||(d->>'type')||':'||plan_v::text)
$$;

CREATE FUNCTION public.api_loan_preflight(p_data jsonb,p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE plan_v jsonb:=loan_device_plan(p_data,p_user); result jsonb;
BEGIN
  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('unitId',s->'unitId','name',s->'name','modelId',s->'modelId',
    'position',s->'position','condition',s->'condition','storage',s->'storage','color',s->'color','grade',s->'grade',
    'ram',s->'ram','repeat',p_data->>'type'='borrow_in' AND s->>'unitId' IS NOT NULL))
    ||loan_codes(s,stock_can(p_user,'fullImei')) ORDER BY ordinality) INTO result
    FROM jsonb_array_elements(plan_v) WITH ORDINALITY r(s,ordinality);
  RETURN jsonb_build_object('list',result,'total',jsonb_array_length(result),'page',1,'pageSize',jsonb_array_length(result),
    'handoverVersion',loan_plan_version(plan_v,p_data,p_user),'today',(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date);
END $$;

REVOKE ALL ON FUNCTION loan_identity(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION loan_identity(jsonb) TO service_role;
REVOKE ALL ON FUNCTION loan_codes(jsonb,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION loan_codes(jsonb,boolean) TO service_role;
REVOKE ALL ON FUNCTION loan_device_plan(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION loan_device_plan(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION loan_plan_version(jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION loan_plan_version(jsonb,jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_loan_preflight(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_loan_preflight(jsonb,jsonb) TO service_role;
