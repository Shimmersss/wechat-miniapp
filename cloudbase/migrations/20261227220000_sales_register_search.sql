-- 与原成交快照相同，只去掉 /、_、- 及六个 ASCII 空白符。逐个替换避免长规格逐字查分隔表。
-- 查询词仍按空白分词。品牌与规格分别规范化，拼接后仍能命中横跨字段的连续文本。
CREATE FUNCTION public.sales_search_title(value text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT SECURITY INVOKER AS $$
  SELECT replace(replace(replace(
           replace(replace(replace(
             replace(replace(replace(lower(value),'/',''),'_',''),'-',''),
             ' ',''),E'\t',''),E'\013',''),
           E'\n',''),E'\r',''),E'\f','')
$$;

-- 按收退款查询时，即使成交早于起始日，也须按退款发生日找到原单的全部明细。
-- 不限日期时跳过时间范围。按日期查询时用 UNION 防止同一订单的多笔退款重复匹配。
CREATE FUNCTION public.sales_search_scoped(
  p_keyword text,p_full boolean,from_v timestamptz,to_v timestamptz,events_v boolean)
RETURNS TABLE(item_id uuid, sale_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  WITH terms AS (
    SELECT array_remove(regexp_split_to_array(translate(lower(btrim(p_keyword)),'/_-',''),'[[:space:]]+'),'') AS words
  ), candidates AS (
    SELECT i.id,i.order_id,i.unit_id,i.model_id,i.name,i.spec
      FROM public.sales_items i LEFT JOIN (
        SELECT o.id FROM public.sales_orders o WHERE (from_v IS NOT NULL OR to_v IS NOT NULL)
          AND (from_v IS NULL OR o.created_at>=from_v) AND (to_v IS NULL OR o.created_at<to_v)
        UNION
        SELECT r.order_id FROM public.sales_refunds r WHERE events_v AND (from_v IS NOT NULL OR to_v IS NOT NULL)
          AND (from_v IS NULL OR r.created_at>=from_v) AND (to_v IS NULL OR r.created_at<to_v)
      ) periods ON periods.id=i.order_id
     WHERE (from_v IS NULL AND to_v IS NULL) OR periods.id IS NOT NULL
     OFFSET 0
  ), names AS (
    SELECT i.id,i.order_id,i.unit_id,u.imei1,u.imei2,u.serial_no,b.brand||n.value AS value
      FROM candidates i JOIN public.units u ON u.id=i.unit_id
      JOIN public.models m ON m.id=i.model_id
      -- 保留相关子查询的边界，PG 可在本次查询内分别复用品牌与成交规格的结果。
      CROSS JOIN LATERAL (
        SELECT public.sales_search_title(concat_ws(' ',m.brand,m.brand_label)) AS brand OFFSET 0
      ) b
      CROSS JOIN LATERAL (
        SELECT public.sales_search_title(concat_ws(' ',i.name,i.spec,i.model_id)) AS value OFFSET 0
      ) n
     WHERE nullif(p_keyword,'') IS NOT NULL
     OFFSET 0
  )
  -- 整码可准确定位原单，片段和后缀仍遵循原有字段权限。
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

REVOKE ALL ON FUNCTION public.sales_search_title(text),
  public.sales_search_scoped(text,boolean,timestamptz,timestamptz,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sales_search_title(text),
  public.sales_search_scoped(text,boolean,timestamptz,timestamptz,boolean) TO service_role;

-- 已售、归档和按成交日查看的入口仍使用原签名。
CREATE OR REPLACE FUNCTION public.sales_search_items(p_keyword text, p_full boolean)
RETURNS TABLE(item_id uuid, sale_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT * FROM public.sales_search_scoped(p_keyword,p_full,NULL,NULL,false)
$$;

-- orders 按成交日归集后续退款。events 将每次收款、差价退款和退货放在实际发生日。
CREATE OR REPLACE FUNCTION public.api_sales_register(p jsonb,p_user jsonb)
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
  -- 状态始终在计算整批的页签数量后筛选，不影响订单范围。
  entire_set boolean:=seller IS NULL AND from_v IS NULL AND to_v IS NULL
                     AND term IS NULL AND method_v IS NULL AND receipt_v IS NULL;
  result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ?| ARRAY['sales:create','sales:refund','stats:view'],false) THEN
    PERFORM stock_error('P0403','无权查看销售总表');
  END IF;
  IF coalesce(p->>'mode','') NOT IN ('orders','events') OR coalesce(lim,0) NOT BETWEEN 1 AND 100 OR coalesce(off_v,-1)<0
    OR from_v>=to_v THEN PERFORM stock_error('P0400','销售筛选参数无效'); END IF;

  WITH hits AS MATERIALIZED (
    SELECT * FROM public.sales_search_scoped(term,full_v,from_v,to_v,events_v) WHERE term IS NOT NULL
  ), sources AS NOT MATERIALIZED (
    SELECT o.id,o.created_at,o.amount
    FROM public.sales_orders o
    WHERE (seller IS NULL OR o.seller_id=seller) AND (method_v IS NULL OR o.pay_method=method_v)
      AND (receipt_v IS NULL OR (o.id IN (SELECT order_id FROM public.sales_files))=(receipt_v='has'))
      AND (term IS NULL OR strpos(lower(o.no),lower(term))>0 OR strpos(lower(o.customer),lower(term))>0
        OR (term ~ '^[0-9]{11}$' AND o.phone=term) OR o.id IN (SELECT sale_id FROM hits))
  ), sales AS MATERIALIZED (
    SELECT * FROM sources WHERE (from_v IS NULL OR created_at>=from_v) AND (to_v IS NULL OR created_at<to_v)
  ), quantities AS (
    -- force_custom_plan 只执行命中的分支。浏览全部时直接按单汇总，有条件时先限定匹配单号。
    SELECT i.order_id,count(*) AS qty FROM public.sales_items i WHERE entire_set GROUP BY i.order_id
    UNION ALL
    SELECT i.order_id,count(*) AS qty FROM public.sales_items i JOIN sales o ON i.order_id=o.id WHERE NOT entire_set GROUP BY i.order_id
  ), adjustments AS (
    SELECT r.order_id,count(*) AS n,sum(ri.amount) AS refund,count(*) FILTER (WHERE r.kind='return') AS returns
    FROM public.sales_refunds r JOIN public.sales_refund_items ri ON ri.refund_id=r.id
    WHERE NOT events_v AND entire_set GROUP BY r.order_id
    UNION ALL
    SELECT r.order_id,count(*),sum(ri.amount),count(*) FILTER (WHERE r.kind='return')
    FROM public.sales_refunds r JOIN public.sales_refund_items ri ON ri.refund_id=r.id JOIN sales o ON o.id=r.order_id
    WHERE NOT events_v AND NOT entire_set GROUP BY r.order_id
  ), receipts AS MATERIALIZED (
    -- 仅对排序和合计所需字段做中间存储。原单编号、收款方式和员工姓名留到分页后读取。
    SELECT o.id,o.id AS order_id,o.created_at AS at,
      q.qty,o.amount AS gross,coalesce(a.refund,0) AS refund,coalesce(a.returns,0) AS returns,
      CASE WHEN events_v THEN 'collect' WHEN a.returns=q.qty THEN 'refunded'
           WHEN a.n>0 THEN 'partially_refunded' ELSE 'paid' END AS state
    FROM sales o JOIN quantities q ON q.order_id=o.id LEFT JOIN adjustments a ON a.order_id=o.id
    UNION ALL
    SELECT r.id,r.order_id,r.created_at,
      count(*),0::numeric,sum(ri.amount),count(*) FILTER (WHERE r.kind='return'),r.kind
    FROM public.sales_refunds r JOIN sources o ON o.id=r.order_id JOIN public.sales_refund_items ri ON ri.refund_id=r.id
    WHERE events_v AND (from_v IS NULL OR r.created_at>=from_v) AND (to_v IS NULL OR r.created_at<to_v)
    GROUP BY r.id
  ), by_state AS (
    -- 先按状态同时统计数量和金额。页签使用所有状态，净收等汇总仅累计本次选择的状态。
    SELECT state,count(*) AS n,sum(qty) FILTER(WHERE state NOT IN ('return','adjustment')) AS quantity,
      sum(returns) AS returned,sum(gross) AS gross,sum(refund) AS refund
    FROM receipts GROUP BY state
  ), page AS (
    SELECT * FROM receipts WHERE state_v IS NULL OR state=state_v ORDER BY at DESC,id LIMIT lim OFFSET off_v
  ), cards AS (
    SELECT x.id,x.at,jsonb_build_object(
      'id',x.id,'orderId',x.order_id,'no',o.no,'name',line.name,'spec',line.spec,'status',x.state,
      'quantity',x.qty,'payMethod',o.pay_method,'seller',stock_operator(o.seller_id),
      'soldAt',o.created_at,'createdAt',x.at,'gross',x.gross,'refund',x.refund,'net',x.gross-x.refund,
      'receiptCount',(SELECT count(*) FROM public.sales_files f WHERE f.order_id=x.order_id)
    ) AS card
    FROM page x JOIN public.sales_orders o ON o.id=x.order_id LEFT JOIN LATERAL (
      SELECT i.name,i.spec FROM public.sales_items i WHERE i.order_id=x.order_id
        AND (x.state NOT IN ('return','adjustment') OR EXISTS (
          SELECT FROM public.sales_refund_items ri WHERE ri.refund_id=x.id AND ri.sale_item_id=i.id))
      ORDER BY CASE WHEN term IS NOT NULL AND i.id IN(SELECT item_id FROM hits) THEN 0 ELSE 1 END,i.id LIMIT 1
    ) line ON true
  )
  SELECT jsonb_build_object(
    'total',coalesce(sum(n),0),
    'counts',(SELECT coalesce(jsonb_object_agg(state,n),'{}')||jsonb_build_object('all',coalesce(sum(n),0)) FROM by_state),
    'summary',jsonb_build_object('qty',coalesce(sum(quantity),0),
        'returned',coalesce(sum(returned),0),'gross',coalesce(sum(gross),0),
        'refund',coalesce(sum(refund),0),'net',coalesce(sum(gross-refund),0)),
    'rows',(SELECT coalesce(jsonb_agg(card ORDER BY at DESC,id),'[]') FROM cards)
  ) INTO result FROM by_state WHERE state_v IS NULL OR state=state_v;
  RETURN result;
END $$;
