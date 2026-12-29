-- 一次读完本次筛选的选项和计数。分享范围由网关从核验过的分享中取出，
-- 不联查其他库存，不重新计算快照价，也不折叠链接中指定的单件。
CREATE FUNCTION public.api_shop_facets(p jsonb,p_shared jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE result jsonb;
BEGIN
  IF p_shared IS NULL THEN
    PERFORM agent_release_expired();
  ELSIF jsonb_typeof(p_shared) IS DISTINCT FROM 'array' OR jsonb_array_length(p_shared)>50 THEN
    PERFORM stock_error('P0400','分享范围无效');
  END IF;
  -- 与排序相同，动态规划能跳过未选择的筛选条件。SQL 本身固定，仅绑定网关传参。
  EXECUTE $query$
  WITH facts AS (
    SELECT condition_type,is_first,price,grade,battery,storage,color
      FROM shop_offer_variants($1,true) WHERE $2 IS NULL
    UNION ALL
    SELECT condition_type,true,price,grade,battery,storage,color FROM jsonb_to_recordset($2)
      AS s(condition_type text,price numeric,grade text,battery numeric,storage text,color text)
  ), checks AS MATERIALIZED (
    SELECT *,
      CASE WHEN $1->>'condition' IS NULL THEN is_first ELSE condition_type=$1->>'condition' END AS kind_ok,
      ($1->>'priceMin' IS NULL OR price>=($1->>'priceMin')::numeric)
        AND ($1->>'priceMax' IS NULL OR price<=($1->>'priceMax')::numeric) AS price_ok,
      $1->>'grade' IS NULL OR grade=$1->>'grade' AS grade_ok,
      $1->>'batteryMin' IS NULL OR battery>=($1->>'batteryMin')::numeric AS battery_ok,
      $1->>'storage' IS NULL OR storage=$1->>'storage' AS storage_ok,
      $1->>'color' IS NULL OR color=$1->>'color' AS color_ok
    FROM facts
  ), matched AS MATERIALIZED (
    -- 任一选项的数字表示保留其他条件，单独把这一项切换过去会看到的款数。
    SELECT *,
      price_ok AND grade_ok AND battery_ok AND storage_ok AND color_ok AS any_kind,
      kind_ok AND grade_ok AND battery_ok AND storage_ok AND color_ok AS any_price,
      kind_ok AND price_ok AND battery_ok AND storage_ok AND color_ok AS any_grade,
      kind_ok AND price_ok AND grade_ok AND storage_ok AND color_ok AS any_battery,
      kind_ok AND price_ok AND grade_ok AND battery_ok AND color_ok AS any_storage,
      kind_ok AND price_ok AND grade_ok AND battery_ok AND storage_ok AS any_color
    FROM checks
  ), buckets AS (
    SELECT 'grade' AS key,grade AS label,count(*) FILTER(WHERE any_grade) AS n
      FROM matched WHERE grade IS NOT NULL AND length(grade)<=40 GROUP BY grade
    UNION ALL
    SELECT 'color',color,count(*) FILTER(WHERE any_color) FROM matched WHERE color IS NOT NULL AND length(color)<=80 GROUP BY color
    UNION ALL
    SELECT 'storage',storage,count(*) FILTER(WHERE any_storage) FROM matched WHERE storage IS NOT NULL AND length(storage)<=80 GROUP BY storage
    UNION ALL
    SELECT 'condition',condition_type,count(*) FILTER(WHERE any_kind) FROM matched GROUP BY condition_type
  ), ordered AS (
    SELECT *,row_number() OVER (PARTITION BY key ORDER BY n DESC,label) AS pos FROM buckets
  ), options AS (
    SELECT key,jsonb_agg(jsonb_build_object('value',label,'count',n) ORDER BY pos) AS choices
    FROM ordered WHERE pos<=60 OR label=$1->>key GROUP BY key
  )
  SELECT jsonb_build_object(
    'total',count(*) FILTER(WHERE kind_ok AND any_kind),
    'minPrice',min(price) FILTER(WHERE kind_ok AND any_kind),'maxPrice',max(price) FILTER(WHERE kind_ok AND any_kind),
    'clear',jsonb_build_object(
      'condition',count(*) FILTER(WHERE is_first AND any_kind),'price',count(*) FILTER(WHERE any_price),
      'grade',count(*) FILTER(WHERE any_grade),'batteryMin',count(*) FILTER(WHERE any_battery),
      'storage',count(*) FILTER(WHERE any_storage),'color',count(*) FILTER(WHERE any_color)),
    'values',coalesce((SELECT jsonb_object_agg(key,choices) FROM options),'{}'),
    'priceCounts',(SELECT jsonb_agg((SELECT count(*) FROM matched WHERE any_price
      AND (limits.min IS NULL OR price>=limits.min) AND (limits.max IS NULL OR price<=limits.max)) ORDER BY limits.idx)
      FROM jsonb_to_recordset($1->'budgets') AS limits(idx int,min numeric,max numeric)),
    'batteryCounts',(SELECT jsonb_agg((SELECT count(*) FROM matched WHERE any_battery AND battery>=value::numeric) ORDER BY n)
      FROM jsonb_array_elements_text($1->'batteryOptions') WITH ORDINALITY AS levels(value,n)),
    'hasBattery',count(battery)>0
  ) FROM matched
  $query$ INTO result USING p,p_shared;
  RETURN result;
END $$;

-- 按当前渠道展示型号的起价。分开统计不限新旧、二手和全新，金额只取实际展示的卡片。
-- 旧网关在过渡期仍可调用 api_shop_visible_catalog。
CREATE FUNCTION public.api_shop_directory(p_user jsonb,p_shared jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  peer_v boolean:=coalesce(p_user->>'role'='peer',false);
  query_v jsonb:=CASE WHEN peer_v THEN '{"flag":"sharePeer","audience":"peer"}'::jsonb
                     ELSE '{"flag":"showInShop","audience":"customer"}'::jsonb END;
  stamp_v text;
  result jsonb;
BEGIN
  IF p_shared IS NULL THEN
    stamp_v:=api_shop_my_stamp(p_user);
  ELSIF jsonb_typeof(p_shared) IS DISTINCT FROM 'array' OR jsonb_array_length(p_shared)>50 THEN
    PERFORM stock_error('P0400','分享范围无效');
  END IF;
  WITH cards AS (
    SELECT model_id,price,condition_type,is_first FROM shop_offer_variants(query_v,false) WHERE p_shared IS NULL
    UNION ALL
    SELECT model_id,price,condition_type,true FROM jsonb_to_recordset(p_shared)
      AS s(model_id text,condition_type text,price numeric)
  ), counts AS (
    SELECT model_id,
      count(*) FILTER(WHERE is_first) AS total,min(price) FILTER(WHERE is_first) AS start_price,
      count(*) FILTER(WHERE condition_type='used') AS used,min(price) FILTER(WHERE condition_type='used') AS used_price,
      count(*) FILTER(WHERE condition_type='new') AS fresh,min(price) FILTER(WHERE condition_type='new') AS new_price
    FROM cards GROUP BY model_id
  )
  SELECT jsonb_build_object(
    'stamp',stamp_v,
    'categories',(SELECT coalesce(jsonb_agg(jsonb_build_object(
      'value',id,'label',label,'identifierMode',identifier_mode) ORDER BY sort_order,created_at,id),'[]') FROM categories),
    'models',coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'category_id',m.category_id,'brand',m.brand,'brand_label',m.brand_label,
      'series',m.series,'name',m.name,'total',c.total,'used',c.used,'fresh',c.fresh,
      'price',c.start_price,'usedPrice',c.used_price,'newPrice',c.new_price)
      ORDER BY m.brand_label,m.series,m.name,m.id),'[]')) INTO result
    FROM models m JOIN counts c ON c.model_id=m.id;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.api_shop_facets(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_shop_facets(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.api_shop_directory(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_shop_directory(jsonb,jsonb) TO service_role;
