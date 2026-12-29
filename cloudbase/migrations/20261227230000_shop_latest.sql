-- 只索引在售、无批次且本渠道公开的设备。索引不存价格或顾客数据。
CREATE INDEX units_retail_latest ON public.units(created_at DESC,id)
 WHERE lot_id IS NULL AND status='in_stock' AND share_flags->>'showInShop'='true';
CREATE INDEX units_peer_latest ON public.units(created_at DESC,id)
 WHERE lot_id IS NULL AND status='in_stock' AND share_flags->>'sharePeer'='true';

CREATE OR REPLACE FUNCTION public.shop_ranked_page(p jsonb,settings jsonb,pinned jsonb,review boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  flag_v text := p->>'flag';
  aud text := p->>'audience';
  peer_v boolean := aud='peer';
  sort_v text := coalesce(p->>'sort','');
  limit_v integer := (p->>'limit')::integer;
  offset_v integer := (p->>'offset')::integer;
  rules jsonb;
  ordering text;
  brand_ranks jsonb;
  selected jsonb:='[]';
  view_days integer := 0;
  keywords text[];
  candidates text;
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
  IF sort_v='' AND limit_v>0 THEN
    SELECT jsonb_agg(rule ORDER BY n) INTO rules FROM jsonb_array_elements(settings->'rules')
        WITH ORDINALITY AS r(rule,n) WHERE rule->>'enabled'='true';
    IF rules @> '[{"key":"views"}]' THEN view_days := (settings->>'viewDays')::int; END IF;
    IF rules @> '[{"key":"brand"}]' THEN
      SELECT jsonb_object_agg(brand,pos) INTO brand_ranks
      FROM jsonb_array_elements_text(settings->'brandOrder') WITH ORDINALITY AS ord(brand,pos);
    END IF;
    IF rules @> '[{"key":"pinned"}]' AND jsonb_array_length(pinned)>0 THEN
      -- 同批无串码商品只有一张卡。取此渠道可见成员的最优位置，不改变卡片代表、价格或数量。
      selected:=pinned;
    END IF;
  END IF;
  IF nullif(btrim(p->>'keyword'),'') IS NOT NULL THEN
    -- 关键词按字面匹配。品牌、型号和已公开的配置可以组合搜索，不把未公开字段当作筛选条件。
    keywords := regexp_split_to_array(lower(btrim(p->>'keyword')),'[[:space:]]+');
  END IF;

  -- 排序片段仅由下列固定 SQL 字面量组成。筛选条件、设备编号、品牌和搜索词均通过 USING 传参。
  IF sort_v='price_asc' THEN ordering:='price ASC,';
  ELSIF sort_v='price_desc' THEN ordering:='price DESC,';
  ELSE
    SELECT coalesce(string_agg(CASE r->>'key'
      WHEN 'pinned' THEN 'position ASC NULLS LAST,'
      WHEN 'brand' THEN 'brand_rank ASC NULLS LAST,'
      WHEN 'views' THEN 'coalesce(n,0) DESC,'
      WHEN 'newest' THEN CASE r->>'dir' WHEN 'asc' THEN 'created_at ASC,' ELSE 'created_at DESC,' END
      WHEN 'price' THEN CASE r->>'dir' WHEN 'desc' THEN 'price DESC,' ELSE 'price ASC,' END
    END,' ' ORDER BY seq),'') INTO ordering FROM jsonb_array_elements(rules) WITH ORDINALITY AS t(r,seq);
  END IF;

  -- 仅处理未筛选的默认浅页。任何附加参数或其他排序继续走完整筛选。
  -- model_id 为非空外键。型号表在当前角色受行级策略过滤时不能省略连接。
  IF limit_v>0 AND offset_v<1000
     AND p - ARRAY['flag','audience','limit','offset']='{}'::jsonb
     AND NOT row_security_active('public.models'::regclass)
     AND NOT row_security_active('public.units'::regclass)
     AND ordering IN ('position ASC NULLS LAST, created_at DESC,','created_at DESC,') THEN
    -- 最新的 K=offset+limit 个单件已足够填满前 K 位。先并入所有可见置顶单件并去重，
    -- 再补齐批次代表，最终仍统一计算置顶、排序和分页。总数始终基于完整可见范围。
    candidates:=$rows$
      available AS NOT MATERIALIZED (
        SELECT u.id,u.created_at,u.lot_id,NULL::text AS brand,CASE WHEN $2 THEN u.wholesale ELSE u.retail END AS price
          FROM units u WHERE u.status='in_stock' AND u.share_flags->>$4='true'
      ), singles AS NOT MATERIALIZED (
        SELECT a.*,NULL::bigint AS lot_count FROM available a WHERE a.lot_id IS NULL
      ), batches AS MATERIALIZED (
        SELECT DISTINCT ON (b.lot_id) b.*,count(*) OVER (PARTITION BY b.lot_id) AS lot_count
          FROM available b WHERE b.lot_id IS NOT NULL ORDER BY b.lot_id,b.created_at,b.id
      ), totals AS (
        SELECT (SELECT count(*) FROM singles)+(SELECT count(*) FROM batches) AS n
      ), filtered AS (
        ((SELECT * FROM singles ORDER BY created_at DESC,id LIMIT $9+$10)
         UNION
         SELECT s.* FROM priority p JOIN singles s ON s.id=p.target WHERE NOT p.grouped)
        UNION ALL
        SELECT * FROM batches
      )
    $rows$;
  ELSE
    candidates:=$rows$
      base AS NOT MATERIALIZED (
        SELECT * FROM public.shop_offer_rows($1,$5,false)
         WHERE ($1->>'condition' IS NULL OR condition_type=$1->>'condition')
      ), folded AS (
        SELECT b.*,NULL::bigint AS lot_count FROM base b WHERE b.lot_id IS NULL
        UNION ALL
        (SELECT DISTINCT ON (b.lot_id) b.*,count(*) OVER (PARTITION BY b.lot_id) AS lot_count
           FROM base b WHERE b.lot_id IS NOT NULL ORDER BY b.lot_id,b.created_at,b.id)
      ), filtered AS MATERIALIZED (
        SELECT id,created_at,lot_id,brand,price,lot_count FROM folded
        WHERE ($1->>'grade' IS NULL OR grade=$1->>'grade')
          AND ($1->>'batteryMin' IS NULL OR battery >= ($1->>'batteryMin')::numeric)
          AND ($1->>'storage' IS NULL OR storage=$1->>'storage')
          AND ($1->>'color' IS NULL OR color=$1->>'color')
          AND ($1->>'priceMin' IS NULL OR price >= ($1->>'priceMin')::numeric)
          AND ($1->>'priceMax' IS NULL OR price <= ($1->>'priceMax')::numeric)
      ), totals AS (SELECT count(*) AS n FROM filtered)
    $rows$;
  END IF;
  EXECUTE $page$
  WITH priority AS MATERIALIZED (
    SELECT coalesce(u.lot_id,u.id) AS target,u.lot_id IS NOT NULL AS grouped,min(n)::int AS position
      FROM jsonb_array_elements_text($6) WITH ORDINALITY AS chosen(id,n)
      JOIN units u ON u.id=chosen.id::uuid
     WHERE u.status='in_stock' AND u.share_flags->>$4='true'
     GROUP BY 1,2
  ),
  $page$ || candidates || $page$,
  ranked AS (
    SELECT f.*,sp.position,sv.n,($8->>f.brand)::integer AS brand_rank
      FROM filtered f
      LEFT JOIN priority sp ON sp.target=coalesce(f.lot_id,f.id) AND sp.grouped=(f.lot_id IS NOT NULL)
      LEFT JOIN (
        SELECT ve.unit_id,count(*) AS n FROM visit_events ve
         WHERE $7>0 AND ve.type='pv' AND ve.unit_id IS NOT NULL
           AND ve.created_at >= now() - make_interval(days=>$7)
         GROUP BY ve.unit_id
      ) sv ON sv.unit_id=f.id::text
  ), limited AS MATERIALIZED (
    SELECT id,price,lot_count,position FROM ranked
     ORDER BY
       $page$ || ordering || $page$ created_at DESC,id
     LIMIT $9 OFFSET $10
  ), page AS (
    SELECT l.*,row_number() OVER () AS ord FROM limited l
  )
  SELECT (SELECT n FROM totals),
         coalesce(jsonb_agg(jsonb_build_object(
           'id',u.id,'model_id',u.model_id,'name',m.name,'brand',m.brand,'category_id',m.category_id,
           'condition_type',u.condition_type,'attributes',u.attributes,'template_snapshot',u.template_snapshot,
           'price',x.price,'lot_count',x.lot_count,
           'attached',coalesce((SELECT jsonb_agg(to_jsonb(f)||jsonb_build_object('field_key',uf.field_key)
                          ORDER BY uf.field_key,uf.position)
                FROM unit_files uf JOIN files f ON f.id=uf.file_id WHERE uf.unit_id=u.id AND f.scope='public'
                 AND (uf.field_key='publicImages' OR shop_field_public(u.template_snapshot,uf.field_key,$3))),'[]'::jsonb),
           'desc',CASE WHEN $2 THEN u.peer_desc ELSE u.customer_desc END,
           'imei_masked',left(u.imei1,2)||'****'||right(u.imei1,4),
           'serial_masked',stock_mask_serial(u.serial_no)) ||
            CASE WHEN $11 THEN jsonb_build_object('pin_position',x.position) ELSE '{}'::jsonb END ORDER BY x.ord),'[]'::jsonb)
    FROM page x JOIN units u ON u.id=x.id JOIN models m ON m.id=u.model_id
  $page$ INTO total_v,rows_v
  USING p,peer_v,aud,flag_v,keywords,selected,view_days,brand_ranks,limit_v,offset_v,review;
  RETURN jsonb_build_object('total',total_v,'rows',rows_v);
END $$;
