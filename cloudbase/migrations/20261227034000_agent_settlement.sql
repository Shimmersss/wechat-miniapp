-- 保留逐单记账。批量转账前按收款人计算净额，逐条写入同一核对编号与审计。
ALTER TABLE agent_earning_states ADD COLUMN settlement_ref text;
CREATE INDEX agent_earning_settlement_ref ON agent_earning_states(settled_by,settlement_ref) WHERE settlement_ref IS NOT NULL;

CREATE FUNCTION api_agent_ledger(p_user jsonb, p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
DECLARE
  target uuid := nullif(p_query->>'agentId','')::uuid;
  requested uuid := nullif(p_query->>'orderId','')::uuid;
  state text := nullif(p_query->>'status','');
  word text := lower(nullif(btrim(p_query->>'keyword'),''));
  result jsonb;
BEGIN
  IF p_user->>'staffNo' IS NULL OR NOT coalesce(p_user->'permissions','[]') ?| ARRAY['agent:settle','agent:review'] THEN
    PERFORM stock_error('P0403','无代理对账权限');
  END IF;
  WITH entries AS MATERIALIZED (
    SELECT e.id,e.agent_id,e.created_at,s.status,e.kind,
           CASE e.kind WHEN 'reversal' THEN -e.amount ELSE e.amount END signed_amount
      FROM agent_earnings e JOIN agent_earning_states s ON e.id=s.earning_id
      JOIN agents g ON g.user_id=e.agent_id
     WHERE (target IS NULL OR e.agent_id=target) AND (requested IS NULL OR e.request_id=requested)
       AND (word IS NULL OR strpos(lower(g.name),word)>0 OR strpos(replace(e.request_id::text,'-',''),word)>0)
  ), page AS (
    SELECT id FROM entries WHERE state IS NULL OR status=state
     ORDER BY created_at DESC,id LIMIT (p_query->>'pageSize')::int OFFSET (p_query->>'offset')::int
  ), grouped AS (
    SELECT status,count(*) n FROM entries GROUP BY status
  )
  SELECT jsonb_build_object(
    'total',coalesce((SELECT sum(n) FROM grouped WHERE state IS NULL OR status=state),0),
    'counts',coalesce((SELECT jsonb_object_agg(status,n) FROM grouped),'{}'::jsonb),
    'agentName',(SELECT name FROM agents WHERE user_id=target),
    'summary',(SELECT jsonb_build_object(
      'pendingAmount',coalesce(sum(signed_amount) FILTER (WHERE status='pending'),0),
      'settledAmount',coalesce(sum(signed_amount) FILTER (WHERE status='settled'),0),
      'deductions',coalesce(-sum(signed_amount) FILTER (WHERE status='pending' AND kind='reversal'),0),
      'agents',count(DISTINCT agent_id) FILTER (WHERE status='pending')) FROM entries),
    'rows',coalesce(jsonb_agg(jsonb_build_object(
      'id',e.id,'kind',e.kind,'amount',e.amount,'status',s.status,'request_id',e.request_id,
      'sale_order_id',e.sale_order_id,'agent_id',e.agent_id,'agent_name',g.name,
      'unit_snapshot',jsonb_build_object('name',c.unit_snapshot->'name'),
      'settle_reason',s.settle_reason,'settled_at',s.settled_at,'created_at',e.created_at,
      'settled_name',CASE WHEN s.settled_by IS NOT NULL THEN stock_operator(s.settled_by) END,
      'settlement_ref',s.settlement_ref
    ) ORDER BY e.created_at DESC,e.id),'[]'::jsonb)
  ) INTO result FROM page p JOIN agent_earnings e ON e.id=p.id
    JOIN agent_earning_states s ON s.earning_id=e.id
    JOIN agents g ON g.user_id=e.agent_id JOIN customer_requests c ON c.id=e.request_id;
  RETURN result;
END $$;

CREATE FUNCTION api_agent_settlement(p_user jsonb,p_action text,p_data jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  actor uuid := (p_user->>'id')::uuid;
  ids uuid[];
  selected integer;
  expected text := nullif(p_data->>'revision','');
  note text := btrim(p_data->>'reason');
  result jsonb;
  ref text;
  entry uuid;
BEGIN
  IF actor IS NULL OR p_user->>'staffNo' IS NULL OR NOT coalesce(p_user->'permissions','[]') ? 'agent:settle' THEN
    PERFORM stock_error('P0403','无收益转账权限');
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('admin.settle.preview','admin.settle','admin.settle.check') THEN
    PERFORM stock_error('P0400','操作无效');
  END IF;
  IF expected IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('agent-settle:'||expected,0));
  END IF;
  IF p_action='admin.settle.check' THEN
    SELECT count(*) INTO selected FROM agent_earning_states
      WHERE settled_by=actor AND settlement_ref=expected AND status='settled';
    RETURN jsonb_build_object('state',CASE WHEN selected>0 THEN 'committed' ELSE 'unknown' END,'settled',selected);
  END IF;

  SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid) INTO ids FROM jsonb_array_elements_text(p_data->'ids');
  IF coalesce(cardinality(ids),0) NOT BETWEEN 1 AND 100 OR cardinality(ids)<>jsonb_array_length(p_data->'ids') THEN
    PERFORM stock_error('P0400','请选择 1 到 100 笔不同的收益');
  END IF;
  IF p_action='admin.settle' THEN
    IF coalesce(length(note),0) NOT BETWEEN 1 AND 500 THEN PERFORM stock_error('P0400','请确认已核对线下转账'); END IF;
    PERFORM 1 FROM agent_earning_states WHERE earning_id=ANY(ids) ORDER BY earning_id FOR UPDATE;
  END IF;

  WITH chosen AS MATERIALIZED (
    SELECT e.id,e.kind,e.amount,e.agent_id,g.name,right(g.phone,4) AS last_four
      FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
      JOIN agents g ON g.user_id=e.agent_id
     WHERE e.id=ANY(ids) AND es.status='pending'
  ), grouped AS (
    SELECT agent_id,name,last_four,count(*) n,
      coalesce(sum(amount) FILTER (WHERE kind='earning'),0) credit,
      coalesce(sum(amount) FILTER (WHERE kind='reversal'),0) debit
      FROM chosen GROUP BY agent_id,name,last_four
  ), remaining AS (
    SELECT e.agent_id,count(*) n,sum(e.amount) amount
      FROM agent_earnings e JOIN agent_earning_states es ON es.earning_id=e.id
     WHERE e.agent_id IN (SELECT agent_id FROM grouped) AND e.kind='reversal'
       AND es.status='pending' AND NOT e.id=ANY(ids) GROUP BY e.agent_id
  )
  SELECT coalesce(sum(g.n),0),jsonb_build_object(
    'credit',coalesce(sum(g.credit),0),'debit',coalesce(sum(g.debit),0),
    'net',coalesce(sum(g.credit-g.debit),0),'agents',count(*),
    'allowed',coalesce(bool_and(g.credit>=g.debit),false),
    'missing',coalesce(sum(r.n),0),
    'groups',coalesce(jsonb_agg(jsonb_build_object(
      'id',g.agent_id,'name',g.name,'phoneTail',g.last_four,'count',g.n,
      'credit',g.credit,'debit',g.debit,'net',g.credit-g.debit,
      'remaining',coalesce(r.amount,0),'missing',coalesce(r.n,0)
    ) ORDER BY g.agent_id),'[]'::jsonb)
  ) INTO selected,result FROM grouped g LEFT JOIN remaining r USING(agent_id);
  IF selected<>cardinality(ids) THEN PERFORM stock_error('P0409','所选记录已变化，请刷新后重新核对'); END IF;
  ref := encode(sha256(convert_to(jsonb_build_array(actor,ids,result)::text,'UTF8')),'hex');
  IF p_action='admin.settle.preview' THEN RETURN result || jsonb_build_object('revision',ref,'count',selected); END IF;
  IF result->'allowed' IS DISTINCT FROM 'true'::jsonb THEN
    PERFORM stock_error('P0409','抵扣不可跨代理，请为每位代理选择足额收益');
  END IF;
  -- 旧版单人正向记录仍可核对，多人或含退货时须核实新版分组结果。
  IF (expected IS NOT NULL AND expected<>ref) OR
     (expected IS NULL AND ((result->>'agents')::int>1 OR (result->>'debit')::numeric>0 OR (result->>'missing')::int>0)) THEN
    PERFORM stock_error('P0409','请先核对每位代理的收益和抵扣');
  END IF;
  UPDATE agent_earning_states SET status='settled',settled_by=actor,settled_at=now(),
    settle_reason=note,settlement_ref=ref WHERE earning_id=ANY(ids);
  FOREACH entry IN ARRAY ids LOOP
    PERFORM stock_audit(p_user,p_request_id,'标记代理收益已转账',entry::text,
      '{"status":"pending"}'::jsonb,jsonb_build_object('status','settled','batch',ref),note);
  END LOOP;
  RETURN jsonb_build_object('settled',selected,'revision',ref);
END $$;

REVOKE ALL ON FUNCTION api_agent_ledger(jsonb,jsonb),api_agent_settlement(jsonb,text,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_agent_ledger(jsonb,jsonb),api_agent_settlement(jsonb,text,jsonb,text) TO service_role;
