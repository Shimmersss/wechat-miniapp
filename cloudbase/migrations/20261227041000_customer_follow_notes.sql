-- 跟进备注与顾客可见的状态时间线分开。补记不改状态，不刷新顾客侧的更新时间或版本。
CREATE TABLE customer_follow_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES customer_requests(id),
  actor_id uuid NOT NULL REFERENCES users(id),
  request_key varchar(100) NOT NULL,
  status_version integer NOT NULL,
  content varchar(1000) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor_id,request_key)
);
CREATE INDEX customer_follow_notes_request ON customer_follow_notes(request_id,created_at DESC,id);
ALTER TABLE customer_follow_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_follow_notes FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON customer_follow_notes TO service_role;

CREATE FUNCTION api_customer_follow_notes(
  p_action text,p_id uuid,p_data jsonb,p_user jsonb,p_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  actor uuid := (p_user->>'id')::uuid;
  item customer_follow_notes;
  current_state customer_request_states;
  key_v text;
  body text;
  snapshot integer;
  result jsonb;
BEGIN
  IF actor IS NULL OR p_user->>'staffNo' IS NULL OR NOT coalesce(p_user->'permissions','[]') ? 'consult:manage' THEN
    PERFORM stock_error('P0403','仅有顾客跟进权限的员工可操作');
  END IF;
  IF p_action='staff.notes' THEN
    IF NOT EXISTS(SELECT 1 FROM customer_requests WHERE id=p_id) THEN
      PERFORM stock_error('P0404','记录不存在');
    END IF;
    WITH page AS (
      SELECT id,actor_id,created_at,content FROM customer_follow_notes WHERE request_id=p_id ORDER BY created_at DESC,id
        LIMIT least(50,(p_data->>'pageSize')::int) OFFSET (p_data->>'offset')::int
    ) SELECT jsonb_build_object(
      'total',(SELECT count(*) FROM customer_follow_notes WHERE request_id=p_id),
      'list',coalesce(jsonb_agg(jsonb_build_object(
        'id',id,'operator',stock_operator(actor_id),'time',created_at,'content',content
      ) ORDER BY created_at DESC,id),'[]'::jsonb)
    ) INTO result FROM page;
    RETURN result;
  END IF;
  IF p_action IS DISTINCT FROM 'staff.note.add' THEN PERFORM stock_error('P0400','操作无效'); END IF;
  key_v := stock_text(p_data->'requestKey','操作编号',100);
  body := stock_text(p_data->'content','跟进备注',1000);
  snapshot := (p_data->>'version')::int;
  PERFORM pg_advisory_xact_lock(hashtextextended('follow-note:'||actor::text||':'||key_v,0));
  SELECT * INTO item FROM customer_follow_notes WHERE actor_id=actor AND request_key=key_v;
  IF FOUND THEN
    IF item.request_id IS DISTINCT FROM p_id OR item.content IS DISTINCT FROM body OR item.status_version IS DISTINCT FROM snapshot THEN
      PERFORM stock_error('P0409','操作编号与原备注不符');
    END IF;
  ELSE
    SELECT * INTO current_state FROM customer_request_states WHERE request_id=p_id FOR SHARE;
    IF NOT FOUND THEN PERFORM stock_error('P0404','记录不存在'); END IF;
    IF current_state.version IS DISTINCT FROM snapshot THEN PERFORM stock_error('P0409','顾客进度已更新，请重新核对'); END IF;
    INSERT INTO customer_follow_notes(request_id,actor_id,request_key,status_version,content)
      VALUES(p_id,actor,key_v,snapshot,body) RETURNING * INTO item;
    PERFORM stock_audit(p_user,p_request_id,'新增顾客跟进备注',p_id::text,NULL,
      jsonb_build_object('noteId',item.id,'version',item.status_version),'记录跟进情况');
  END IF;
  RETURN jsonb_build_object('id',item.id,'operator',stock_operator(item.actor_id),'time',item.created_at,'content',item.content);
END $$;

REVOKE ALL ON FUNCTION api_customer_follow_notes(text,uuid,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_customer_follow_notes(text,uuid,jsonb,jsonb,text) TO service_role;
