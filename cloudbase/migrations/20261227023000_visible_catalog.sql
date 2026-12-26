-- extract(epoch FROM timestamptz) 在 PostgreSQL 中的标记是 STABLE。
-- 外层函数使用相同的稳定性才能让规划器把排序表达式内联到当前查询。
ALTER FUNCTION shop_order_value(jsonb,integer,integer,timestamptz,bigint,numeric) STABLE;

-- p_ids 仅由网关根据已核验的分享取得，不读取请求中的 id 或渠道声明。
CREATE FUNCTION api_shop_visible_catalog(p_user jsonb,p_ids jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  flag_v text := CASE WHEN p_user->>'role'='peer' THEN 'sharePeer' ELSE 'showInShop' END;
  ids uuid[];
  stamp_v text;
  result jsonb;
BEGIN
  IF p_ids IS NULL THEN
    stamp_v := api_shop_my_stamp(p_user);
  ELSE
    IF jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(p_ids)>50 THEN
      PERFORM stock_error('P0400','分享范围无效');
    END IF;
    ids := ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(p_ids));
  END IF;
  WITH counts AS (
    SELECT u.model_id,
      count(DISTINCT coalesce(u.lot_id,u.id)) AS total,
      count(DISTINCT coalesce(u.lot_id,u.id)) FILTER (WHERE u.condition_type='used') AS used,
      count(DISTINCT coalesce(u.lot_id,u.id)) FILTER (WHERE u.condition_type='new') AS fresh
    FROM units u
    WHERE u.status='in_stock' AND CASE WHEN ids IS NULL THEN u.share_flags->>flag_v='true' ELSE u.id=ANY(ids) END
    GROUP BY u.model_id
  )
  SELECT jsonb_build_object(
    'stamp',stamp_v,
    'categories',(SELECT coalesce(jsonb_agg(jsonb_build_object(
      'value',id,'label',label,'identifierMode',identifier_mode) ORDER BY sort_order,created_at,id),'[]') FROM categories),
    'models',coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'category_id',m.category_id,'brand',m.brand,'brand_label',m.brand_label,
      'series',m.series,'name',m.name,'total',c.total,'used',c.used,'fresh',c.fresh)
      ORDER BY m.brand_label,m.series,m.name,m.id),'[]')) INTO result
    FROM models m JOIN counts c ON c.model_id=m.id;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION api_shop_visible_catalog(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_shop_visible_catalog(jsonb,jsonb) TO service_role;
