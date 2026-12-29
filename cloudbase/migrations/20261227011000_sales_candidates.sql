-- 库存多选只查一次可售状态，不读取图片、成本及内部资料。开单时仍由 stock_sale 加锁验价。
CREATE FUNCTION public.api_sales_candidates(p_ids jsonb, p_user jsonb)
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
    'serialMasked', CASE WHEN u.serial_no IS NOT NULL THEN '****'||right(u.serial_no,3) END,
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
