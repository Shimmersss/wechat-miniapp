-- 分页前只使用设备编号、排序键及检索字段。整份模板、内部附件与完整串码均不进入卡片。
CREATE FUNCTION api_stock_cards(p_user jsonb,p_params jsonb,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public SET plan_cache_mode=force_custom_plan AS $$
DECLARE
  d jsonb:=p_data;
  keyword text:=nullif(btrim(d->>'keyword'),'');
  terms text[];
  state_v text:=nullif(d->>'status','');
  flag_v text:=coalesce(d->>'sharing','');
  sort_v text:=coalesce(d->>'sort','');
  can_read_code boolean:=stock_can(p_user,'fullImei');
  can_read_cost boolean:=stock_can(p_user,'cost');
  can_read_trade boolean:=stock_can(p_user,'wholesalePrice');
  min_amount numeric:=CASE WHEN d ? 'minPrice' THEN stock_money(d->'minPrice') END;
  max_amount numeric:=CASE WHEN d ? 'maxPrice' THEN stock_money(d->'maxPrice') END;
  before_time timestamptz:=now()-make_interval(days=>(d->>'ageingOver')::int);
  today timestamptz:=date_trunc('day',now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai';
  result jsonb;
BEGIN
  IF p_user->>'staffNo' IS NULL OR NOT coalesce(p_user->'permissions' ? 'inventory:view',false) THEN
    PERFORM stock_error('P0403','无库存权限');
  END IF;
  IF flag_v NOT IN ('','shop','peer','agent','agent_off','private') OR sort_v NOT IN ('','oldest','low','high') THEN
    PERFORM stock_error('P0400','库存筛选参数无效');
  END IF;
  IF keyword IS NOT NULL THEN
    terms:=array_remove(regexp_split_to_array(translate(lower(keyword),'/_-',''),'[[:space:]]+'),'');
  END IF;
  PERFORM agent_release_expired();
  WITH today_sold AS MATERIALIZED (
    SELECT DISTINCT i.unit_id FROM sales_orders o JOIN sales_items i ON i.order_id=o.id
      JOIN units device ON device.id=i.unit_id
     WHERE device.status='sold' AND device.sold_archived_at IS NULL AND o.created_at>=today AND o.created_at<today+interval '24 hours'
  ), summary AS (
    SELECT status,count(*) AS n,
       sum(retail) FILTER (WHERE status='in_stock') AS retail,
       sum(cost) FILTER (WHERE status='in_stock' AND can_read_cost) AS cost
      FROM units WHERE status<>'voided' AND sold_archived_at IS NULL GROUP BY status
  ), candidates AS (
    SELECT u.id,u.created_at,u.retail,u.imei1,u.imei2,u.serial_no,
      CASE WHEN keyword IS NOT NULL THEN translate(lower(concat_ws(' ',m.brand,m.name,u.model_id,
           u.attributes->>'storage',u.attributes->>'ram',u.attributes->>'color',
           u.attributes->>'version',u.attributes->>'grade')), E' /_-\t\n\r\f\013','') END AS search_text,
      CASE WHEN keyword IS NOT NULL THEN lower(m.brand_label) END AS brand_label
      FROM units u JOIN models m ON m.id=u.model_id
     WHERE u.status<>'voided' AND u.sold_archived_at IS NULL AND (u.status<>'withdrawn' OR state_v='withdrawn')
       AND (state_v IS NULL OR u.status=state_v OR (state_v='today_sold' AND u.id IN (SELECT unit_id FROM today_sold)))
       AND (NOT d ? 'modelId' OR u.model_id=d->>'modelId')
       AND (NOT d ? 'condition' OR u.condition_type=d->>'condition')
       AND (NOT d ? 'lotId' OR u.lot_id=(d->>'lotId')::uuid)
       AND (NOT d ? 'noSerial' OR (u.imei1 IS NULL AND u.serial_no IS NULL))
       AND (NOT d ? 'category' OR m.category_id=d->>'category')
       AND (NOT d ? 'imei' OR u.imei1=d->>'imei' OR u.imei2=d->>'imei')
       AND (before_time IS NULL OR u.created_at<=before_time)
       AND (min_amount IS NULL OR u.retail>=min_amount) AND (max_amount IS NULL OR u.retail<=max_amount)
       AND CASE flag_v
          WHEN 'shop' THEN u.share_flags->'showInShop'='true'::jsonb
          WHEN 'peer' THEN u.share_flags->'sharePeer'='true'::jsonb
          WHEN 'agent' THEN u.share_flags->'shareAgent'='true'::jsonb
          WHEN 'agent_off' THEN u.share_flags->'shareAgent' IS DISTINCT FROM 'true'::jsonb
          WHEN 'private' THEN u.share_flags->'showInShop' IS DISTINCT FROM 'true'::jsonb
             AND u.share_flags->'sharePeer' IS DISTINCT FROM 'true'::jsonb
             AND u.share_flags->'shareAgent' IS DISTINCT FROM 'true'::jsonb
          ELSE true END
    -- 保留子查询边界，多词匹配复用同一份规格文本。
    OFFSET 0
  ), matched AS MATERIALIZED (
    SELECT id,created_at,retail FROM candidates c
     WHERE keyword IS NULL OR imei1=keyword OR imei2=keyword OR upper(serial_no)=upper(keyword)
        OR (cardinality(terms)>0 AND NOT EXISTS (
          SELECT FROM unnest(terms) term WHERE NOT coalesce(
            strpos(c.search_text,term)>0 OR strpos(c.brand_label,term)>0
            OR (length(term)>=6 AND strpos(replace(c.id::text,'-',''),term)>0)
            OR (length(term)>=3 AND (
              (can_read_code AND (strpos(c.imei1,term)>0 OR strpos(c.imei2,term)>0 OR strpos(lower(c.serial_no),term)>0))
              OR right(c.imei1,4)=term OR (length(c.serial_no)>=6 AND right(lower(c.serial_no),3)=term)))
           ,false)))
  ), page AS MATERIALIZED (
    SELECT id,created_at,
      CASE WHEN sort_v='low' THEN retail WHEN sort_v='high' THEN -retail END AS price_order,
      CASE WHEN sort_v='oldest' THEN created_at END AS age_order
      FROM matched ORDER BY price_order,age_order,created_at DESC,id
      LIMIT (p_params->>'limit')::int OFFSET (p_params->>'offset')::int
  ), cards AS (
    SELECT p.*,jsonb_build_object(
      'id',u.id,'name',m.name,'status',u.status,'identifier_mode',c.identifier_mode,'created_at',u.created_at,
      'imei_masked',left(u.imei1,2)||'****'||right(u.imei1,4),'serial_masked',stock_mask_serial(u.serial_no),
      'lot_id',u.lot_id,'retail',u.retail,'share_flags',u.share_flags,'condition_type',u.condition_type,
      'attributes',jsonb_strip_nulls(jsonb_build_object('storage',u.attributes->'storage','ram',u.attributes->'ram',
         'color',u.attributes->'color','grade',u.attributes->'grade','battery',u.attributes->'battery')),
      'attached',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'mime',a.mime,'field_key','publicImages','scope','public'))
       FROM (SELECT DISTINCT ON (split_part(f.mime,'/',1)) f.id,f.mime FROM unit_files uf JOIN files f ON f.id=uf.file_id
        WHERE uf.unit_id=u.id AND uf.field_key='publicImages' AND f.scope='public'
          AND (f.mime LIKE 'image/%' OR f.mime='video/mp4')
        ORDER BY split_part(f.mime,'/',1),uf.position,f.id) a),'[]'))
      || CASE WHEN can_read_cost THEN jsonb_build_object('cost',u.cost) ELSE '{}' END
      || CASE WHEN can_read_trade THEN jsonb_build_object('wholesale',u.wholesale) ELSE '{}' END AS value
      FROM page p JOIN units u ON u.id=p.id JOIN models m ON m.id=u.model_id JOIN categories c ON c.id=m.category_id
  )
  SELECT jsonb_build_object(
    'rows',(SELECT coalesce(jsonb_agg(value ORDER BY price_order,age_order,created_at DESC,id),'[]') FROM cards),
    'total',(SELECT count(*) FROM matched),
    'counts',coalesce(jsonb_object_agg(status,n),'{}') || jsonb_build_object(
      'today_sold',(SELECT count(*) FROM today_sold),'all',coalesce(sum(n) FILTER (WHERE status<>'withdrawn'),0)),
    'summary',jsonb_build_object('inStock',coalesce(sum(n) FILTER (WHERE status='in_stock'),0),
       'retailTotal',coalesce(sum(retail),0)) ||
       CASE WHEN can_read_cost THEN jsonb_build_object('costTotal',coalesce(sum(cost),0)) ELSE '{}' END
  ) INTO result FROM summary;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION api_stock_cards(jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stock_cards(jsonb,jsonb,jsonb) TO service_role;
