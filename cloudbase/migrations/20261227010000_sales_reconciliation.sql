-- 网络中断时，终端只留提交编号。核对与提交共用同一事务锁。
-- 查不到已提交的记录就封存这个编号，因而迟到的请求不能再次扣库存或记账。
CREATE TABLE public.sales_closed_submissions (
  actor_id uuid NOT NULL REFERENCES public.users(id),
  kind text NOT NULL CHECK (kind IN ('sale', 'refund')),
  request_key varchar(80) NOT NULL,
  order_id uuid REFERENCES public.sales_orders(id),
  closed_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'refund') = (order_id IS NOT NULL)),
  PRIMARY KEY (actor_id, kind, request_key)
);
ALTER TABLE public.sales_closed_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_closed_submissions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.sales_closed_submissions TO service_role;

CREATE FUNCTION public.api_sales_submission(
  p_action text, p_params jsonb, p_data jsonb, p_user jsonb, p_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  actor uuid := (p_user->>'id')::uuid;
  kind_v text;
  key_v text;
  order_v uuid;
  found_order uuid;
  found_actor uuid;
  reason_v text;
  closed public.sales_closed_submissions;
BEGIN
  IF p_action = 'sales.create' THEN kind_v := 'sale';
  ELSIF p_action = 'sales.refund' THEN kind_v := 'refund';
  ELSIF p_action = 'sales.reconcile' THEN
    kind_v := stock_text(p_data->'kind', '核对类型', 10);
    reason_v := stock_text(p_data->'reason', '核对原因', 100);
  ELSE PERFORM stock_error('P0400', '不支持的销售操作');
  END IF;
  IF kind_v NOT IN ('sale', 'refund') THEN PERFORM stock_error('P0400', '核对类型无效'); END IF;
  IF actor IS NULL OR nullif(p_user->>'staffNo', '') IS NULL OR
     NOT coalesce(p_user->'permissions', '[]'::jsonb) ?
       (CASE kind_v WHEN 'sale' THEN 'sales:create' ELSE 'sales:refund' END) THEN
    PERFORM stock_error('P0403', '无权限执行该操作');
  END IF;
  key_v := stock_text(p_data->'requestKey', '提交标识', 80);
  IF kind_v = 'refund' THEN
    order_v := coalesce(p_params->>'id', p_data->>'orderId')::uuid;
    IF order_v IS NULL OR NOT EXISTS (SELECT 1 FROM sales_orders WHERE id = order_v) THEN
      PERFORM stock_error('P0404', '销售单不存在');
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('sales-submission:' || kind_v || ':' || key_v, 0));
  IF kind_v = 'sale' THEN
    SELECT id, seller_id INTO found_order, found_actor FROM sales_orders WHERE request_key = key_v;
  ELSE
    SELECT order_id, operator_id INTO found_order, found_actor FROM sales_refunds WHERE request_key = key_v;
  END IF;
  IF found_order IS NOT NULL AND (found_actor IS DISTINCT FROM actor OR
       (kind_v = 'refund' AND found_order <> order_v)) THEN
    PERFORM stock_error('P0409', '提交编号与当前操作不符');
  END IF;

  SELECT * INTO closed FROM sales_closed_submissions
    WHERE actor_id = actor AND kind = kind_v AND request_key = key_v;
  IF FOUND AND closed.order_id IS DISTINCT FROM order_v THEN
    PERFORM stock_error('P0409', '提交编号与当前操作不符');
  END IF;
  IF p_action <> 'sales.reconcile' THEN
    IF closed.actor_id IS NOT NULL THEN PERFORM stock_error('P0409', '该提交已结束，请重新核对后操作'); END IF;
    -- 保留既有的订单快照、成交价、代理归因、库存流水、退款与同内容重试校验。
    RETURN api_sales(p_action, p_params, p_data, p_user, p_request_id);
  END IF;

  IF found_order IS NOT NULL THEN
    RETURN (SELECT jsonb_build_object('state', 'committed', 'orderId', o.id, 'no', o.no,
      'amount', o.amount, 'payMethod', o.pay_method,
      'quantity', (SELECT count(*) FROM sales_items WHERE order_id = o.id))
      FROM sales_orders o WHERE o.id = found_order);
  END IF;
  IF closed.actor_id IS NULL THEN
    INSERT INTO sales_closed_submissions(actor_id, kind, request_key, order_id)
      VALUES (actor, kind_v, key_v, order_v);
    PERFORM stock_audit(p_user, p_request_id, '结束未入账的提交', coalesce(order_v::text, key_v),
      NULL, jsonb_build_object('kind', kind_v, 'requestKey', key_v), reason_v);
  END IF;
  RETURN jsonb_build_object('state', 'closed');
END $$;

-- 仅用销售快照生成面向顾客的单张小票，避免传出内部字段及实时库存资料。
CREATE FUNCTION public.api_sales_ticket(
  p_id uuid, p_data jsonb, p_user jsonb, p_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  raw jsonb;
  refunded numeric;
  items jsonb;
  reason_v text;
BEGIN
  IF p_user->>'id' IS NULL OR nullif(p_user->>'staffNo', '') IS NULL OR
     NOT coalesce(p_user->'permissions', '[]'::jsonb) ?| ARRAY['sales:create', 'sales:refund'] THEN
    PERFORM stock_error('P0403', '无权限开具销售小票');
  END IF;
  reason_v := stock_text(p_data->'reason', '导出原因', 100);
  IF (p_data->'width') IS NULL OR p_data->'width' NOT IN ('58'::jsonb, '80'::jsonb) THEN
    PERFORM stock_error('P0400', '小票纸宽无效');
  END IF;
  raw := stock_sale_raw(p_id);
  IF raw IS NULL THEN PERFORM stock_error('P0404', '销售单不存在'); END IF;
  IF p_data->'refundCount' IS DISTINCT FROM to_jsonb(jsonb_array_length(raw->'refunds')) THEN
    PERFORM stock_error('P0409', '退款记录有变化，请刷新后再开具小票');
  END IF;
  SELECT coalesce(sum((i->>'refunded')::numeric), 0),
    jsonb_agg(jsonb_build_object('name', i->'name', 'spec', i->'spec', 'price', i->'price',
      'refunded', i->'refunded', 'returned', i->'returned') ORDER BY pos)
    INTO refunded, items FROM jsonb_array_elements(raw->'items') WITH ORDINALITY AS line(i, pos);
  PERFORM stock_audit(p_user, p_request_id, '导出销售小票', p_id::text, NULL,
    jsonb_build_object('width', p_data->'width', 'refundCount', p_data->'refundCount'), reason_v);
  RETURN jsonb_build_object('no', raw->'no', 'payMethod', raw->'pay_method',
    'soldAt', to_char((raw->>'created_at')::timestamptz AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI'),
    'amount', raw->'amount', 'refundAmount', refunded, 'netAmount', (raw->>'amount')::numeric - refunded,
    'items', items);
END $$;

REVOKE ALL ON FUNCTION public.api_sales_submission(text,jsonb,jsonb,jsonb,text),
  public.api_sales_ticket(uuid,jsonb,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_sales_submission(text,jsonb,jsonb,jsonb,text),
  public.api_sales_ticket(uuid,jsonb,jsonb,text) TO service_role;
