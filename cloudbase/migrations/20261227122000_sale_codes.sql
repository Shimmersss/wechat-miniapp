-- 库存多选只查一次可售状态，不读取图片、成本及内部资料。开单时仍由 stock_sale 加锁验价。
CREATE OR REPLACE FUNCTION public.api_sales_candidates(p_ids jsonb, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  ids uuid[];
  rows_v jsonb;
BEGIN
  IF p_user->>'id' IS NULL OR nullif(p_user->>'staffNo', '') IS NULL OR
     NOT coalesce(p_user->'permissions','[]'::jsonb) ? 'sales:create' THEN
    PERFORM stock_error('P0403', '无权限开单');
  END IF;
  IF jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(p_ids) NOT BETWEEN 1 AND 100 THEN
    PERFORM stock_error('P0400', '一次请选择 1 至 100 台设备');
  END IF;
  SELECT array_agg(value::uuid ORDER BY pos) INTO ids
    FROM jsonb_array_elements_text(p_ids) WITH ORDINALITY AS x(value, pos);
  IF cardinality(ids) <> (SELECT count(DISTINCT id) FROM unnest(ids) id) THEN
    PERFORM stock_error('P0400', '设备编号重复或缺失');
  END IF;
  PERFORM agent_release_expired_units(ids);
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', u.id, 'name', m.name, 'storage', u.attributes->'storage',
    'ram', u.attributes->'ram', 'color', u.attributes->'color',
    'imeiMasked', CASE WHEN length(u.imei1)>6 THEN left(u.imei1,2)||'****'||right(u.imei1,4) END,
    'serialMasked', stock_mask_serial(u.serial_no),
    'retail', u.retail, 'priceVersion', u.price_version
  ) || CASE WHEN stock_can(p_user,'wholesalePrice') THEN jsonb_build_object('wholesale',u.wholesale)
    ELSE '{}'::jsonb END ORDER BY x.pos), '[]'::jsonb) INTO rows_v
    FROM unnest(ids) WITH ORDINALITY x(id,pos)
    JOIN units u ON u.id=x.id AND u.ownership='own' AND u.status='in_stock'
    JOIN models m ON m.id=u.model_id;
  RETURN jsonb_build_object('list',rows_v,'total',jsonb_array_length(rows_v),'page',1,'pageSize',cardinality(ids));
EXCEPTION WHEN invalid_text_representation THEN PERFORM stock_error('P0400', '设备编号格式无效');
END $$;
REVOKE ALL ON FUNCTION public.api_sales_candidates(jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_sales_candidates(jsonb,jsonb) TO service_role;

-- 完整匹配设备编号、双 IMEI 及序列号。多台命中同一个输入时不按库龄或可售状态猜测。
-- 收银允许回传可售卡片，退款仅允许回传本销售单的明细编号。
CREATE FUNCTION public.api_sales_scan(oid uuid,codes jsonb,usr jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  actor_v uuid:=sales_work_user(usr,CASE WHEN oid IS NULL THEN ARRAY['sales:create'] ELSE ARRAY['sales:refund'] END);
  matched jsonb; ids jsonb; cards jsonb:='[]'; result_v jsonb;
BEGIN
  IF jsonb_typeof(codes) IS DISTINCT FROM 'array' OR jsonb_array_length(codes) NOT BETWEEN 1 AND 100
    OR EXISTS(SELECT FROM jsonb_array_elements_text(codes) c WHERE c IS NULL OR length(c) NOT BETWEEN 1 AND 40) THEN
    PERFORM stock_error('P0400','请提供 1 至 100 个完整的设备标识'); END IF;
  IF oid IS NOT NULL AND NOT EXISTS(SELECT FROM sales_orders WHERE id=oid) THEN
    PERFORM stock_error('P0404','销售单不存在'); END IF;

  WITH input AS MATERIALIZED (
    SELECT n,upper(code) AS sn,code,CASE WHEN code ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN code::uuid END AS uid
    FROM jsonb_array_elements_text(codes) WITH ORDINALITY x(code,n)
  ), hits AS (
    SELECT i.n,u.id FROM input i JOIN units u ON u.id=i.uid WHERE u.status<>'voided'
    UNION SELECT i.n,u.id FROM input i JOIN units u ON u.imei1=i.code WHERE u.status<>'voided'
    UNION SELECT i.n,u.id FROM input i JOIN units u ON u.imei2=i.code WHERE u.status<>'voided'
    UNION SELECT i.n,u.id FROM input i JOIN units u ON u.serial_no=i.sn WHERE u.status<>'voided'
  ), choices AS (
    SELECT h.n,h.id,s.id AS item FROM hits h LEFT JOIN sales_items s ON s.unit_id=h.id AND s.order_id=oid
    WHERE oid IS NULL OR s.id IS NOT NULL
  ), rows AS (
    SELECT i.n,count(c.id) AS qty,CASE WHEN count(c.id)=1 THEN min(c.id::text) END AS uid,
      CASE WHEN count(c.id)=1 THEN min(c.item::text) END AS item
    FROM input i LEFT JOIN choices c ON c.n=i.n GROUP BY i.n
  )
  SELECT jsonb_agg(to_jsonb(r) ORDER BY n),jsonb_agg(DISTINCT uid) FILTER(WHERE uid IS NOT NULL)
    INTO matched,ids FROM rows r;
  IF oid IS NULL AND ids IS NOT NULL THEN cards:=api_sales_candidates(ids,usr)->'list'; END IF;

  SELECT jsonb_agg(jsonb_build_object('position',r.n,'state',CASE WHEN qty=0 THEN 'missing'
      WHEN qty>1 THEN 'ambiguous' WHEN oid IS NULL AND card IS NULL THEN 'unavailable' ELSE 'matched' END)
      ||CASE WHEN card IS NOT NULL THEN jsonb_build_object('unit',card)
             WHEN r.item IS NOT NULL THEN jsonb_build_object('itemId',item) ELSE '{}'::jsonb END ORDER BY r.n)
    INTO result_v
    FROM jsonb_to_recordset(matched) r(n int,qty int,uid text,item text)
    LEFT JOIN jsonb_array_elements(cards) card ON card->>'id'=r.uid;
  RETURN jsonb_build_object('list',result_v,'total',jsonb_array_length(result_v),'page',1,'pageSize',jsonb_array_length(result_v));
END $$;
REVOKE ALL ON FUNCTION public.api_sales_scan(uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_sales_scan(uuid,jsonb,jsonb) TO service_role;
