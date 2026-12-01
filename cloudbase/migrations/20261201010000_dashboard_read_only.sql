-- 工作台读取不再释放过期代理锁：读请求不写库、不加行锁。
-- 过期锁仍由商城、代理、库存等访问路径和代理订单列表释放；工作台待办只数未过期的锁，保持准确。
-- 库龄（ageing）保持原样。在已部署定义上精确替换，任何一处未匹配即中止。
DO $migration$
DECLARE
  definition text;
  updated text;
BEGIN
  SELECT pg_get_functiondef('public.api_reports(text,uuid,jsonb,jsonb,text)'::regprocedure)
    INTO definition;

  updated := replace(definition,
    $q$IF p_action IN ('dashboard','ageing') THEN PERFORM agent_release_expired(); END IF;$q$,
    $q$IF p_action = 'ageing' THEN PERFORM agent_release_expired(); END IF;$q$);
  IF updated = definition THEN
    RAISE EXCEPTION 'api_reports: expiry prelude not found';
  END IF;
  definition := updated;

  updated := replace(definition,
    $q$(SELECT count(*) FROM agent_order_states WHERE status='locked')$q$,
    $q$(SELECT count(*) FROM agent_order_states dash_s JOIN agent_orders dash_o ON dash_o.request_id=dash_s.request_id WHERE dash_s.status='locked' AND dash_o.lock_expires_at>now())$q$);
  IF updated = definition THEN
    RAISE EXCEPTION 'api_reports: locked order count not found';
  END IF;

  EXECUTE updated;
END
$migration$;
