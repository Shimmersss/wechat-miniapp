-- 代理审核和订单列表。按当前搜索范围统计，再读取当页资料。查询必须先验权再执行到期释放。
CREATE FUNCTION api_agent_directory(p_user jsonb, p_action text, p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
DECLARE
  perms jsonb := coalesce(p_user->'permissions','[]');
  reviewer boolean := perms ? 'agent:review';
  state text := coalesce(nullif(p_query->>'status',''),CASE WHEN p_action='admin.applications.list' THEN 'pending' END);
  word text := lower(nullif(btrim(p_query->>'keyword'),''));
  result jsonb;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('admin.applications.list','admin.agents.list') THEN
    PERFORM stock_error('P0400','查询类型无效');
  END IF;
  IF p_user->>'staffNo' IS NULL OR NOT (reviewer OR (p_action='admin.agents.list' AND perms ? 'agent:settle')) THEN
    PERFORM stock_error('P0403','无权限管理代理');
  END IF;
  WITH matches AS MATERIALIZED (
    SELECT g.user_id, g.applied_at, g.status FROM agents g
      WHERE (reviewer OR g.status IN ('active','disabled'))
        AND (word IS NULL OR strpos(lower(g.name),word)>0 OR strpos(replace(g.user_id::text,'-',''),word)>0
          OR (reviewer AND (strpos(lower(g.region),word)>0 OR strpos(g.phone,word)>0)))
  ), grouped AS (
    SELECT status,count(*) n FROM matches GROUP BY status
  ), page AS (
    SELECT user_id, applied_at FROM matches WHERE state IS NULL OR status=state
      ORDER BY applied_at DESC, user_id
      LIMIT least(100,(p_query->>'pageSize')::int) OFFSET (p_query->>'offset')::int
  )
  SELECT jsonb_build_object(
    'total',coalesce((SELECT sum(n) FROM grouped WHERE state IS NULL OR status=state),0),
    'counts',coalesce((SELECT jsonb_object_agg(status,n) FROM grouped),'{}'::jsonb),
    'rows',coalesce(jsonb_agg(CASE WHEN reviewer THEN agent_person(g.user_id) - 'inviter_code'
      ELSE jsonb_build_object('user_id',g.user_id,'status',g.status,'name',g.name,'phone_tail',right(g.phone,4)) END
      ORDER BY p.applied_at DESC,p.user_id),'[]'::jsonb)
  ) INTO result FROM page p JOIN agents g ON g.user_id=p.user_id;
  RETURN result;
END $$;

CREATE FUNCTION api_admin_agent_orders(p_user jsonb, p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  perms jsonb := coalesce(p_user->'permissions','[]');
  contacts boolean := perms ? 'consult:manage';
  earnings boolean := perms ?| ARRAY['agent:review','agent:settle'];
  target uuid := nullif(p_query->>'agentId','')::uuid;
  requested uuid := nullif(p_query->>'orderId','')::uuid;
  state text := nullif(p_query->>'status','');
  word text := lower(nullif(btrim(p_query->>'keyword'),''));
  result jsonb;
BEGIN
  IF p_user->>'staffNo' IS NULL OR NOT (earnings OR perms ? 'sales:create') THEN
    PERFORM stock_error('P0403','无权限查看代理订单');
  END IF;
  PERFORM agent_release_expired();
  WITH matches AS MATERIALIZED (
    SELECT a.request_id id,a.created_at,s.status,a.lock_expires_at
      FROM agent_orders a JOIN agent_order_states s ON s.request_id=a.request_id
      JOIN agents g ON g.user_id=a.agent_id JOIN customer_requests c ON c.id=a.request_id
     WHERE (target IS NULL OR a.agent_id=target) AND (requested IS NULL OR a.request_id=requested)
       AND (word IS NULL OR strpos(lower(g.name),word)>0 OR strpos(lower(c.unit_snapshot->>'name'),word)>0
         OR strpos(replace(a.request_id::text,'-',''),word)>0)
  ), grouped AS (
    SELECT status,count(*) n FROM matches GROUP BY status
  ), page AS (
    SELECT id,created_at,CASE WHEN state='locked' THEN lock_expires_at END priority
      FROM matches WHERE state IS NULL OR status=state
     ORDER BY priority,created_at DESC,id
     LIMIT least(100,(p_query->>'pageSize')::int) OFFSET (p_query->>'offset')::int
  )
  SELECT jsonb_build_object(
    'serverTime',now(),
    'total',coalesce((SELECT sum(n) FROM grouped WHERE state IS NULL OR status=state),0),
    'counts',coalesce((SELECT jsonb_object_agg(status,n) FROM grouped),'{}'::jsonb),
    'agentName',(SELECT name FROM agents WHERE user_id=target),
    'rows',coalesce(jsonb_agg(jsonb_build_object(
      'request_id',a.request_id, 'unit_id',a.unit_id, 'created_at',a.created_at, 'lock_status',s.status,
      'lock_expires_at',a.lock_expires_at, 'request_status',cs.status, 'share_price',a.share_price,
      'agent_id',g.user_id, 'agent_name',g.name, 'sale_order_id',s.sale_order_id,
      'release_reason',CASE WHEN s.release_reason IN ('顾客取消代理订单','下单锁定到期自动释放') THEN s.release_reason END,
      'unit_snapshot',jsonb_build_object('name',c.unit_snapshot->'name',
        'attributes',jsonb_build_object('storage',c.unit_snapshot->'attributes'->'storage','ram',c.unit_snapshot->'attributes'->'ram'),
        'template_snapshot',jsonb_build_object('fields',(SELECT coalesce(jsonb_agg(f),'[]'::jsonb)
          FROM jsonb_array_elements(c.unit_snapshot->'template_snapshot'->'fields') f WHERE f->>'key' IN ('storage','ram'))))
    ) || CASE WHEN contacts THEN jsonb_build_object('customer_name',c.name,'customer_phone',c.phone) ELSE '{}'::jsonb END
      || CASE WHEN earnings THEN jsonb_build_object('markup',a.markup,
        'earning_status',(SELECT es.status FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
          WHERE e.request_id=a.request_id AND e.kind='earning'),
        'reversal_status',(SELECT es.status FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
          WHERE e.request_id=a.request_id AND e.kind='reversal')) ELSE '{}'::jsonb END
      || CASE WHEN earnings AND p_user->>'role' IN ('boss','manager','purchaser')
           THEN jsonb_build_object('agent_base',a.agent_base) ELSE '{}'::jsonb END
      ORDER BY p.priority,p.created_at DESC,p.id),'[]'::jsonb)
  ) INTO result FROM page p JOIN agent_orders a ON a.request_id=p.id
    JOIN agent_order_states s ON s.request_id=a.request_id JOIN customer_request_states cs ON cs.request_id=a.request_id
    JOIN agents g ON g.user_id=a.agent_id JOIN customer_requests c ON c.id=a.request_id;
  RETURN result;
END $$;

-- 审核可采用老板设置的固定金额。新客户端在确认默认值时带版本，避免确认期间上限被改动。
CREATE FUNCTION api_agent_manage(p_action text, p_id text, p_data jsonb, p_user jsonb, p_request_id text, p_config jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE current_version integer;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('admin.review','admin.settings.update','admin.update') THEN
    PERFORM stock_error('P0400','操作无效');
  END IF;
  IF p_user->>'staffNo' IS NULL OR NOT coalesce(p_user->'permissions','[]') ? 'agent:review' THEN
    PERFORM stock_error('P0403','无代理审核权限');
  END IF;
  IF (p_action='admin.settings.update' OR p_data ? 'markupMax') AND p_user->>'role' IS DISTINCT FROM 'boss' THEN
    PERFORM stock_error('P0403','仅老板可调整加价上限');
  END IF;
  IF p_action='admin.review' AND p_data->'approve'='true'::jsonb AND NOT p_data ? 'markupMax' THEN
    SELECT version INTO current_version FROM agent_settings WHERE id=1 FOR SHARE;
    IF p_data ? 'settingsVersion' AND (p_data->>'settingsVersion')::int IS DISTINCT FROM current_version THEN
      PERFORM stock_error('P0409','默认加价上限已调整，请重新核对');
    END IF;
  END IF;
  RETURN api_agents(p_action,p_id,p_data,p_user,p_request_id,p_config);
END $$;

REVOKE ALL ON FUNCTION api_agent_directory(jsonb,text,jsonb),api_admin_agent_orders(jsonb,jsonb),
  api_agent_manage(text,text,jsonb,jsonb,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_agent_directory(jsonb,text,jsonb),api_admin_agent_orders(jsonb,jsonb),
  api_agent_manage(text,text,jsonb,jsonb,text,jsonb) TO service_role;
