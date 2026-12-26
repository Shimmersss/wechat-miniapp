-- 排序配置和品牌顺序在一次请求中只读一次。这个无子查询的表达式允许 PG 内联。
CREATE FUNCTION shop_order_value(rule jsonb,pin integer,brand_rank integer,created timestamptz,views bigint,price numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE SECURITY INVOKER AS $$
  SELECT CASE rule->>'key'
    WHEN 'pinned' THEN coalesce(pin,1000000000)::numeric
    WHEN 'brand' THEN coalesce(brand_rank,1000000)::numeric
    WHEN 'newest' THEN CASE WHEN rule->>'dir'='asc' THEN 1 ELSE -1 END * extract(epoch FROM created)::numeric
    WHEN 'views' THEN -coalesce(views,0)::numeric
    WHEN 'price' THEN CASE WHEN rule->>'dir'='desc' THEN -price ELSE price END
    ELSE 0 END
$$;
REVOKE ALL ON FUNCTION shop_order_value(jsonb,integer,integer,timestamptz,bigint,numeric) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION shop_order_value(jsonb,integer,integer,timestamptz,bigint,numeric) TO service_role;

-- 将批次折叠、计数和排序限制在小字段上。只有当前页的设备需要组装完整的公开机况和附件。
CREATE OR REPLACE FUNCTION public.api_shop_units(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  flag_v text := p->>'flag';
  aud text := p->>'audience';
  peer_v boolean := aud='peer';
  sort_v text := coalesce(p->>'sort','');
  limit_v integer := (p->>'limit')::integer;
  offset_v integer := (p->>'offset')::integer;
  rules jsonb;
  brand_ranks jsonb;
  view_days integer := 0;
  keywords text[];
  total_v bigint;
  rows_v jsonb;
BEGIN
  IF aud IS NULL OR aud NOT IN ('customer','peer') OR flag_v IS DISTINCT FROM
      (CASE WHEN peer_v THEN 'sharePeer' ELSE 'showInShop' END) THEN
    PERFORM stock_error('P0400','渠道参数无效');
  END IF;
  IF coalesce(limit_v,-1) NOT BETWEEN 0 AND 100 OR coalesce(offset_v,-1)<0 OR
     sort_v NOT IN ('','price_asc','price_desc') THEN
    PERFORM stock_error('P0400','分页或排序参数无效');
  END IF;
  PERFORM agent_release_expired();
  IF sort_v='' AND limit_v>0 THEN
    rules := shop_sort_rules();
    IF rules @> '[{"key":"views"}]' THEN view_days := shop_sort_view_days(); END IF;
    IF rules @> '[{"key":"brand"}]' THEN
      SELECT jsonb_object_agg(brand,pos) INTO brand_ranks
      FROM jsonb_array_elements_text(rules->0->'brandOrder') WITH ORDINALITY AS ord(brand,pos);
    END IF;
  END IF;
  IF nullif(btrim(p->>'keyword'),'') IS NOT NULL THEN
    -- 关键词按字面匹配。品牌、型号和已公开的配置可以组合搜索，不把未公开字段当作筛选条件。
    keywords := regexp_split_to_array(lower(btrim(p->>'keyword')),'[[:space:]]+');
  END IF;

  WITH base AS MATERIALIZED (
    SELECT u.id,u.created_at,u.lot_id,m.brand,CASE WHEN peer_v THEN u.wholesale ELSE u.retail END AS price,
           (p->>'grade' IS NULL OR (shop_field_public(u.template_snapshot,'grade',aud)
            AND u.attributes->>'grade'=p->>'grade')) AS grade_ok,
           (p->>'batteryMin' IS NULL OR (shop_field_public(u.template_snapshot,'battery',aud)
            AND CASE WHEN replace(u.attributes->>'battery','%','') ~ '^[0-9]+([.][0-9]+)?$'
                     THEN replace(u.attributes->>'battery','%','')::numeric >= (p->>'batteryMin')::numeric
                     ELSE false END)) AS battery_ok
      FROM units u JOIN models m ON m.id=u.model_id
     WHERE u.status='in_stock' AND u.share_flags->>flag_v='true'
       AND (p->>'brand' IS NULL OR p->>'brand'='all' OR m.brand=p->>'brand')
       AND (p->>'category' IS NULL OR m.category_id=p->>'category')
       AND (p->'brandNames' IS NULL OR lower(m.brand) IN (SELECT jsonb_array_elements_text(p->'brandNames'))
            OR lower(m.brand_label) IN (SELECT jsonb_array_elements_text(p->'brandNames')))
       AND (p->'excludeBrandNames' IS NULL OR NOT (lower(m.brand) IN (SELECT jsonb_array_elements_text(p->'excludeBrandNames'))
            OR lower(m.brand_label) IN (SELECT jsonb_array_elements_text(p->'excludeBrandNames'))))
       AND (p->>'modelId' IS NULL OR u.model_id=p->>'modelId')
       AND (p->>'condition' IS NULL OR u.condition_type=p->>'condition')
       AND (keywords IS NULL OR NOT EXISTS (
         SELECT FROM unnest(keywords) term
          WHERE strpos(lower(concat_ws(' ',m.name,m.brand,m.brand_label)),term)=0
            AND NOT EXISTS (
              SELECT FROM jsonb_array_elements(u.template_snapshot->'fields') f
               WHERE f->>'key' IN ('storage','ram','color') AND f->'visibility' ? aud
                 AND NOT (f->'visibility' ? 'internal')
                 AND strpos(lower(u.attributes->>(f->>'key')),term)>0)))
  ), folded AS (
    SELECT b.*,NULL::bigint AS lot_count FROM base b WHERE b.lot_id IS NULL
    UNION ALL
    (SELECT DISTINCT ON (b.lot_id) b.*,count(*) OVER (PARTITION BY b.lot_id) AS lot_count
       FROM base b WHERE b.lot_id IS NOT NULL ORDER BY b.lot_id,b.created_at,b.id)
  ), filtered AS MATERIALIZED (
    SELECT * FROM folded WHERE grade_ok AND battery_ok
      AND (p->>'priceMin' IS NULL OR price >= (p->>'priceMin')::numeric)
      AND (p->>'priceMax' IS NULL OR price <= (p->>'priceMax')::numeric)
  ), ranked AS (
    SELECT f.*,sp.position,sv.n,(brand_ranks->>f.brand)::integer AS brand_rank
      FROM filtered f
      LEFT JOIN shop_pins sp ON sp.unit_id=f.id AND rules IS NOT NULL
      LEFT JOIN (
        SELECT ve.unit_id,count(*) AS n FROM visit_events ve
         WHERE view_days>0 AND ve.type='pv' AND ve.unit_id IS NOT NULL
           AND ve.created_at >= now() - make_interval(days=>view_days)
         GROUP BY ve.unit_id
      ) sv ON sv.unit_id=f.id::text
  ), limited AS MATERIALIZED (
    SELECT id,price,lot_count FROM ranked
     ORDER BY
       CASE WHEN sort_v='price_asc' THEN price END,
       CASE WHEN sort_v='price_desc' THEN price END DESC,
       CASE WHEN rules->0 IS NOT NULL THEN shop_order_value(rules->0,position,brand_rank,created_at,n,price) END,
       CASE WHEN rules->1 IS NOT NULL THEN shop_order_value(rules->1,position,brand_rank,created_at,n,price) END,
       CASE WHEN rules->2 IS NOT NULL THEN shop_order_value(rules->2,position,brand_rank,created_at,n,price) END,
       CASE WHEN rules->3 IS NOT NULL THEN shop_order_value(rules->3,position,brand_rank,created_at,n,price) END,
       CASE WHEN rules->4 IS NOT NULL THEN shop_order_value(rules->4,position,brand_rank,created_at,n,price) END,
       created_at DESC,id
     LIMIT limit_v OFFSET offset_v
  ), page AS (
    SELECT l.*,row_number() OVER () AS ord FROM limited l
  )
  SELECT (SELECT count(*) FROM filtered),
         coalesce(jsonb_agg(jsonb_build_object(
           'id',u.id,'model_id',u.model_id,'name',m.name,'brand',m.brand,'category_id',m.category_id,
           'condition_type',u.condition_type,'attributes',u.attributes,'template_snapshot',u.template_snapshot,
           'price',x.price,'lot_count',x.lot_count,
           'attached',coalesce((SELECT jsonb_agg(to_jsonb(f)||jsonb_build_object('field_key',uf.field_key)
                          ORDER BY uf.field_key,uf.position)
                FROM unit_files uf JOIN files f ON f.id=uf.file_id WHERE uf.unit_id=u.id AND f.scope='public'
                 AND (uf.field_key='publicImages' OR shop_field_public(u.template_snapshot,uf.field_key,aud))),'[]'::jsonb),
           'desc',CASE WHEN peer_v THEN u.peer_desc ELSE u.customer_desc END,
           'imei_masked',left(u.imei1,2)||'****'||right(u.imei1,4),
           'serial_masked',stock_mask_serial(u.serial_no)) ORDER BY x.ord),'[]'::jsonb)
    INTO total_v,rows_v FROM page x JOIN units u ON u.id=x.id JOIN models m ON m.id=u.model_id;
  RETURN jsonb_build_object('total',total_v,'rows',rows_v);
END $$;
