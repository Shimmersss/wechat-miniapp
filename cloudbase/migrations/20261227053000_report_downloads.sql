-- 切换页面后可以再次取得本人仍有效的导出。列表不含 CSV、下载地址或操作原因。
CREATE INDEX report_exports_available ON report_exports(actor_id,expires_at DESC,id);
CREATE FUNCTION api_report_downloads(p_user jsonb,p_limit int,p_offset int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public SET timezone='Asia/Shanghai' AS $$
DECLARE
  actor uuid := (p_user->>'id')::uuid;
  perms jsonb := coalesce(p_user->'permissions','[]'::jsonb);
  result jsonb;
BEGIN
  IF actor IS NULL OR nullif(p_user->>'staffNo','') IS NULL OR NOT perms ? 'data:export'
      OR NOT perms ?| ARRAY['dashboard:view','stats:view'] THEN
    PERFORM stock_error('P0403','无报表导出权限');
  END IF;
  IF coalesce(p_limit,0) NOT BETWEEN 1 AND 20 OR coalesce(p_offset,-1)<0 THEN
    PERFORM stock_error('P0400','导出分页参数无效');
  END IF;
  WITH available AS MATERIALIZED (
    SELECT id,expires_at FROM report_exports WHERE actor_id=actor AND expires_at>now()
  ), page AS (
    SELECT id FROM available ORDER BY expires_at DESC,id LIMIT p_limit OFFSET p_offset
  )
  SELECT jsonb_build_object('total',(SELECT count(*) FROM available),'asOf',now(),
    'list',coalesce(jsonb_agg(jsonb_build_object(
      'id',r.id,'createdAt',r.created_at,'expiresAt',r.expires_at,
      'from',(r.payload->>'from')::timestamptz::date,'to',(r.payload->>'to')::timestamptz::date-1,
      'rows',jsonb_array_length(r.payload->'rows')
    ) ORDER BY r.expires_at DESC,r.id),'[]')) INTO result
    FROM page JOIN report_exports r USING(id);
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION api_report_downloads(jsonb,int,int) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_report_downloads(jsonb,int,int) TO service_role;
