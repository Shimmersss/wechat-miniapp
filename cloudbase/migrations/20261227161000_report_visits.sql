-- 按访客聚合，按人保留五个来源的访问标记。跨来源计一次总 UV，在每个已访问来源各计一次。
-- 点击咨询且没有浏览的访客仍计入咨询点击。只在遇到其他来源时，才补查这些来源的明细。
-- 自选日期跨度从一天到一年均有，按实际日期生成查询计划。无持久化统计或额外写入。
CREATE OR REPLACE FUNCTION public.report_visits(p_start timestamptz,p_end timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path=public SET plan_cache_mode=force_custom_plan AS $$
BEGIN
  RETURN (
    WITH per_user AS (
      SELECT count(*) FILTER(WHERE type='pv') AS pv,
        count(*) FILTER(WHERE type='pv' AND route='packages/shop/product/index') AS product,
        count(*) FILTER(WHERE type='pv' AND source<>'natural') AS shares,
        bool_or(name='consult_click') AS clicked,
        bit_or(CASE source WHEN 'natural' THEN 1 WHEN 'customer' THEN 2 WHEN 'peer' THEN 4
          WHEN 'agent' THEN 8 WHEN 'unverified' THEN 16 ELSE 32 END) FILTER(WHERE type='pv') AS flags
      FROM visit_events WHERE created_at>=p_start AND created_at<p_end
      GROUP BY visitor_hash
    ), totals AS (
      SELECT count(*) FILTER(WHERE pv>0) AS uv,sum(pv) AS pv,sum(product) AS product,
        sum(shares) AS shares,count(*) FILTER(WHERE clicked) AS clicked,
        jsonb_build_object(
          'natural',count(*) FILTER(WHERE (flags&1)>0),
          'customer',count(*) FILTER(WHERE (flags&2)>0),
          'peer',count(*) FILTER(WHERE (flags&4)>0),
          'agent',count(*) FILTER(WHERE (flags&8)>0),
          'unverified',count(*) FILTER(WHERE (flags&16)>0)
        ) AS by_source,
        (bit_or(flags)&32)>0 AS extra
      FROM per_user
    ), requests AS MATERIALIZED (
      -- source 非空，分组产生的空来源表示全店，零条咨询时也产生一行。
      SELECT source,count(DISTINCT owner_id) AS users,count(*) AS requests,
        count(*) FILTER(WHERE kind='appointment') AS appointments
      FROM customer_requests WHERE created_at>=p_start AND created_at<p_end
      GROUP BY GROUPING SETS ((),(source))
    )
    SELECT jsonb_build_object(
      'uv',t.uv,'pv',coalesce(t.pv,0),'productViews',coalesce(t.product,0),
      'shareVisits',coalesce(t.shares,0),'consultClicks',t.clicked,
      'bySource',t.by_source || CASE WHEN t.extra THEN (
        SELECT jsonb_object_agg(source,uv) FROM (
          SELECT source,count(DISTINCT visitor_hash) AS uv FROM visit_events
          WHERE type='pv' AND created_at>=p_start AND created_at<p_end
            AND source NOT IN ('natural','customer','peer','agent','unverified')
          GROUP BY source
        ) other_sources
      ) ELSE '{}'::jsonb END,
      'consults',r.users,'consultRequests',r.requests,'appointments',r.appointments,
      'consultBySource','{"natural":0,"customer":0,"peer":0,"agent":0}'::jsonb ||
        coalesce((SELECT jsonb_object_agg(source,users) FROM requests WHERE source IS NOT NULL),'{}')
    ) FROM requests r CROSS JOIN totals t WHERE r.source IS NULL
  );
END $$;

CREATE OR REPLACE FUNCTION public.api_report_insights(p_data jsonb, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path=public SET timezone='Asia/Shanghai' SET plan_cache_mode=force_custom_plan AS $$
DECLARE
  started timestamptz := (p_data->>'start')::timestamptz;
  ended timestamptz := (p_data->>'end')::timestamptz;
  moment timestamptz := statement_timestamp();
  cutoff timestamptz := least(moment,ended);
  span int := ended::date-started::date;
  selector text := p_data->>'range';
  dimension_v text := p_data->>'dimension';
  can_profit boolean := coalesce(stock_can(p_user,'profit') AND p_user->'permissions' ? 'profit:view',false);
  prev_start timestamptz;
  prev_end timestamptz;
  ticks text;
  grain interval;
  first_tick timestamp;
  result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR nullif(p_user->>'id','') IS NULL
      OR NOT coalesce(p_user->'permissions' ?| ARRAY['dashboard:view','stats:view'],false) THEN
    PERFORM stock_error('P0403','无经营统计权限');
  END IF;
  IF coalesce(span,0) NOT BETWEEN 1 AND 366 OR started>moment OR ended::date>moment::date+1
      OR started<>date_trunc('day',started) OR ended<>date_trunc('day',ended)
      OR coalesce(dimension_v,'') NOT IN ('staff','store','model') THEN
    PERFORM stock_error('P0400','请选择截至今天的 1 至 366 天');
  END IF;
  IF selector='month' THEN
    prev_start := started-interval '1 month';
    prev_end := CASE WHEN extract(day FROM cutoff)>extract(day FROM (started-interval '1 day'))
      THEN started ELSE least(started,cutoff-interval '1 month') END;
  ELSIF selector='week' THEN
    prev_start := started-interval '7 days';
    prev_end := cutoff-interval '7 days';
  ELSE
    prev_start := started-make_interval(days=>span);
    prev_end := cutoff-make_interval(days=>span);
  END IF;
  ticks := CASE WHEN span=1 THEN 'hour' WHEN span<=31 THEN 'day' WHEN span<=112 THEN 'week' ELSE 'month' END;
  grain := CASE ticks WHEN 'hour' THEN interval '1 hour' WHEN 'day' THEN interval '1 day'
             WHEN 'week' THEN interval '7 days' ELSE interval '1 month' END;
  first_tick := CASE WHEN ticks='month' THEN date_trunc('month',started) ELSE started END;

  WITH events AS MATERIALIZED (
    SELECT e.event_time::date AS day, CASE ticks WHEN 'month' THEN date_trunc('month',e.event_time)::timestamp
      ELSE date_bin(grain, e.event_time::timestamp,first_tick) END AS bucket,
      CASE dimension_v WHEN 'staff' THEN e.seller_id::text WHEN 'store' THEN e.store ELSE e.model_id END AS facet,
      e.model_name,e.amount,e.cost,e.refund,e.sold,e.returned
    FROM report_sales_events(started,cutoff) e
  ), grouped AS MATERIALIZED (
    SELECT day,bucket,facet,grouping(day,bucket,facet) AS part,max(model_name) AS model,
      coalesce(sum(amount),0) AS amount,CASE WHEN can_profit THEN coalesce(sum(cost),0) END AS cost,
      coalesce(sum(refund),0) AS refund,coalesce(sum(sold),0) AS sold,coalesce(sum(returned),0) AS returned
    FROM events GROUP BY GROUPING SETS ((),(facet),(bucket),(day))
  ), metrics AS MATERIALIZED (
    SELECT *,jsonb_strip_nulls(jsonb_build_object('amount',amount,'cost',cost,'sold',sold,'refund',refund,'returned',returned)) AS payload
    FROM grouped
  ), series AS (
    SELECT g AS at, greatest(started,g) AS since,least(ended,g+grain) AS until
    FROM generate_series(first_tick,ended::timestamp-interval '1 microsecond',grain) g
  ), spans AS (
    -- 短区间只画一条曲线。按周、月查看才另外展示日明细，两种粒度均按实际时间边界去重。
    SELECT NULL::date AS day,at AS bucket,since,least(until,cutoff) AS until FROM series WHERE since<cutoff
    UNION ALL
    SELECT d::date,NULL::timestamp,d,least(d+interval '1 day',cutoff)
    FROM generate_series(started,ended-interval '1 day',interval '1 day') d
    WHERE ticks IN ('week','month') AND d<cutoff
  ), visits AS MATERIALIZED (
    -- 用已有的时间索引分段读取，避免对整季、整年的访客标识做两次全区间排序。
    SELECT s.day,s.bucket,v.pv,v.uv FROM spans s CROSS JOIN LATERAL (
      SELECT count(*) AS uv,sum(n) AS pv FROM (
        SELECT count(*) AS n FROM visit_events
        WHERE type='pv' AND created_at>=s.since AND created_at<s.until GROUP BY visitor_hash
      ) by_visitor
    ) v
    WHERE EXISTS (SELECT FROM visit_events WHERE type='pv' AND created_at>=started AND created_at<cutoff)
  ), trend AS (
    SELECT jsonb_agg(coalesce(m.payload,'{}')||jsonb_build_object(
      'from',s.since::date,'to',(s.until-interval '1 microsecond')::date,
      'hour',CASE WHEN ticks='hour' THEN extract(hour FROM s.at) END,
      'upcoming',s.since>moment,'uv',coalesce(v.uv,0),'pv',coalesce(v.pv,0)) ORDER BY s.at) AS rows
    FROM series s LEFT JOIN metrics m ON m.part=5 AND m.bucket=s.at LEFT JOIN visits v ON v.bucket=s.at
  ), daily AS (
    SELECT jsonb_agg(coalesce(m.payload,'{}')||jsonb_build_object(
      'from',d::date,'to',d::date,'uv',coalesce(v.uv,0),'pv',coalesce(v.pv,0)) ORDER BY d) AS rows
    FROM generate_series(started,ended-interval '1 day',interval '1 day') d
      LEFT JOIN metrics m ON m.part=3 AND m.day=d::date LEFT JOIN visits v ON v.day=d::date
    WHERE ticks IN ('week','month')
  ), breakdown AS (
    SELECT jsonb_agg(m.payload||jsonb_build_object('key',facet,'label',CASE dimension_v
      WHEN 'staff' THEN coalesce((SELECT coalesce(st.name,usr.nickname)
        FROM users usr LEFT JOIN staff st ON st.user_id=usr.id WHERE usr.id=m.facet::uuid),'未知员工')
      WHEN 'store' THEN coalesce(nullif(m.facet,''),'未指定门店') ELSE m.model END)
      ORDER BY m.amount DESC,m.facet) AS rows
    FROM metrics m WHERE m.part=6
  ), previous AS (
    SELECT coalesce(sum(amount),0) AS amount,coalesce(sum(sold),0) AS qty
    FROM report_sales_events(prev_start,prev_end)
  ), summary AS (
    SELECT payload||jsonb_build_object(
      'orders',(SELECT count(*) FROM sales_orders WHERE created_at>=started AND created_at<cutoff),
      'opening',CASE WHEN can_profit THEN (SELECT count(*) FROM units u WHERE u.created_at<started
        AND (SELECT il.to_status FROM inventory_ledger il WHERE il.unit_id=u.id AND il.created_at<started
             ORDER BY il.created_at DESC,il.id DESC LIMIT 1)='in_stock') END,
      'gross',base.amount+base.refund,'change',base.amount-previous.amount
    ) AS payload_v
    FROM (SELECT payload,amount,refund FROM metrics WHERE part=7) base CROSS JOIN previous
  )
  SELECT jsonb_build_object(
    'from',started::date,'to',ended::date-1,'asOf',moment,'grain',ticks,
    'comparison',jsonb_build_object('from',prev_start::date,'to',(prev_end-interval '1 microsecond')::date,
      'through',CASE WHEN prev_end::time<>time '00:00' THEN to_char(prev_end,'HH24:MI') END,
      'amount',previous.amount,'qty',previous.qty),
    'overview',summary.payload_v,'breakdown',coalesce(breakdown.rows,'[]'),'visits',report_visits(started,cutoff),
    'trend',trend.rows,'daily',coalesce(daily.rows,'[]')
  ) INTO result FROM summary,trend,daily,breakdown,previous;
  RETURN result;
END $$;
