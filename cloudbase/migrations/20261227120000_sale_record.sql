-- 收银时把员工核对的行次、原报价与销售快照关联。历史单不反推原报价。
CREATE TABLE public.sales_checkout_lines (
  sale_item_id uuid PRIMARY KEY REFERENCES public.sales_items(id),
  order_id uuid NOT NULL REFERENCES public.sales_orders(id),
  position int NOT NULL CHECK (position BETWEEN 1 AND 100),
  base_price numeric(14,2) NOT NULL CHECK (base_price>=0),
  UNIQUE(order_id,position)
);
ALTER TABLE public.sales_checkout_lines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_checkout_lines FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.sales_checkout_lines TO service_role;
CREATE INDEX sales_refunds_order_time ON public.sales_refunds(order_id,created_at,id);

CREATE FUNCTION public.sales_work_user(usr jsonb,allowed text[]) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path=public AS $$
BEGIN
  IF nullif(usr->>'staffNo','') IS NULL OR NOT coalesce(usr->'permissions' ?| allowed,false)
    OR NOT EXISTS (SELECT FROM staff s WHERE s.user_id=(usr->>'id')::uuid AND s.id=(usr->>'staffNo')::uuid
      AND s.status='active' AND s.role_key=usr->>'role') THEN
    PERFORM stock_error('P0403','当前账号无权操作这张销售单');
  END IF;
  RETURN (usr->>'id')::uuid;
END $$;

-- 交接与退款共同判断销售周期。旧单重新入库再卖出后，不能在前一笔销售上退款。
CREATE FUNCTION public.sales_work_lines(oid uuid)
RETURNS TABLE(pos int,item_id uuid,unit_id uuid,name text,spec text,channel text,store text,
  price numeric,cost numeric,base_price numeric,refunded numeric,returned boolean,reversed numeric,
  remaining numeric,reason text,imei_masked text,serial_masked text)
LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT row_number() OVER(ORDER BY l.position NULLS LAST,i.id)::int,i.id,i.unit_id,i.name::text,
    i.spec::text,i.channel::text,i.store::text,i.price,i.cost,l.base_price,r.refund,r.returned,r.reversal,
    CASE WHEN r.returned THEN 0 ELSE i.price-r.refund END,
    CASE WHEN r.returned THEN 'returned'
         WHEN last_sale.doc_id IS NOT NULL AND last_sale.doc_id<>oid::text THEN 'resold'
         WHEN u.status IS DISTINCT FROM 'sold' THEN 'restocked' ELSE '' END,
    CASE WHEN length(u.imei1)>6 THEN left(u.imei1,2)||'****'||right(u.imei1,4) END,
    stock_mask_serial(u.serial_no)
  FROM sales_items i
  JOIN units u ON u.id=i.unit_id
  LEFT JOIN sales_checkout_lines l ON l.sale_item_id=i.id AND l.order_id=i.order_id
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(ri.amount),0) AS refund,coalesce(sum(ri.cost_reversal),0) AS reversal,
      coalesce(bool_or(rf.kind='return'),false) AS returned
    FROM sales_refund_items ri JOIN sales_refunds rf ON rf.id=ri.refund_id WHERE ri.sale_item_id=i.id
  ) r
  LEFT JOIN LATERAL (
    SELECT doc_id FROM inventory_ledger WHERE unit_id=i.unit_id AND doc_type='sales_order' AND to_status='sold'
    ORDER BY id DESC LIMIT 1
  ) last_sale ON true
  WHERE i.order_id=oid
$$;

