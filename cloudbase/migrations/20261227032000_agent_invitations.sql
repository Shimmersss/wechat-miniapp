-- 邀请与货品分享分开。固定邀请地址只含 16 位标识，停用资格后不可解析。
-- 无需新增可变映射表。邀请人仅在当前账号重新提交被退回的申请时回填。
CREATE FUNCTION agent_invite_id(who uuid, code text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER AS $$
  SELECT translate(encode(substr(sha256(convert_to('invite:' || who::text || ':' || code,'UTF8')),1,12),'base64'),'+/','-_')
$$;

CREATE UNIQUE INDEX agent_active_invites ON agents(agent_invite_id(user_id, invite_code))
  WHERE status='active' AND invite_code IS NOT NULL;
CREATE INDEX agent_members_by_date ON agents(inviter_id,applied_at DESC,user_id) WHERE inviter_id IS NOT NULL;

CREATE OR REPLACE FUNCTION agent_person(who uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT to_jsonb(g) || jsonb_build_object('inviter_name',i.name,
    'inviter_code',CASE WHEN g.status='rejected' AND i.status='active' THEN i.invite_code END)
    FROM agents g LEFT JOIN agents i ON i.user_id=g.inviter_id WHERE g.user_id=who
$$;

CREATE FUNCTION api_agent_invitation(p_user jsonb, p_action text, p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
DECLARE
  g agents;
  result jsonb;
  account uuid := (p_user->>'id')::uuid;
BEGIN
  IF account IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF p_action='invitation.resolve' THEN
    IF p_user->>'staffNo' IS NOT NULL THEN PERFORM stock_error('P0403','员工账号不能申请代理'); END IF;
    SELECT * INTO g FROM agents
     WHERE status='active' AND invite_code IS NOT NULL AND agent_invite_id(user_id,invite_code)=p_data->>'id';
    IF NOT FOUND THEN PERFORM stock_error('P0404','邀请已失效，请联系邀请人'); END IF;
    IF g.user_id=account THEN PERFORM stock_error('P0409','不能使用自己的邀请码'); END IF;
    RETURN jsonb_build_object('inviteCode',g.invite_code);
  END IF;

  g := agent_active(p_user);
  IF g.invite_code IS NULL THEN PERFORM stock_error('P0409','请联系门店核实邀请码'); END IF;
  result := jsonb_build_object('inviteCode',g.invite_code,'shareId',agent_invite_id(account,g.invite_code));
  IF p_action='invite.poster' THEN RETURN result; END IF;
  IF p_action<>'invite' THEN PERFORM stock_error('P0400','查询类型无效'); END IF;
  WITH members AS MATERIALIZED (
    SELECT user_id, name, status, applied_at FROM agents WHERE inviter_id=account
  ), page AS (
    SELECT * FROM members ORDER BY applied_at DESC,user_id
    LIMIT least(200,(p_data->>'pageSize')::int) OFFSET (p_data->>'offset')::int
  )
  SELECT result || jsonb_build_object('total',(SELECT count(*) FROM members),
    'active',(SELECT count(*) FROM members WHERE status='active'),
    'members',coalesce(jsonb_agg(jsonb_build_object('name',m.name,'status',m.status,'applied_at',m.applied_at)
        ORDER BY m.applied_at DESC,m.user_id),'[]'::jsonb))
    INTO result FROM page m;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION agent_invite_id(uuid,text),api_agent_invitation(jsonb,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION agent_invite_id(uuid,text),api_agent_invitation(jsonb,text,jsonb) TO service_role;
