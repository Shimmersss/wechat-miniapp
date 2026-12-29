\set ON_ERROR_STOP 1
-- 由 npm --prefix vps run test:performance 在专项前的临时库执行。
-- 在同一条 DO 语句的同一时刻核对两个报表，避免跨分钟导致趋势或前期区间变化。
BEGIN;
SET LOCAL ROLE erp_migration;
SET LOCAL TIME ZONE 'Asia/Shanghai';
SET LOCAL statement_timeout='120s';
DO $$
BEGIN
  IF right(current_database(),5)<>'_test' THEN RAISE EXCEPTION '仅限独立 _test 库'; END IF;
  IF EXISTS(SELECT FROM vps_meta.schema_migrations WHERE version >= '20261227161000')
    THEN RAISE EXCEPTION '请运行 test:performance 创建专项前的空白历史库'; END IF;
END $$;

INSERT INTO visit_events(visitor_hash,event_id,type,name,route,source,created_at)
SELECT lpad((i%757)::text,64,'0'),'bench-visit-'||i,
       CASE WHEN i%9=0 THEN 'event' ELSE 'pv' END,
       CASE WHEN i%9=0 THEN 'consult_click' ELSE '' END,
       CASE WHEN i%5=0 THEN 'pages/shop/index' ELSE 'packages/shop/product/index' END,
       (ARRAY['natural','customer','peer','agent','unverified','other'])[1+i%6],
       now()-i*interval '5 minutes'
  FROM generate_series(1,30000) i;
ANALYZE visit_events;
CREATE TEMP TABLE samples (
    scenario text, turn int, before_ms numeric, after_ms numeric
);
DO $$
BEGIN
  EXECUTE replace(pg_get_functiondef('public.report_visits(timestamptz,timestamptz)'::regprocedure),
                  'public.report_visits','pg_temp.old_visits');
  EXECUTE replace(replace(pg_get_functiondef('public.api_report_insights(jsonb,jsonb)'::regprocedure),
                  'public.api_report_insights','pg_temp.old_insights'),'report_visits(','pg_temp.old_visits(');
END $$;
\ir ../../cloudbase/migrations/20261227161000_report_visits.sql

DO $$
DECLARE
  actor jsonb:=jsonb_build_object('staffNo','test','id',gen_random_uuid(),'role','boss',
   'permissions','["dashboard:view","inventory:view","stats:view","profit:view"]'::jsonb,'visibleFields','["profit"]'::jsonb);
  r record; q jsonb; t timestamptz; a jsonb; b jsonb; x numeric; y numeric;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('今日',current_date,current_date+1,'day'),
    ('本周',date_trunc('week',current_date)::date,current_date+1,'week'),
    ('本月',date_trunc('month',current_date)::date,current_date+1,'month'),
    ('季度跨度',current_date-89,current_date+1,NULL),
    ('全年跨度',current_date-364,current_date+1,NULL),
    ('无事件',current_date-500,current_date-450,NULL),
    ('跨月',date_trunc('month',current_date)::date-2,date_trunc('month',current_date)::date+1,NULL)
  ) s(label,from_d,to_d,selector) LOOP
    q:=jsonb_build_object('start',r.from_d::timestamptz,'end',r.to_d::timestamptz,
                          'dimension','model','range',r.selector);
    FOR i IN 0..21 LOOP
      IF i%2=0 THEN
        t:=clock_timestamp(); a:=pg_temp.old_insights(q,actor); x:=extract(epoch FROM clock_timestamp()-t)*1000;
      END IF;
      t:=clock_timestamp(); b:=public.api_report_insights(q,actor); y:=extract(epoch FROM clock_timestamp()-t)*1000;
      IF i%2=1 THEN
        t:=clock_timestamp(); a:=pg_temp.old_insights(q,actor); x:=extract(epoch FROM clock_timestamp()-t)*1000;
      END IF;
      IF a IS DISTINCT FROM b THEN RAISE EXCEPTION '报表不一致 %',r.label; END IF;
      IF i>0 THEN INSERT INTO samples VALUES(r.label,i,x,y); END IF;
    END LOOP;
  END LOOP;
END $$;
SELECT scenario,count(*) AS pairs,
       round(percentile_disc(.5) WITHIN GROUP(ORDER BY before_ms),3) AS old_p50,
       round(percentile_disc(.5) WITHIN GROUP(ORDER BY after_ms),3) AS new_p50,
       round(percentile_disc(.95) WITHIN GROUP(ORDER BY before_ms),3) AS old_p95,
       round(percentile_disc(.95) WITHIN GROUP(ORDER BY after_ms),3) AS new_p95
FROM samples GROUP BY scenario ORDER BY scenario;
ROLLBACK;
