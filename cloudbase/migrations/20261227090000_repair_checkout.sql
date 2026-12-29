-- 试算和入账共用同一份收支口径。已收款保留，本次仅登记新增实收或已实际退还的金额。
CREATE FUNCTION public.repair_finance_plan(r repair_orders,op text,d jsonb,usr jsonb,policy_v text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  perms jsonb:=usr->'permissions'; costs boolean:=stock_can(usr,'cost');
  profit boolean:=stock_can(usr,'profit') AND perms ? 'profit:view';
  internal boolean:=r.kind='inventory'; t jsonb; before_v numeric; parts_v numeric; fees_v numeric;
  charged numeric:=0; refunded numeric:=0; spend numeric:=0; net numeric; old_cost numeric; new_cost numeric;
  preview jsonb; unit_v units; review_v text; days_v int:=(d->>'warrantyDays')::int;
  today_v date:=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  methods text[]:=ARRAY['微信','支付宝','现金','银行卡','其他'];
BEGIN
  PERFORM repair_guard(usr,r,op='cancel');
  IF r.id IS NULL THEN PERFORM stock_error('P0404','维修单不存在'); END IF;
  IF op IS NULL OR op NOT IN ('close','refund','cancel') THEN PERFORM stock_error('P0400','不支持的维修操作'); END IF;
  IF op IN ('close','refund') AND NOT perms ? 'repair:cash' THEN PERFORM stock_error('P0403','无权登记维修收支'); END IF;
  IF op='refund' AND NOT perms ? 'sales:refund' THEN PERFORM stock_error('P0403','无退款权限'); END IF;
  IF d ? 'cost' AND NOT costs THEN PERFORM stock_error('P0403','无权登记维修费用'); END IF;
  IF r.version IS DISTINCT FROM (d->>'version')::int THEN PERFORM stock_error('P0409','维修单有更新，请刷新后核对'); END IF;
  IF r.status='cancelled' OR (r.status='completed' AND op<>'refund') THEN PERFORM stock_error('P0409','维修单已结束'); END IF;
  t:=repair_totals(r.id);
  before_v:=(t->>'received')::numeric; fees_v:=(t->>'expenses')::numeric; parts_v:=(t->>'parts')::numeric;
  IF op='close' THEN
    IF r.waiting_parts THEN PERFORM stock_error('P0409','仍在等配件，请先确认配件到齐并更新进度'); END IF;
    charged:=stock_money(d->'amount');
    IF internal AND charged<>0 THEN PERFORM stock_error('P0400','门店自有设备维修不收取对客费用'); END IF;
    IF d ? 'cost' THEN spend:=stock_money(d->'cost'); END IF;
    IF spend>0 AND NOT coalesce(d->>'costMethod'=ANY(methods),false) THEN PERFORM stock_error('P0400','请选择维修费用支付方式'); END IF;
    IF days_v NOT BETWEEN 0 AND 3650 THEN PERFORM stock_error('P0400','质保天数须在 0 到 3650 之间'); END IF;
    IF charged=0 AND jsonb_array_length(coalesce(d->'paymentProof','[]'))>0 THEN PERFORM stock_error('P0400','没有新增收款，请核对收款凭证'); END IF;
    IF spend=0 AND jsonb_array_length(coalesce(d->'expenseProof','[]'))>0 THEN PERFORM stock_error('P0400','没有新增费用，请核对费用凭证'); END IF;
  ELSIF op='refund' THEN
    IF internal THEN PERFORM stock_error('P0400','本店维修没有对客退款'); END IF;
    refunded:=stock_money(d->'amount');
    IF refunded<=0 OR refunded>before_v THEN PERFORM stock_error('P0400','退款必须大于零且不超过剩余实收'); END IF;
  ELSE
    IF before_v<>0 THEN PERFORM stock_error('P0409','取消前请先登记实际退款，退清已收款'); END IF;
    IF parts_v<>0 OR EXISTS(SELECT FROM repair_part_ledger WHERE order_id=r.id
        GROUP BY part_id HAVING sum(CASE WHEN kind='issue' THEN quantity ELSE -quantity END)>0) THEN
      PERFORM stock_error('P0409','请先核对原有领用配件');
    END IF;
  END IF;
  IF (charged>0 OR refunded>0) AND NOT coalesce(d->>'method'=ANY(methods),false) THEN
    PERFORM stock_error('P0400','请选择实际收退款方式');
  END IF;
  net:=stock_money(to_jsonb(before_v+charged-refunded));
  fees_v:=stock_money(to_jsonb(fees_v+spend));
  IF internal THEN
    SELECT * INTO unit_v FROM units WHERE id=r.unit_id;
    IF NOT FOUND OR unit_v.status<>'repairing' THEN PERFORM stock_error('P0409','设备已不在维修中'); END IF;
    IF policy_v IS NULL OR policy_v NOT IN ('capitalize','separate') THEN PERFORM stock_error('P0503','本店维修成本处理尚未配置'); END IF;
    old_cost:=unit_v.cost;
    new_cost:=stock_money(to_jsonb(old_cost+CASE WHEN policy_v='capitalize' THEN parts_v+fees_v ELSE 0 END));
  END IF;
  preview:=jsonb_strip_nulls(jsonb_build_object('operation',op,'version',r.version,'kind',r.kind,
    'next',CASE op WHEN 'close' THEN 'completed' WHEN 'cancel' THEN 'cancelled' ELSE r.status END,
    'inventoryAfter',CASE WHEN internal THEN 'recheck' END,
    'warrantyDays',days_v,'warrantyUntil',CASE WHEN days_v>0 THEN today_v+days_v END));
  IF perms ? 'repair:cash' THEN
    preview:=preview||jsonb_build_object('prior',before_v,'payment',charged,'refund',refunded,'net',net);
    IF NOT internal AND profit THEN preview:=preview||jsonb_build_object('profit',net-parts_v-fees_v); END IF;
  END IF;
  IF costs THEN
    preview:=preview||jsonb_build_object('partsCost',parts_v,'expense',spend,'expenses',fees_v,'totalCost',parts_v+fees_v);
    IF internal THEN preview:=preview||jsonb_build_object('policy',policy_v,'oldUnitCost',old_cost,'newUnitCost',new_cost); END IF;
  END IF;
  review_v:=md5(jsonb_build_array(usr->>'id',r.id,r.version,op,t,preview,
    d-'view'-'operation'-'requestKey'-'signature'-'confirmed'-'reason'-'reviewVersion',
    CASE WHEN internal THEN policy_v END,old_cost,new_cost,today_v)::text);
  RETURN preview||jsonb_build_object('reviewVersion',review_v);
END $$;

CREATE FUNCTION public.api_repair_preview(p_id uuid,p_data jsonb,p_user jsonb,p_policy text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE r repair_orders;
BEGIN
  PERFORM repair_guard(p_user,NULL);
  SELECT * INTO r FROM repair_orders WHERE id=p_id;
  IF NOT FOUND THEN PERFORM stock_error('P0404','维修单不存在'); END IF;
  RETURN repair_finance_plan(r,p_data->>'operation',p_data,p_user,p_policy);
END $$;

-- 结单时分别记录收款、维修费用和交接。费用凭证与取机照片用途分开，不替代库存复检。
CREATE FUNCTION public.repair_checkout(r repair_orders,d jsonb,usr jsonb,policy_v text,req text)
RETURNS void LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  actor uuid:=(usr->>'id')::uuid; why text:=stock_text(d->'reason','操作说明',500);
  notes text:=stock_text(d->'note','维修说明',2000,true); pickup text:=stock_text(d->'pickupName','交接人',100,true);
  cash_v numeric:=stock_money(d->'amount'); cost_v numeric:=coalesce((d->>'cost')::numeric,0);
  internal_v jsonb; previous text:=r.status;
BEGIN
  IF d->'confirmed' IS DISTINCT FROM 'true'::jsonb THEN PERFORM stock_error('P0400','请确认实际交接和收支'); END IF;
  IF cash_v>0 THEN
    INSERT INTO repair_payments(id,order_id,kind,amount,method,actor_id,reason)
      VALUES(gen_random_uuid(),r.id,'receipt',cash_v,d->>'method',actor,why);
  END IF;
  IF cost_v>0 THEN
    INSERT INTO repair_payments(id,order_id,kind,amount,method,actor_id,reason)
      VALUES(gen_random_uuid(),r.id,'expense',cost_v,d->>'costMethod',actor,why);
    internal_v:=jsonb_build_object('cost',cost_v);
  END IF;
  PERFORM repair_attach(r.id,d->'proof',usr,'pickup');
  PERFORM repair_attach(r.id,d->'paymentProof',usr,'payment');
  PERFORM repair_attach(r.id,d->'expenseProof',usr,'expense');
  PERFORM repair_finish(r,usr,policy_v);
  DELETE FROM repair_external_slots WHERE order_id=r.id;
  UPDATE repair_orders SET status='completed',version=version+1,waiting_parts=false,updated_at=now(),
    completed_at=now(),pickup_name=pickup,warranty_days=(d->>'warrantyDays')::int,
    diagnosis=coalesce(nullif(notes,''),diagnosis)
    WHERE id=r.id RETURNING * INTO r;
  INSERT INTO repair_events(id,order_id,actor_id,action,from_status,to_status,version,note,public_data,
    internal_data,request_key,request_hash)
    VALUES(gen_random_uuid(),r.id,actor,'close',previous,r.status,r.version,why,
      jsonb_build_object('amount',cash_v,'note',notes,'pickupName',pickup,'warrantyDays',r.warranty_days),
      internal_v,d->>'requestKey',d->>'signature');
  PERFORM stock_audit(usr,req,'维修处理:close',r.id::text,NULL,
    jsonb_build_object('status',r.status,'version',r.version,'receipt',cash_v,'warrantyDays',r.warranty_days),why);
END $$;

REVOKE ALL ON FUNCTION repair_finance_plan(repair_orders,text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_finance_plan(repair_orders,text,jsonb,jsonb,text) TO service_role;
REVOKE ALL ON FUNCTION api_repair_preview(uuid,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_repair_preview(uuid,jsonb,jsonb,text) TO service_role;
REVOKE ALL ON FUNCTION repair_checkout(repair_orders,jsonb,jsonb,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_checkout(repair_orders,jsonb,jsonb,text,text) TO service_role;
