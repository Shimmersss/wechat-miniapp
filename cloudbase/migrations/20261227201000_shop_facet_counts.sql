CREATE OR REPLACE FUNCTION public.api_shop_facets(p jsonb,p_shared jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  result jsonb;
  lower_prices numeric[];
  upper_prices numeric[];
  levels numeric[];
  by_price text;
  by_battery text;
BEGIN
  IF p_shared IS NULL THEN
    PERFORM agent_release_expired();
  ELSIF jsonb_typeof(p_shared) IS DISTINCT FROM 'array' OR jsonb_array_length(p_shared)>50 THEN
    PERFORM stock_error('P0400','分享范围无效');
  END IF;
  -- 一次聚合所有价段和电池选项，避免每个选项分别扫描全店。保留选项顺序、两端闭区间和重叠计数。
  -- 动态 SQL 只拼接由 generate_subscripts 产生的整数下标。各个边界和用户输入仍经 USING 绑定。
  SELECT array_agg(l.min ORDER BY l.idx),array_agg(l.max ORDER BY l.idx)
    INTO lower_prices,upper_prices FROM jsonb_to_recordset(p->'budgets') l(idx int,min numeric,max numeric);
  SELECT array_agg(value::numeric ORDER BY n)
    INTO levels FROM jsonb_array_elements_text(p->'batteryOptions') WITH ORDINALITY AS t(value,n);
  SELECT coalesce('to_jsonb(ARRAY[' || string_agg(format($range$
    count(*) FILTER (WHERE any_price AND (($3)[%1$s] IS NULL OR price>=($3)[%1$s])
                                     AND (($4)[%1$s] IS NULL OR price<=($4)[%1$s]))
    $range$,i),',' ORDER BY i) || '])','null')
    INTO by_price FROM generate_subscripts(lower_prices,1) i;
  SELECT coalesce('to_jsonb(ARRAY[' || string_agg(format(
    'count(*) FILTER (WHERE any_battery AND battery>=($5)[%s])',i),',' ORDER BY i) || '])','null')
    INTO by_battery FROM generate_subscripts(levels,1) i;

  EXECUTE $query$
  WITH facts AS (
    SELECT condition_type,is_first,price,grade,battery,storage,color
      FROM shop_offer_variants($1,true) WHERE $2 IS NULL
    UNION ALL
    SELECT condition_type,true,price,grade,battery,storage,color FROM jsonb_to_recordset($2)
      AS s(condition_type text,price numeric,grade text,battery numeric,storage text,color text)
  ), checks AS NOT MATERIALIZED (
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
    'priceCounts',$query$||by_price||$query$,
    'batteryCounts',$query$||by_battery||$query$,
    'hasBattery',count(battery)>0
  ) FROM matched
  $query$ INTO result USING p,p_shared,lower_prices,upper_prices,levels;
  RETURN result;
END $$;
