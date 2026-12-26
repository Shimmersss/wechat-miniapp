-- 经营统计的图、表与上期对照共用同一次读快照。时间区间统一为左闭右开。
-- 当天只与上期同一时刻比较。本周与上周相同星期比较，本月对齐上月日期并截到月末。
-- 自选日期对照紧邻的等长区间。按周/月展示时直接在各区间内去重 UV，不累加日 UV。
CREATE FUNCTION api_report_insights(p_data jsonb, p_user jsonb)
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
  ), impressions AS (
    SELECT created_at::date AS day, CASE ticks WHEN 'month' THEN date_trunc('month',created_at)::timestamp
      ELSE date_bin(grain, created_at::timestamp,first_tick) END AS bucket,visitor_hash
    FROM visit_events WHERE type='pv' AND created_at>=started AND created_at<cutoff
  ), visits AS MATERIALIZED (
    SELECT day,bucket,count(*) AS pv,count(DISTINCT visitor_hash) AS uv
    FROM impressions GROUP BY GROUPING SETS ((day),(bucket))
  ), series AS (
    SELECT g AS at, greatest(started,g) AS since,least(ended,g+grain) AS until
    FROM generate_series(first_tick,ended::timestamp-interval '1 microsecond',grain) g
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

REVOKE ALL ON FUNCTION api_report_insights(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_report_insights(jsonb,jsonb) TO service_role;
