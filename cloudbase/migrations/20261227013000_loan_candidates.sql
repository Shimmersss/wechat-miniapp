-- 4～5 位序列号不能同时显示前两位与后三位，避免从脱敏值复原全部字符。
CREATE OR REPLACE FUNCTION stock_mask_serial(v text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER AS $$
  SELECT CASE WHEN v IS NULL OR v='' THEN NULL
              WHEN length(v) < 4 THEN '****'
              WHEN length(v) <= 5 THEN '****'||right(v,2)
              ELSE left(v,2)||'****'||right(v,3) END
$$;

-- 借还单选机仅核对库存和脱敏规格，交接时仍由借还单事务锁定设备。
CREATE FUNCTION api_loan_candidates(p_ids jsonb, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  ids uuid[];
  matched jsonb;
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL OR p_user->>'id' IS NULL
     OR NOT coalesce(p_user->'permissions' ?& ARRAY['inventory:view','loan:manage'],false) THEN
    PERFORM stock_error('P0403', '无权限选择出借库存');
  END IF;
  IF jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(p_ids) NOT BETWEEN 1 AND 50 THEN
    PERFORM stock_error('P0400', '一次请选择 1 至 50 台设备');
  END IF;
  SELECT array_agg(value::uuid ORDER BY pos) INTO ids
    FROM jsonb_array_elements_text(p_ids) WITH ORDINALITY AS x(value, pos);
  IF cardinality(ids) <> (SELECT count(DISTINCT id) FROM unnest(ids) id) THEN
    PERFORM stock_error('P0400', '设备编号重复或缺失');
  END IF;
  PERFORM agent_release_expired_units(ids);
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', u.id, 'name', m.name, 'status', u.status, 'ownership', u.ownership,
      'ram', u.attributes->'ram', 'color', u.attributes->'color', 'storage', u.attributes->'storage',
      'identifierMode', stock_unit_mode(u.model_id), 'serialMasked', stock_mask_serial(u.serial_no),
      'imeiMasked', CASE WHEN length(u.imei1)>6 THEN left(u.imei1,2)||'****'||right(u.imei1,4) END
    ) ORDER BY x.pos), '[]'::jsonb) INTO matched
    FROM unnest(ids) WITH ORDINALITY x(id,pos)
    JOIN units u ON u.id=x.id AND u.ownership='own' AND u.status='in_stock'
    JOIN models m ON m.id=u.model_id;
  RETURN jsonb_build_object('list',matched,'total',jsonb_array_length(matched),'page',1,'pageSize',cardinality(ids));
EXCEPTION WHEN invalid_text_representation THEN PERFORM stock_error('P0400', '设备编号格式无效');
END $$;
REVOKE ALL ON FUNCTION api_loan_candidates(jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_loan_candidates(jsonb,jsonb) TO service_role;
