-- 先把退款影响逐台列清，再用同一订单锁和最新库存、收益状态复核。
CREATE FUNCTION public.sales_refund_review(oid uuid,d jsonb,usr jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  actor_v uuid:=sales_work_user(usr,ARRAY['sales:refund']);
  kind_v text:=d->>'kind'; line record; items_v jsonb:='[]'; private_v jsonb:='[]';
  amount_v numeric; total_v numeric:=0; retained_v numeric:=0; net_v numeric; revisions int;
  effect text; finance boolean:=usr->'permissions' ?| ARRAY['agent:review','agent:settle'];
  result_v jsonb;
BEGIN
  IF coalesce(kind_v,'') NOT IN ('return','adjustment') OR jsonb_typeof(d->'items') IS DISTINCT FROM 'array'
    OR jsonb_array_length(d->'items') NOT BETWEEN 1 AND 100
    OR jsonb_array_length(d->'items')<>(SELECT count(DISTINCT (value->>'itemId')::uuid) FROM jsonb_array_elements(d->'items')) THEN
    PERFORM stock_error('P0400','请选择不同的退款明细'); END IF;
  SELECT o.amount-coalesce(sum(r.amount),0),count(r.id) INTO net_v,revisions
    FROM sales_orders o LEFT JOIN sales_refunds r ON r.order_id=o.id WHERE o.id=oid GROUP BY o.id;
  IF NOT FOUND THEN PERFORM stock_error('P0404','销售单不存在'); END IF;
  FOR line IN
    SELECT l.*,x.input,e.earning_id,e.status AS earning_status,e.amount AS earning_amount
      FROM jsonb_array_elements(d->'items') AS x(input)
      JOIN sales_work_lines(oid) l ON l.item_id=(x.input->>'itemId')::uuid
      LEFT JOIN LATERAL (
        SELECT es.earning_id,es.status,ae.amount FROM agent_earnings ae
          JOIN agent_earning_states es ON es.earning_id=ae.id JOIN agent_orders a ON a.request_id=ae.request_id
          WHERE ae.sale_order_id=oid AND ae.kind='earning' AND a.unit_id=l.unit_id
      ) e ON true
      ORDER BY l.pos
  LOOP
    IF line.reason='returned' THEN PERFORM stock_error('P0409','选择的设备已经退货，请核对销售单'); END IF;
    IF line.reason<>'' THEN PERFORM stock_error('P0409','设备已离开原销售周期，请刷新后核对'); END IF;
    amount_v:=CASE WHEN kind_v='return' AND NOT line.input ? 'amount' THEN line.remaining
      ELSE stock_money(line.input->'amount') END;
    IF amount_v>line.remaining OR (kind_v='adjustment' AND amount_v=0) THEN
      PERFORM stock_error('P0400','第 '||line.pos||' 台的退款金额不在可退范围内'); END IF;
    total_v:=total_v+amount_v;
    IF kind_v='return' THEN retained_v:=retained_v+line.remaining-amount_v; END IF;
    effect:=CASE WHEN kind_v<>'return' OR line.earning_id IS NULL THEN ''
      WHEN NOT finance THEN 'related' WHEN line.earning_status='pending' THEN 'reverse'
      WHEN line.earning_status='settled' THEN 'offset' ELSE '' END;
    IF kind_v='return' AND line.earning_id IS NOT NULL THEN
      private_v:=private_v||jsonb_build_array(jsonb_build_array(line.earning_id,line.earning_status,line.earning_amount));
    END IF;
    items_v:=items_v||jsonb_build_array(jsonb_build_object('position',line.pos,'itemId',line.item_id,
      'remaining',line.remaining,'amount',amount_v,'after',CASE WHEN kind_v='return' THEN 0 ELSE line.remaining-amount_v END,
      'effect',effect)||CASE WHEN effect IN ('reverse','offset') THEN jsonb_build_object('earning',line.earning_amount) ELSE '{}'::jsonb END);
  END LOOP;
  IF jsonb_array_length(items_v)<>jsonb_array_length(d->'items') THEN PERFORM stock_error('P0400','退款明细不属于本单'); END IF;
  result_v:=jsonb_build_object('orderId',oid,'kind',kind_v,'items',items_v,'total',total_v,
    'before',net_v,'after',net_v-total_v,'retained',retained_v,'refundCount',revisions);
  RETURN result_v||jsonb_build_object('reviewVersion',md5(jsonb_build_array(actor_v,result_v,private_v,d->'items')::text));
END $$;

CREATE FUNCTION public.api_sales_refund_work(oid uuid,mode_v text,d jsonb,usr jsonb,req text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  actor_v uuid:=sales_work_user(usr,ARRAY['sales:refund']);
  snapshot jsonb; key_v text; receipt sales_refunds;
BEGIN
  IF mode_v='preview' THEN RETURN sales_refund_review(oid,d,usr); END IF;
  IF mode_v<>'submit' OR d->'confirmed' IS DISTINCT FROM 'true'::jsonb THEN
    PERFORM stock_error('P0400','请先确认本次退款'); END IF;
  key_v:=stock_text(d->'requestKey','核对编号',80);
  PERFORM pg_advisory_xact_lock(hashtextextended('sales-submission:refund:'||key_v,0));
  -- 已收到同号提交时由原事务检查操作者、销售单和完整内容摘要，不能对新余额再做一笔。
  IF NOT EXISTS (SELECT FROM sales_refunds WHERE request_key=key_v) THEN
    IF NOT EXISTS (SELECT FROM sales_orders WHERE id=oid) THEN PERFORM stock_error('P0404','销售单不存在'); END IF;
    INSERT INTO sales_order_locks(order_id) VALUES(oid) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM sales_order_locks WHERE order_id=oid FOR UPDATE;
    PERFORM 1 FROM units u JOIN sales_items i ON i.unit_id=u.id AND i.order_id=oid
      JOIN jsonb_array_elements(d->'items') x ON i.id=(x->>'itemId')::uuid ORDER BY u.id FOR UPDATE OF u;
    IF d->>'kind'='return' THEN
      PERFORM 1 FROM agent_earnings e JOIN agent_earning_states s ON s.earning_id=e.id
        WHERE e.sale_order_id=oid AND e.kind='earning' ORDER BY e.id FOR UPDATE OF s;
    END IF;
    BEGIN
      snapshot:=sales_refund_review(oid,d,usr);
    EXCEPTION WHEN SQLSTATE 'P0400' THEN
      PERFORM stock_error('P0409','可退余额或明细已变，请核对新金额');
    END;
    IF snapshot->'reviewVersion' IS DISTINCT FROM d->'reviewVersion' THEN
      PERFORM stock_error('P0409','退款金额、库存或代理收益有变化，请核对新明细'); END IF;
  END IF;
  PERFORM api_sales_submission('sales.refund',jsonb_build_object('id',oid),d,usr,req);
  SELECT * INTO STRICT receipt FROM sales_refunds WHERE request_key=key_v;
  RETURN jsonb_build_object('id',receipt.order_id,'refundId',receipt.id,'kind',receipt.kind,'amount',receipt.amount);
END $$;
REVOKE ALL ON FUNCTION public.sales_refund_review(uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sales_refund_review(uuid,jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.api_sales_refund_work(uuid,text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_sales_refund_work(uuid,text,jsonb,jsonb,text) TO service_role;
