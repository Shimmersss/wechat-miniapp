-- 今日已售是已售的子集，不新增设备状态。日期范围按北京时间计算。
DO $migration$
DECLARE
  src text := pg_get_functiondef('stock_inventory(text,jsonb,jsonb,jsonb,text)'::regprocedure);
  prefix text := 'WITH filtered AS(SELECT u.* FROM units u JOIN models m';
  predicate text := $sql$(NOT d ? 'status' OR u.status=d->>'status')$sql$;
  counts text := $sql$jsonb_build_object('all',(SELECT count(*) FROM units$sql$;
BEGIN
  IF strpos(src,prefix)=0 OR strpos(src,predicate)=0 OR strpos(src,counts)=0 THEN
    RAISE EXCEPTION 'stock_inventory list definition changed';
  END IF;
  src := replace(src,prefix,$sql$WITH today_sold AS (
    SELECT DISTINCT i.unit_id
    FROM sales_orders o JOIN sales_items i ON i.order_id=o.id
    JOIN units device ON device.id=i.unit_id
    WHERE device.status='sold' AND device.sold_archived_at IS NULL
      AND o.created_at >= ((now() AT TIME ZONE 'Asia/Shanghai')::date::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND o.created_at < (((now() AT TIME ZONE 'Asia/Shanghai')::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
  ), filtered AS(SELECT u.* FROM units u JOIN models m$sql$);
  src := replace(src,predicate,$sql$(NOT d ? 'status' OR u.status=d->>'status'
    OR (d->>'status'='today_sold' AND u.id IN (SELECT unit_id FROM today_sold)))$sql$);
  src := replace(src,counts,$sql$jsonb_build_object('today_sold',(SELECT count(*) FROM today_sold),'all',(SELECT count(*) FROM units$sql$);
  EXECUTE src;
END $migration$;

-- 同一个日期区间和权限上下文，沿用各报表的统计逻辑。
CREATE FUNCTION api_report_bundle(p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=public AS $$
  SELECT jsonb_object_agg(part,api_reports(part,NULL,p_data,p_user,p_request_id))
  FROM unnest(ARRAY['overview','visits','trend','visit-trend','breakdown']) AS parts(part)
$$;
REVOKE ALL ON FUNCTION api_report_bundle(jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_report_bundle(jsonb,jsonb,text) TO service_role;
