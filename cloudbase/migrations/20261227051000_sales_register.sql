-- 先以成交快照匹配设备。允许扫描完整条码定位，但普通列表永远只返回脱敏值。
CREATE FUNCTION sales_search_items(p_keyword text, p_full boolean)
RETURNS TABLE(item_id uuid, sale_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  WITH terms AS (
    SELECT array_remove(regexp_split_to_array(translate(lower(btrim(p_keyword)),'/_-',''),'[[:space:]]+'),'') AS words
  ), names AS (
    SELECT i.id,i.order_id,i.unit_id,u.imei1,u.imei2,u.serial_no,
      translate(lower(concat_ws(' ',m.brand,m.brand_label,i.name,i.spec,i.model_id)),E' /_-\t\n\r\f\013','') AS value
      FROM sales_items i JOIN units u ON u.id=i.unit_id JOIN models m ON m.id=i.model_id
      WHERE nullif(p_keyword,'') IS NOT NULL OFFSET 0
  )
  SELECT n.id,n.order_id FROM names n,terms t
  WHERE p_keyword IN (n.imei1,n.imei2) OR lower(p_keyword)=lower(n.serial_no)
     OR (cardinality(t.words)>0 AND NOT EXISTS (
        SELECT FROM unnest(t.words) term WHERE NOT coalesce(
          strpos(n.value,term)>0 OR (length(term)>=6 AND strpos(replace(n.unit_id::text,'-',''),term)>0)
          OR (length(term)>=3 AND (
            (p_full AND (strpos(n.imei1,term)>0 OR strpos(n.imei2,term)>0 OR strpos(lower(n.serial_no),term)>0))
            OR right(n.imei1,4)=term OR (length(n.serial_no)>=6 AND right(lower(n.serial_no),3)=term)
          )),false)))
$$;

-- orders 按成交日归集后续退款。events 将每次收款、差价退款和退货放在实际发生日。
CREATE FUNCTION api_sales_register(p jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public SET plan_cache_mode=force_custom_plan AS $$
DECLARE
  events_v boolean:=p->>'mode'='events';
  seller uuid:=(p->>'sellerId')::uuid;
  from_v timestamptz:=(p->>'from')::date::timestamp AT TIME ZONE 'Asia/Shanghai';
  to_v timestamptz:=((p->>'to')::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai';
  term text:=nullif(btrim(p->>'keyword'),'');
  full_v boolean:=stock_can(p_user,'fullImei');
  method_v text:=p->>'method';
  state_v text:=p->>'status';
  receipt_v text:=p->>'receipt';
  lim int:=(p->>'limit')::int;
  off_v int:=(p->>'offset')::int;
  result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ?| ARRAY['sales:create','sales:refund','stats:view'],false) THEN
    PERFORM stock_error('P0403','无权查看销售总表');
  END IF;
  IF coalesce(p->>'mode','') NOT IN ('orders','events') OR coalesce(lim,0) NOT BETWEEN 1 AND 100 OR coalesce(off_v,-1)<0
    OR from_v>=to_v THEN PERFORM stock_error('P0400','销售筛选参数无效'); END IF;

  WITH hits AS MATERIALIZED (
    SELECT * FROM sales_search_items(term,full_v) WHERE term IS NOT NULL
  ), sources AS NOT MATERIALIZED (
    SELECT o.id,o.created_at,o.seller_id,o.amount,o.no,o.pay_method
    FROM sales_orders o
    WHERE (seller IS NULL OR o.seller_id=seller) AND (method_v IS NULL OR o.pay_method=method_v)
      AND (receipt_v IS NULL OR (o.id IN (SELECT order_id FROM sales_files))=(receipt_v='has'))
      AND (term IS NULL OR strpos(lower(o.no),lower(term))>0 OR strpos(lower(o.customer),lower(term))>0
        OR (term ~ '^[0-9]{11}$' AND o.phone=term) OR o.id IN (SELECT sale_id FROM hits))
  ), sales AS MATERIALIZED (
    SELECT * FROM sources WHERE (from_v IS NULL OR created_at>=from_v) AND (to_v IS NULL OR created_at<to_v)
  ), quantities AS (
    SELECT i.order_id,count(*) AS qty FROM sales_items i JOIN sales o ON i.order_id=o.id GROUP BY i.order_id
  ), adjustments AS (
    SELECT r.order_id,count(*) AS n,sum(ri.amount) AS refund,count(*) FILTER (WHERE r.kind='return') AS returns
    FROM sales_refunds r JOIN sales_refund_items ri ON ri.refund_id=r.id JOIN sales o ON o.id=r.order_id
    WHERE NOT events_v GROUP BY r.order_id
  ), receipts AS (
    SELECT o.id,o.id AS order_id,o.no,o.created_at AS sold_at,o.created_at AS at,o.seller_id,o.pay_method,
      q.qty,o.amount AS gross,coalesce(a.refund,0) AS refund,coalesce(a.returns,0) AS returns,
      CASE WHEN events_v THEN 'collect' WHEN a.returns=q.qty THEN 'refunded'
           WHEN a.n>0 THEN 'partially_refunded' ELSE 'paid' END AS state
    FROM sales o JOIN quantities q ON q.order_id=o.id LEFT JOIN adjustments a ON a.order_id=o.id
    UNION ALL
    SELECT r.id,o.id,o.no,o.created_at,r.created_at,o.seller_id,o.pay_method,
      count(*),0::numeric,sum(ri.amount),count(*) FILTER (WHERE r.kind='return'),r.kind
    FROM sales_refunds r JOIN sources o ON o.id=r.order_id JOIN sales_refund_items ri ON ri.refund_id=r.id
    WHERE events_v AND (from_v IS NULL OR r.created_at>=from_v) AND (to_v IS NULL OR r.created_at<to_v)
    GROUP BY r.id,o.id,o.no,o.created_at,o.seller_id,o.pay_method
  ), groups AS MATERIALIZED (
    SELECT * FROM receipts
  ), matched AS MATERIALIZED (
    SELECT * FROM groups WHERE state_v IS NULL OR state=state_v
  ), page AS (
    SELECT * FROM matched ORDER BY at DESC,id LIMIT lim OFFSET off_v
  ), cards AS (
    SELECT x.id,x.at,jsonb_build_object(
      'id',x.id,'orderId',x.order_id,'no',x.no,'name',line.name,'spec',line.spec,'status',x.state,
      'quantity',x.qty,'payMethod',x.pay_method,'seller',stock_operator(x.seller_id),
      'soldAt',x.sold_at,'createdAt',x.at,'gross',x.gross,'refund',x.refund,'net',x.gross-x.refund,
      'receiptCount',(SELECT count(*) FROM sales_files f WHERE f.order_id=x.order_id)
    ) AS card
    FROM page x LEFT JOIN LATERAL (
      SELECT i.name,i.spec FROM sales_items i WHERE i.order_id=x.order_id
        AND (x.state NOT IN ('return','adjustment') OR EXISTS (
          SELECT FROM sales_refund_items ri WHERE ri.refund_id=x.id AND ri.sale_item_id=i.id))
      ORDER BY CASE WHEN term IS NOT NULL AND i.id IN(SELECT item_id FROM hits) THEN 0 ELSE 1 END,i.id LIMIT 1
    ) line ON true
  )
  SELECT jsonb_build_object(
    'total',count(*),
    'counts',(SELECT coalesce(jsonb_object_agg(state,n),'{}')||jsonb_build_object('all',coalesce(sum(n),0))
              FROM (SELECT state,count(*) AS n FROM groups GROUP BY state) c),
    'summary',jsonb_build_object('qty',coalesce(sum(qty) FILTER(WHERE state NOT IN ('return','adjustment')),0),
        'returned',coalesce(sum(returns),0),'gross',coalesce(sum(gross),0),
        'refund',coalesce(sum(refund),0),'net',coalesce(sum(gross-refund),0)),
    'rows',(SELECT coalesce(jsonb_agg(card ORDER BY at DESC,id),'[]') FROM cards)
  ) INTO result FROM matched;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION sales_search_items(text,boolean),api_sales_register(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION sales_search_items(text,boolean),api_sales_register(jsonb,jsonb) TO service_role;

-- 已售/归档先确定单台最近一次成交再做筛选，避免重新入库后转售时捞回旧单。
-- day 保留指定成交日每个台次，包括后来已退货或再次入库的设备。
CREATE FUNCTION api_sold_cards(p jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public SET plan_cache_mode=force_custom_plan AS $$
DECLARE
  mode_v text:=p->>'mode';
  seller uuid:=(p->>'sellerId')::uuid;
  from_v timestamptz:=(p->>'from')::date::timestamp AT TIME ZONE 'Asia/Shanghai';
  to_v timestamptz:=((p->>'to')::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai';
  term text:=nullif(btrim(p->>'keyword'),'');
  full_v boolean:=stock_can(p_user,'fullImei');
  inventory boolean:=coalesce(p_user->'permissions' ? 'inventory:view',false);
  method_v text:=p->>'method';
  lim int:=(p->>'limit')::int;
  off_v int:=(p->>'offset')::int;
  result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ?| ARRAY['sales:create','sales:refund','stats:view'],false)
     OR (mode_v<>'day' AND NOT inventory) THEN
    PERFORM stock_error('P0403','无权查看设备成交明细');
  END IF;
  IF coalesce(mode_v,'') NOT IN ('day','sold','archived') OR coalesce(lim,0) NOT BETWEEN 1 AND 100 OR coalesce(off_v,-1)<0
     OR (mode_v='day' AND (from_v IS NULL OR to_v IS NULL OR to_v-from_v<>interval '24 hours'))
     OR from_v>=to_v THEN PERFORM stock_error('P0400','成交明细筛选参数无效'); END IF;
  WITH latest AS (
    SELECT DISTINCT ON(i.unit_id) i.unit_id,i.id,i.order_id,i.price,o.no,o.seller_id,o.created_at,o.pay_method,
      CASE WHEN u.sold_archived_at IS NULL THEN 'sold' ELSE 'archived' END AS bucket
    FROM units u JOIN sales_items i ON i.unit_id=u.id JOIN sales_orders o ON i.order_id=o.id
    WHERE mode_v<>'day' AND u.status='sold'
    ORDER BY i.unit_id,o.created_at DESC,i.id DESC
  ), candidates AS (
    SELECT * FROM latest
    UNION ALL
    SELECT i.unit_id,i.id,i.order_id,i.price,o.no,o.seller_id,o.created_at,o.pay_method,'day' AS bucket
    FROM sales_orders o JOIN sales_items i ON i.order_id=o.id
    WHERE mode_v='day' AND o.created_at>=from_v AND o.created_at<to_v
  ), matches AS MATERIALIZED (
    SELECT * FROM candidates
    WHERE (from_v IS NULL OR created_at>=from_v) AND (to_v IS NULL OR created_at<to_v)
      AND (seller IS NULL OR seller_id=seller) AND (method_v IS NULL OR pay_method=method_v)
      AND (term IS NULL OR strpos(lower(no),lower(term))>0 OR id IN(SELECT item_id FROM sales_search_items(term,full_v)))
  ), selected AS (
    SELECT * FROM matches WHERE bucket=mode_v
  ), refunds AS (
    SELECT ri.sale_item_id,sum(ri.amount) AS refund,bool_or(r.kind='return') AS returned
    FROM sales_refund_items ri JOIN sales_refunds r ON r.id=ri.refund_id
    JOIN selected s ON ri.sale_item_id=s.id GROUP BY ri.sale_item_id
  ), amounts AS MATERIALIZED (
    SELECT s.*,coalesce(r.refund,0) AS refund,coalesce(r.returned,false) AS returned
    FROM selected s LEFT JOIN refunds r ON r.sale_item_id=s.id
  ), page AS (
    SELECT * FROM amounts ORDER BY created_at DESC,id DESC LIMIT lim OFFSET off_v
  ), cards AS (
    SELECT x.id,x.created_at,jsonb_strip_nulls(jsonb_build_object(
      'id',x.id,'orderId',x.order_id,'no',x.no,'name',i.name,'spec',i.spec,
      'seller',stock_operator(x.seller_id),'payMethod',x.pay_method,'channel',i.channel,
      'soldAt',to_char(x.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI'),
      'price',x.price,'refunded',x.refund,'net',x.price-x.refund,'returned',x.returned,
      'archived',u.sold_archived_at IS NOT NULL,'canOpenUnit',inventory AND u.status<>'voided'
    ) || CASE WHEN inventory THEN jsonb_build_object(
      'unitId',x.unit_id,'imeiMasked',left(u.imei1,2)||'****'||right(u.imei1,4),'serialMasked',stock_mask_serial(u.serial_no)
    ) ELSE '{}'::jsonb END) AS card
    FROM page x JOIN sales_items i ON i.id=x.id JOIN units u ON u.id=x.unit_id
  )
  SELECT jsonb_build_object(
    'total',count(*),
    'counts',(SELECT coalesce(jsonb_object_agg(bucket,n),'{}') FROM (SELECT bucket,count(*) AS n FROM matches GROUP BY bucket) c),
    'summary',jsonb_build_object('qty',count(*),'returned',count(*) FILTER(WHERE returned),'gross',coalesce(sum(price),0),
      'refund',coalesce(sum(refund),0),'net',coalesce(sum(price-refund),0)),
    'rows',(SELECT coalesce(jsonb_agg(card ORDER BY created_at DESC,id DESC),'[]') FROM cards)
  ) INTO result FROM amounts;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION api_sold_cards(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_sold_cards(jsonb,jsonb) TO service_role;
