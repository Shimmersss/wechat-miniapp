-- 保存核对号与打印参数，不复制顾客资料、金额或销售明细。
CREATE TABLE public.sales_ticket_commands (
  actor uuid NOT NULL REFERENCES users(id),
  request_key varchar(80) NOT NULL,
  order_id uuid REFERENCES sales_orders(id),
  fingerprint text,
  width smallint CHECK(width IN (58,80)),
  dpi smallint CHECK(dpi IN (203,300)),
  review_version text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((order_id IS NULL AND fingerprint IS NULL AND width IS NULL AND dpi IS NULL AND review_version IS NULL)
      OR (order_id IS NOT NULL AND fingerprint IS NOT NULL AND width IS NOT NULL AND dpi IS NOT NULL AND review_version IS NOT NULL)),
  PRIMARY KEY(actor,request_key)
);
ALTER TABLE public.sales_ticket_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_ticket_commands FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.sales_ticket_commands TO service_role;

-- 只读销售快照及退款明细。已入库、再次售出和已改名的设备也沿用原单资料。
CREATE FUNCTION public.sales_ticket_snapshot(oid uuid,usr jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  actor_v uuid:=sales_work_user(usr,ARRAY['sales:create','sales:refund']);
  result_v jsonb;
BEGIN
  WITH refund AS (
    SELECT ri.sale_item_id,sum(ri.amount) AS total,
      sum(ri.amount) FILTER(WHERE rf.kind='adjustment') AS adjustment,
      sum(ri.amount) FILTER(WHERE rf.kind='return') AS returned
    FROM sales_refunds rf JOIN sales_refund_items ri ON rf.id=ri.refund_id
    WHERE rf.order_id=oid GROUP BY ri.sale_item_id
  ), lines AS (
    SELECT coalesce(sum(r.total),0) AS refunded,
      jsonb_agg(jsonb_build_object('name',i.name,'spec',i.spec,'price',i.price,'refunded',coalesce(r.total,0),
        'adjustment',coalesce(r.adjustment,0),'returnAmount',coalesce(r.returned,0),'returned',r.returned IS NOT NULL)
        ORDER BY l.position NULLS LAST,i.id) AS items
    FROM sales_items i
    LEFT JOIN sales_checkout_lines l ON l.sale_item_id=i.id AND l.order_id=i.order_id
    LEFT JOIN refund r ON r.sale_item_id=i.id
    WHERE i.order_id=oid
  )
  SELECT jsonb_build_object('no',o.no,'payMethod',o.pay_method,'barcode',o.no='SO'||replace(o.id::text,'-',''),
    'soldAt',to_char(o.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI'),
    'amount',o.amount,'refundAmount',l.refunded,'netAmount',o.amount-l.refunded,'items',l.items,
    'refundCount',(SELECT count(*) FROM sales_refunds WHERE order_id=oid)) INTO result_v
    FROM sales_orders o CROSS JOIN lines l WHERE o.id=oid;
  IF result_v IS NULL THEN PERFORM stock_error('P0404','销售单不存在'); END IF;
  RETURN result_v||jsonb_build_object('reviewVersion',md5(jsonb_build_array(actor_v,oid,result_v)::text));
END $$;

CREATE FUNCTION public.api_sales_ticket_work(oid uuid,mode_v text,d jsonb,usr jsonb,req text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  actor_v uuid:=sales_work_user(usr,ARRAY['sales:create','sales:refund']);
  key_v text;
  cmd sales_ticket_commands;
  ticket jsonb;
  result_v jsonb;
  order_v uuid:=oid;
  why text;
  digest_v text;
BEGIN
  IF mode_v='preview' THEN RETURN sales_ticket_snapshot(oid,usr); END IF;
  IF mode_v IS NULL OR mode_v NOT IN ('legacy','submit','reconcile') THEN
    PERFORM stock_error('P0400','小票操作无效'); END IF;
  IF mode_v<>'legacy' THEN
    key_v:=stock_text(d->'requestKey','小票核对编号',80);
    PERFORM pg_advisory_xact_lock(hashtextextended('ticket:'||actor_v||':'||key_v,0));
    SELECT * INTO cmd FROM sales_ticket_commands WHERE actor=actor_v AND request_key=key_v;
    IF mode_v='reconcile' THEN
      IF NOT FOUND THEN INSERT INTO sales_ticket_commands(actor,request_key) VALUES(actor_v,key_v); END IF;
      IF cmd.order_id IS NULL THEN RETURN jsonb_build_object('state','closed'); END IF;
      order_v:=cmd.order_id;
    ELSE
      digest_v:=md5(jsonb_build_array(oid,d)::text);
      IF cmd.actor IS NOT NULL AND (cmd.order_id IS DISTINCT FROM oid OR cmd.fingerprint IS DISTINCT FROM digest_v) THEN
        PERFORM stock_error('P0409','原编号已结束或小票内容不同'); END IF;
    END IF;
  END IF;

  IF order_v IS NULL OR NOT EXISTS(SELECT FROM sales_orders WHERE id=order_v) THEN
    PERFORM stock_error('P0404','销售单不存在'); END IF;
  -- 导出登记和查回都与退款按销售单互斥，等待其他事务提交后重新读同一份白名单。
  INSERT INTO sales_order_locks(order_id) VALUES(order_v) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM sales_order_locks WHERE order_id=order_v FOR UPDATE;
  ticket:=sales_ticket_snapshot(order_v,usr);
  IF cmd.actor IS NULL THEN
    why:=stock_text(d->'reason','导出原因',100);
    IF NOT coalesce(d->'width' IN ('58'::jsonb,'80'::jsonb),false) THEN
      PERFORM stock_error('P0400','纸宽应为 58 或 80 毫米'); END IF;
    IF mode_v='submit' AND (d->'confirmed' IS DISTINCT FROM 'true'::jsonb OR
      NOT coalesce(d->'dpi' IN ('203'::jsonb,'300'::jsonb),false)) THEN
      PERFORM stock_error('P0400','请核对分辨率并确认导出'); END IF;
    IF d->'refundCount' IS DISTINCT FROM ticket->'refundCount' OR
      (mode_v='submit' AND d->'reviewVersion' IS DISTINCT FROM ticket->'reviewVersion') THEN
      PERFORM stock_error('P0409','退款记录有变化，请刷新后再开具小票'); END IF;
    PERFORM stock_audit(usr,req,'导出销售小票',order_v::text,NULL,
      jsonb_strip_nulls(jsonb_build_object('width',d->'width','dpi',d->'dpi','refundCount',d->'refundCount')),why);
    IF mode_v='legacy' THEN RETURN ticket-'refundCount'; END IF;
    INSERT INTO sales_ticket_commands(actor,request_key,order_id,fingerprint,width,dpi,review_version)
      VALUES(actor_v,key_v,order_v,digest_v,(d->>'width')::int,(d->>'dpi')::int,ticket->>'reviewVersion') RETURNING * INTO cmd;
  END IF;
  result_v:=jsonb_build_object('operation','ticket','state','committed','orderId',cmd.order_id,
    'width',cmd.width,'dpi',cmd.dpi,'reviewVersion',cmd.review_version);
  IF cmd.created_at+interval '15 minutes'<=clock_timestamp() OR ticket->>'reviewVersion' IS DISTINCT FROM cmd.review_version THEN
    RETURN result_v||jsonb_build_object('outdated',true); END IF;
  RETURN result_v||jsonb_build_object('plan',ticket);
END $$;

-- 兼容旧端参数。预览和旧导出同样使用新的打印行次与退款拆分。
CREATE OR REPLACE FUNCTION public.api_sales_ticket(p_id uuid,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=public AS $$
  SELECT api_sales_ticket_work(p_id,'legacy',p_data,p_user,p_request_id)
$$;
REVOKE ALL ON FUNCTION public.sales_ticket_snapshot(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sales_ticket_snapshot(uuid,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.api_sales_ticket_work(uuid,text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_sales_ticket_work(uuid,text,jsonb,jsonb,text) TO service_role;
