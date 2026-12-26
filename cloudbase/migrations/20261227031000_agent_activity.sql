-- 代理订单和收益共用订单号。先按当前代理和订单筛选，再统计状态和读取当页快照。
-- 门店关闭原因可能含备注，保留完整内部记录，代理端只返回归类后的原因。
ALTER TABLE agent_order_states ALTER COLUMN release_reason TYPE text;

CREATE FUNCTION api_agent_activity(p_user jsonb, p_action text, p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  g agents := agent_active(p_user);
  requested uuid := nullif(p_query->>'orderId','')::uuid;
  state text := nullif(p_query->>'status','');
  result jsonb;
BEGIN
  IF p_action NOT IN ('orders','commissions') THEN
    PERFORM stock_error('P0400','查询类型无效');
  END IF;
  IF p_action='orders' THEN PERFORM agent_release_expired(); END IF;
  WITH items AS MATERIALIZED (
    SELECT a.request_id id, a.created_at, s.status
      FROM agent_orders a
      JOIN agent_order_states s ON s.request_id=a.request_id
      JOIN customer_request_states cs ON cs.request_id=a.request_id
     WHERE p_action='orders' AND a.agent_id=g.user_id
       AND (requested IS NULL OR a.request_id=requested)
    UNION ALL
    SELECT e.id, e.created_at, es.status
      FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
     WHERE p_action='commissions' AND e.agent_id=g.user_id
       AND (requested IS NULL OR e.request_id=requested)
  ), grouped AS (
    SELECT status, count(*) n FROM items GROUP BY status
  ), page AS (
    SELECT id, created_at FROM items WHERE state IS NULL OR status=state
     ORDER BY created_at DESC, id
     LIMIT least(100,(p_query->>'pageSize')::int) OFFSET (p_query->>'offset')::int
  )
  SELECT jsonb_build_object(
    'serverTime',now(),
    'total',coalesce((SELECT sum(n) FROM grouped WHERE state IS NULL OR status=state),0),
    'counts',coalesce((SELECT jsonb_object_agg(status,n) FROM grouped),'{}'::jsonb),
    'summary',CASE WHEN p_action='commissions' AND requested IS NULL THEN agent_earning_totals(g.user_id) END,
    'rows',coalesce(jsonb_agg(CASE WHEN p_action='orders' THEN
      agent_order_raw(pg.id) || jsonb_build_object(
        'earning_status',(SELECT es.status FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
          WHERE e.request_id=pg.id AND e.kind='earning' AND e.agent_id=g.user_id),
        'reversal_status',(SELECT es.status FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
          WHERE e.request_id=pg.id AND e.kind='reversal' AND e.agent_id=g.user_id))
      ELSE (
        SELECT jsonb_build_object('id',e.id,'kind',e.kind,'amount',e.amount,'status',s.status,
          'request_id',e.request_id,'created_at',e.created_at,'settled_at',s.settled_at,
          'unit_snapshot',jsonb_build_object('name',c.unit_snapshot->'name'))
        FROM agent_earnings e JOIN agent_earning_states s ON s.earning_id=e.id
          JOIN customer_requests c ON c.id=e.request_id
        WHERE e.id=pg.id AND e.agent_id=g.user_id
      ) END ORDER BY pg.created_at DESC,pg.id),'[]'::jsonb)
  ) INTO result FROM page pg;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION api_agent_activity(jsonb,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_agent_activity(jsonb,text,jsonb) TO service_role;
