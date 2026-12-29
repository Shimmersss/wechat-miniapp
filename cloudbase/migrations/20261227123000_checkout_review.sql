-- 新收银台复用既有开单事务。设备锁按 UUID 排序，销售单与顾客联按操作员勾选顺序展示。
CREATE FUNCTION public.api_sales_checkout(mode_v text,d jsonb,usr jsonb,req text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  actor uuid:=sales_work_user(usr,ARRAY['sales:create']);
  submitting boolean:=mode_v='submit';
  input_v jsonb:=d-ARRAY['requestKey','reviewVersion','confirmed','paymentConfirmed','priceReason'];
  key_v text;
  previous sales_orders;
  ids uuid[];
  request_v uuid:=(d->>'customerRequestId')::uuid;
  referral customer_requests;
  state_v customer_request_states;
  order_v agent_orders;
  files_v jsonb;
  plan jsonb;
  review jsonb;
  stamp text;
  oid uuid;
BEGIN
  IF mode_v IS NULL OR mode_v NOT IN ('preview','submit')
    OR jsonb_typeof(d->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(d->'items') NOT BETWEEN 1 AND 100
    OR NOT coalesce(d->>'payMethod' IN ('微信','支付宝','现金','银行卡','分期'),false) THEN
    PERFORM stock_error('P0400','请核对设备与收款方式'); END IF;
  SELECT array_agg((value->>'unitId')::uuid ORDER BY n) INTO ids
    FROM jsonb_array_elements(d->'items') WITH ORDINALITY x(value,n);
  IF cardinality(ids)<>(SELECT count(DISTINCT id) FROM unnest(ids) id) OR EXISTS(
    SELECT FROM jsonb_array_elements(d->'items')
    WHERE NOT coalesce(value->>'channel' IN ('retail','wholesale','agent'),false)) THEN
    PERFORM stock_error('P0400','设备重复或渠道不符'); END IF;
  IF submitting THEN
    key_v:=stock_text(d->'requestKey','提交编号',80);
    IF d->'confirmed' IS DISTINCT FROM 'true'::jsonb OR d->'paymentConfirmed' IS DISTINCT FROM 'true'::jsonb THEN
      PERFORM stock_error('P0400','请确认实际到账'); END IF;
    -- 与原有核对接口共用同一把锁。已入账的提交不得因设备已售或文件已关联而误报失败。
    PERFORM pg_advisory_xact_lock(hashtextextended('sales-submission:sale:'||key_v,0));
    SELECT * INTO previous FROM sales_orders WHERE request_key=key_v;
    IF FOUND THEN
      IF previous.seller_id IS DISTINCT FROM actor OR previous.request_hash IS DISTINCT FROM md5(d::text) THEN
        PERFORM stock_error('P0409','提交编号与当前收银单不符'); END IF;
      RETURN jsonb_build_object('id',previous.id,'no',previous.no,'amount',previous.amount,
        'payMethod',previous.pay_method,'quantity',cardinality(ids));
    END IF;
    IF EXISTS(SELECT FROM sales_closed_submissions WHERE actor_id=actor AND kind='sale' AND request_key=key_v) THEN
      PERFORM stock_error('P0409','该提交已结束，请重新核对后操作'); END IF;
  END IF;

  PERFORM agent_release_expired_units(ids);
  IF d ? 'receipts' THEN
    files_v:=stock_files(d->'receipts','internal',usr,true);
    IF EXISTS(SELECT FROM jsonb_array_elements(files_v) x JOIN files f ON f.id=(x->>'fileId')::uuid
      WHERE f.owner_id IS DISTINCT FROM actor OR f.upload_purpose IS DISTINCT FROM 'sales_receipt'
        OR EXISTS(SELECT FROM unit_files WHERE file_id=f.id)
        OR EXISTS(SELECT FROM shipments WHERE receipt_file_id=f.id)
        OR EXISTS(SELECT FROM acceptance_items WHERE attributes->'_receiptImages' @> jsonb_build_array(x))) THEN
      PERFORM stock_error('P0400','仅可使用自己上传且未关联的收款凭证'); END IF;
  END IF;
  IF request_v IS NOT NULL THEN
    IF NOT coalesce(usr->'permissions' ? 'consult:manage',false) THEN
      PERFORM stock_error('P0403','无权限跟进顾客资料'); END IF;
    IF submitting THEN
      SELECT * INTO state_v FROM customer_request_states WHERE request_id=request_v FOR UPDATE;
    ELSE
      SELECT * INTO state_v FROM customer_request_states WHERE request_id=request_v FOR SHARE;
    END IF;
    SELECT * INTO referral FROM customer_requests WHERE id=request_v;
    IF NOT FOUND OR state_v.request_id IS NULL THEN PERFORM stock_error('P0404','找不到顾客意向'); END IF;
    IF state_v.status NOT IN ('new','contacted','confirmed')
      OR EXISTS(SELECT FROM sales_attributions WHERE customer_request_id=request_v) THEN
      PERFORM stock_error('P0409','意向已结束，请返回顾客跟进核对'); END IF;
    IF referral.unit_id IS NULL OR NOT referral.unit_id=ANY(ids) THEN
      PERFORM stock_error('P0400','本单需包含意向设备'); END IF;
    IF referral.kind='order' THEN
      order_v:=agent_sale_order(request_v,referral.unit_id,submitting);
      IF NOT d->'items' @> jsonb_build_array(jsonb_build_object('unitId',referral.unit_id,'channel','agent')) THEN
        PERFORM stock_error('P0400','意向设备必须按锁定的代理价成交'); END IF;
    END IF;
  END IF;
  IF submitting THEN
    -- 直接取排他锁，避免两台收银机同时将同一组共享锁升级为排他锁。
    PERFORM 1 FROM units WHERE id=ANY(ids) ORDER BY id FOR UPDATE;
  END IF;
  plan:=stock_sale('sales.quote','{}',input_v,usr,req);
  IF order_v.request_id IS NOT NULL AND order_v.lock_expires_at<=clock_timestamp() THEN
    PERFORM stock_error('P0409','代理锁定已到期，请回原意向核实'); END IF;

  WITH rows AS (
    SELECT p.n,x, (x->>'basePrice')::numeric AS base,(x->>'price')::numeric AS paid
    FROM unnest(ids) WITH ORDINALITY p(id,n) JOIN jsonb_array_elements(plan->'items') x
      ON (x->>'unitId')::uuid=p.id
  )
  SELECT jsonb_build_object('total',plan->'total','baseTotal',sum(base),
    'discount',sum(greatest(base-paid,0)),'surcharge',sum(greatest(paid-base,0)),
    'changeCount',count(*) FILTER(WHERE base<>paid),
    'items',jsonb_agg(x||jsonb_build_object('position',n,'changed',base<>paid) ORDER BY n))
    INTO review FROM rows;
  stamp:=md5(jsonb_build_array(actor,input_v,review,state_v.version,order_v.lock_expires_at)::text);
  IF NOT submitting THEN RETURN review||jsonb_build_object('reviewVersion',stamp); END IF;
  IF stamp IS DISTINCT FROM d->>'reviewVersion' THEN
    PERFORM stock_error('P0409','收银单已变化，请重新核对后确认'); END IF;
  IF (review->>'changeCount')::int>0 THEN PERFORM stock_text(d->'priceReason','成交改价原因',500); END IF;
  oid:=(api_sales_submission('sales.create','{}',d,usr,req)->>'id')::uuid;
  INSERT INTO sales_checkout_lines(sale_item_id,order_id,position,base_price)
    SELECT i.id,oid,(x->>'position')::int,(x->>'basePrice')::numeric
    FROM jsonb_array_elements(review->'items') x
    JOIN sales_items i ON i.order_id=oid AND i.unit_id=(x->>'unitId')::uuid;
  IF (SELECT count(*) FROM sales_checkout_lines WHERE order_id=oid)<>cardinality(ids) THEN
    PERFORM stock_error('P0409','成交明细发生变化，请重新核对'); END IF;
  RETURN (SELECT jsonb_build_object('id',o.id,'no',o.no,'amount',o.amount,
    'payMethod',o.pay_method,'quantity',cardinality(ids)) FROM sales_orders o WHERE o.id=oid);
EXCEPTION WHEN invalid_text_representation THEN PERFORM stock_error('P0400','收银信息格式无效');
  WHEN deadlock_detected OR serialization_failure OR lock_not_available THEN
    PERFORM stock_error('P0409','设备正在操作中，请刷新后再核对');
END $$;
REVOKE ALL ON FUNCTION public.api_sales_checkout(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_sales_checkout(text,jsonb,jsonb,text) TO service_role;