-- 详情只给凭证索引、电话尾号和脱敏串码。凭证打开时再让文件服务核实本次访问。
CREATE FUNCTION public.api_sales_record(oid uuid,mode_v text,usr jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  actor_v uuid:=sales_work_user(usr,ARRAY['sales:create','sales:refund','stats:view']);
  o sales_orders;
  can_contact boolean:=usr->'permissions' ?| ARRAY['sales:create','sales:refund','consult:manage'];
  can_finance boolean:=usr->'permissions' ?| ARRAY['agent:review','agent:settle'];
  can_notes boolean:=stock_can(usr,'internalNote');
  can_cost boolean:=stock_can(usr,'cost');
  can_profit boolean:=stock_can(usr,'profit') AND usr->'permissions' ? 'profit:view';
  lines jsonb; refunds jsonb; proofs jsonb; agents_v jsonb; source_v jsonb;
  refund_v numeric; remaining_v numeric; reversal_v numeric; returned_v int; eligible_v int;
BEGIN
  SELECT * INTO o FROM sales_orders WHERE id=oid;
  IF NOT FOUND THEN PERFORM stock_error('P0404','销售单不存在'); END IF;
  IF mode_v='contact' THEN
    IF NOT can_contact THEN PERFORM stock_error('P0403','当前账号不能查看顾客电话'); END IF;
    RETURN jsonb_build_object('phone',coalesce(o.phone,''));
  END IF;
  IF mode_v<>'record' THEN PERFORM stock_error('P0400','不支持的销售单操作'); END IF;
  WITH line AS MATERIALIZED (SELECT * FROM sales_work_lines(oid))
  SELECT
    jsonb_agg(jsonb_build_object(
      'id',item_id,'position',pos,'unitId',unit_id,'name',name,'spec',spec,'channel',channel,'store',store,
      'imeiMasked',imei_masked,'serialMasked',serial_masked,'price',price,'refunded',refunded,
      'returned',returned,'net',price-refunded,'returnable',reason='','blocked',reason,
      'remaining',CASE WHEN reason='' THEN remaining ELSE 0 END
    )||CASE WHEN can_cost THEN jsonb_build_object('cost',cost) ELSE '{}'::jsonb END
     ||CASE WHEN base_price IS NOT NULL AND (channel<>'wholesale' OR stock_can(usr,'wholesalePrice')) THEN
       jsonb_build_object('basePrice',base_price,'change',price-base_price) ELSE '{}'::jsonb END
     ORDER BY pos),
    coalesce(sum(refunded),0),coalesce(sum(remaining) FILTER(WHERE reason=''),0),
    coalesce(sum(reversed),0),count(*) FILTER(WHERE returned),count(*) FILTER(WHERE reason=''),
    (SELECT coalesce(jsonb_agg(
      jsonb_build_object('id',rf.id,'kind',rf.kind,'operator',stock_operator(rf.operator_id),
        'time',rf.created_at,'amount',rf.amount,'lines',(
          SELECT jsonb_agg(jsonb_build_object('position',l.pos,'itemId',l.item_id,'amount',ri.amount) ORDER BY l.pos)
          FROM sales_refund_items ri JOIN line l ON l.item_id=ri.sale_item_id WHERE ri.refund_id=rf.id))
       ||CASE WHEN can_notes THEN jsonb_build_object('reason',rf.reason) ELSE '{}'::jsonb END
      ORDER BY rf.created_at DESC,rf.id),'[]') FROM sales_refunds rf WHERE rf.order_id=oid)
    INTO lines,refund_v,remaining_v,reversal_v,returned_v,eligible_v,refunds
  FROM line;

  SELECT coalesce(jsonb_agg(jsonb_build_object('fileId',file_id,'addedAt',sf.created_at,
    'addedBy',stock_operator(sf.added_by)) ORDER BY sf.created_at,sf.file_id),'[]')
    INTO proofs FROM sales_files sf WHERE order_id=oid;
  SELECT coalesce(jsonb_agg(jsonb_build_object('orderId',a.request_id,'unitId',a.unit_id,
      'agentName',g.name,'sharePrice',a.share_price)||
    CASE WHEN can_finance THEN jsonb_build_object('markup',a.markup,'earnings',(
      SELECT coalesce(jsonb_agg(jsonb_build_object('kind',e.kind,'status',es.status,'settledAt',es.settled_at,
        'amount',CASE WHEN e.kind='reversal' THEN -e.amount ELSE e.amount END) ORDER BY e.created_at,e.id),'[]')
      FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
      WHERE e.request_id=a.request_id AND e.sale_order_id=oid))
    ELSE '{}'::jsonb END ORDER BY a.created_at,a.request_id),'[]')
  INTO agents_v FROM agent_orders a JOIN agent_order_states s ON s.request_id=a.request_id
    JOIN agents g ON g.user_id=a.agent_id WHERE s.sale_order_id=oid;
  SELECT jsonb_build_object('source',source)||CASE WHEN usr->'permissions' ? 'consult:manage'
    THEN jsonb_build_object('customerRequestId',customer_request_id) ELSE '{}'::jsonb END
    INTO source_v FROM sales_attributions WHERE order_id=oid;

  RETURN jsonb_build_object('id',oid,'no',o.no,'createdAt',o.created_at,'seller',stock_operator(o.seller_id),
    'payMethod',o.pay_method,'amount',o.amount,'refundAmount',refund_v,'netAmount',o.amount-refund_v,
    'quantity',coalesce(jsonb_array_length(lines),0),'returned',returned_v,'eligible',eligible_v,
    'remaining',remaining_v,'items',coalesce(lines,'[]'),'refunds',refunds,'receipts',proofs,'agentSources',agents_v,
    'status',CASE WHEN returned_v>0 AND returned_v=jsonb_array_length(lines) THEN 'refunded'
      WHEN jsonb_array_length(refunds)>0 THEN 'partially_refunded' ELSE 'paid' END)
    ||coalesce(source_v,'{}')
    ||CASE WHEN can_contact THEN jsonb_build_object('customer',o.customer,'phoneTail',
      CASE WHEN length(o.phone)>4 THEN right(o.phone,4) WHEN length(o.phone)>0 THEN '****' ELSE '' END)
      ELSE '{}'::jsonb END
    ||CASE WHEN can_notes THEN jsonb_build_object('remark',o.remark) ELSE '{}'::jsonb END
    ||CASE WHEN can_profit THEN jsonb_build_object('profit',o.amount-refund_v-o.cost_total+reversal_v) ELSE '{}'::jsonb END;
END $$;
REVOKE ALL ON FUNCTION public.sales_work_user(jsonb,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sales_work_user(jsonb,text[]) TO service_role;
REVOKE ALL ON FUNCTION public.sales_work_lines(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sales_work_lines(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.api_sales_record(uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_sales_record(uuid,text,jsonb) TO service_role;
