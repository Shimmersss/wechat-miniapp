-- 型号未覆盖的单个词。只用内置表达式，方便规划器内联；完整串码的部分匹配仍须字段权限。
CREATE OR REPLACE FUNCTION public.stock_card_term(
  term text, search_text text, unit_id uuid, id_terms text[],
  imei1 text, imei2 text, serial_no text, can_read_code boolean
) RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER AS $match$
  SELECT strpos(search_text,term)>0
    OR (term=ANY(id_terms) AND strpos(replace(unit_id::text,'-',''),term)>0)
    OR (length(term)>=3 AND (
      (can_read_code AND (strpos(imei1,term)>0 OR strpos(imei2,term)>0 OR strpos(lower(serial_no),term)>0))
      OR (length(term)<=4 AND right(imei1,4)=term)
      OR (length(term)=3 AND length(serial_no)>=6 AND right(lower(serial_no),3)=term)))
$match$;

REVOKE ALL ON FUNCTION public.stock_card_term(text,text,uuid,text[],text,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.stock_card_term(text,text,uuid,text[],text,text,text,boolean) TO service_role;

-- 共用一次查询快照返回状态计数、库存金额、匹配总数和当前页。小计与卡片的权限各自裁剪。
CREATE OR REPLACE FUNCTION public.api_stock_cards(p_user jsonb,p_params jsonb,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public SET plan_cache_mode=force_custom_plan AS $$
DECLARE
  d jsonb:=p_data;
  keyword text:=nullif(btrim(d->>'keyword'),'');
  terms text[];
  id_terms text[];
  plain boolean;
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
    -- UUID 去横线后只有 32 个十六进制字符，其他词无需逐台转换编号。
    id_terms:=ARRAY(SELECT word FROM unnest(terms) word WHERE word ~ '^[0-9a-f]{6,32}$');
  END IF;
  -- 只有状态和排序时，汇总已包含精确总数。新增筛选默认走完整匹配，今日已售有独立口径。
  plain:=keyword IS NULL AND flag_v='' AND state_v IS DISTINCT FROM 'today_sold'
      AND CASE WHEN jsonb_typeof(d)='object'
               THEN d - ARRAY['keyword','status','sharing','sort','page','pageSize']='{}'::jsonb ELSE false END;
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
  ), base AS NOT MATERIALIZED (
    SELECT u.id,u.created_at,u.retail,u.imei1,u.imei2,u.serial_no,u.model_id,u.attributes
      FROM units u
     WHERE u.status<>'voided' AND u.sold_archived_at IS NULL AND (u.status<>'withdrawn' OR state_v='withdrawn')
       AND (state_v IS NULL OR u.status=state_v OR (state_v='today_sold' AND u.id IN (SELECT unit_id FROM today_sold)))
       AND (NOT d ? 'modelId' OR u.model_id=d->>'modelId')
       AND (NOT d ? 'condition' OR u.condition_type=d->>'condition')
       AND (NOT d ? 'lotId' OR u.lot_id=(d->>'lotId')::uuid)
       AND (NOT d ? 'noSerial' OR (u.imei1 IS NULL AND u.serial_no IS NULL))
       AND (NOT d ? 'category' OR u.model_id IN (SELECT id FROM models WHERE category_id=d->>'category'))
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
  ), searchable AS (
    SELECT u.id,u.created_at,u.retail,u.imei1,u.imei2,u.serial_no,w.needed,
           w.head||spec.parts AS search_text
      FROM base u JOIN models m ON m.id=u.model_id
      -- OFFSET 0 保留子查询边界。先按型号处理中文品牌与型号拼写，再按设备检查剩余词。
      CROSS JOIN LATERAL (
        SELECT prefix.head,ARRAY(
          SELECT term FROM unnest(terms) term
           WHERE strpos(prefix.head,term)=0 AND strpos(prefix.label,term)=0
        ) AS needed
        FROM (
          SELECT translate(lower(concat_ws(' ',m.brand,m.name,m.id)), E' /_-\t\n\r\f\013','') AS head,
                 lower(m.brand_label) AS label
          OFFSET 0
        ) prefix
        OFFSET 0
      ) w
      -- 只在型号未能覆盖全部词时读取规格。拼回完整前缀，保留横跨型号与容量的连续搜索。
      CROSS JOIN LATERAL (
        SELECT CASE WHEN w.needed[1] IS NOT NULL THEN translate(lower(concat_ws(' ',
          u.attributes->>'storage',u.attributes->>'ram',u.attributes->>'color',
          u.attributes->>'version',u.attributes->>'grade')), E' /_-\t\n\r\f\013','') END AS parts
        OFFSET 0
      ) spec
     WHERE keyword IS NOT NULL
    OFFSET 0
  ), matched AS MATERIALIZED (
    SELECT id,created_at,retail FROM base WHERE NOT plain AND keyword IS NULL
    UNION ALL
    SELECT id,created_at,retail FROM searchable c
     -- 常见的一两个词直接短路，更多词仍逐项检查。空分词只接受完整串码命中。
     WHERE (cardinality(terms)>0 AND CASE
       WHEN c.needed[1] IS NULL THEN true
       WHEN stock_card_term(c.needed[1],c.search_text,c.id,id_terms,c.imei1,c.imei2,c.serial_no,can_read_code) IS NOT TRUE THEN false
       WHEN c.needed[2] IS NULL THEN true
       WHEN stock_card_term(c.needed[2],c.search_text,c.id,id_terms,c.imei1,c.imei2,c.serial_no,can_read_code) IS NOT TRUE THEN false
       WHEN c.needed[3] IS NULL THEN true
       ELSE NOT EXISTS (
         SELECT FROM unnest(c.needed[3:]) term
          WHERE stock_card_term(term,c.search_text,c.id,id_terms,c.imei1,c.imei2,c.serial_no,can_read_code) IS NOT TRUE)
       END)
       OR c.imei1=keyword OR c.imei2=keyword OR upper(c.serial_no)=upper(keyword)
  ), page AS MATERIALIZED (
    SELECT id,created_at,
      CASE WHEN sort_v='low' THEN retail WHEN sort_v='high' THEN -retail END AS price_order,
      CASE WHEN sort_v='oldest' THEN created_at END AS age_order
      FROM (
        -- 普通翻页不物化全表，按排序键直接取页。
        SELECT id,created_at,retail FROM base WHERE plain
        UNION ALL
        SELECT id,created_at,retail FROM matched WHERE NOT plain
      ) candidates ORDER BY price_order,age_order,created_at DESC,id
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
    'total',CASE WHEN plain THEN coalesce(sum(n) FILTER (
      WHERE (state_v IS NULL AND status<>'withdrawn') OR status=state_v),0)
      ELSE (SELECT count(*) FROM matched) END,
    'counts',coalesce(jsonb_object_agg(status,n),'{}') || jsonb_build_object(
      'today_sold',(SELECT count(*) FROM today_sold),'all',coalesce(sum(n) FILTER (WHERE status<>'withdrawn'),0)),
    'summary',jsonb_build_object('inStock',coalesce(sum(n) FILTER (WHERE status='in_stock'),0),
       'retailTotal',coalesce(sum(retail),0)) ||
       CASE WHEN can_read_cost THEN jsonb_build_object('costTotal',coalesce(sum(cost),0)) ELSE '{}' END
  ) INTO result FROM summary;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.api_stock_cards(jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_stock_cards(jsonb,jsonb,jsonb) TO service_role;
