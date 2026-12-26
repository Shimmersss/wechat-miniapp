-- 员工变更回执只留操作、目标、版本。复用原名册与微信登录事务锁，核对和提交同序，关闭的编号不可重发。
CREATE TABLE public.staff_commands (
  actor_id uuid NOT NULL REFERENCES public.users(id),
  request_key varchar(100) NOT NULL, operation text NOT NULL,
  fingerprint text, response jsonb, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(actor_id,request_key),
  CHECK(operation IN ('role','create','edit','disable','enable','bind','unbind','logout'))
);
ALTER TABLE public.staff_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.staff_commands FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.staff_commands TO service_role;

-- 分派时与岗位变更共锁被分派的员工。有在修单时管理员可以在同一事务显式选择接手人。
CREATE FUNCTION public.staff_assignment_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF NEW.engineer_id IS NULL OR (TG_OP='UPDATE' AND NEW.engineer_id IS NOT DISTINCT FROM OLD.engineer_id) THEN RETURN NEW; END IF;
  PERFORM FROM staff WHERE user_id=NEW.engineer_id FOR SHARE;
  PERFORM repair_engineer(NEW.engineer_id);
  RETURN NEW;
END $$;
CREATE TRIGGER staff_assignment_guard BEFORE INSERT OR UPDATE OF engineer_id ON public.repair_orders
  FOR EACH ROW EXECUTE FUNCTION public.staff_assignment_guard();

CREATE FUNCTION public.api_staff_change(p_action text,p_data jsonb,p_user jsonb,p_rules jsonb,p_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; op text:=d->>'operation'; actor staff; st staff; oid uuid:=(d->>'staffId')::uuid;
  key_v text:=stock_text(d->'requestKey','核对编号',100); cmd staff_commands;
  signature_v text:=d->>'signature'; result jsonb; proposal jsonb; version_v int;
  rr text:=d->>'roleKey'; user_v uuid:=(d->>'userId')::uuid;
  handoff text:=coalesce(d->>'handoff','keep'); next_user uuid; job repair_orders;
  reason_v text; phone_v text:=nullif(d->>'phone',''); jobs_n int:=0; sessions_n int;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('staff-admin-roster',0));
  actor:=staff_manager(p_user);
  SELECT * INTO cmd FROM staff_commands WHERE actor_id=actor.user_id AND request_key=key_v;
  IF FOUND AND cmd.operation<>op THEN PERFORM stock_error('P0409','核对编号与原操作不一致'); END IF;
  IF p_action='reconcile' THEN
    IF FOUND AND cmd.response IS NOT NULL THEN RETURN cmd.response||jsonb_build_object('state','committed'); END IF;
    INSERT INTO staff_commands(actor_id,request_key,operation) VALUES(actor.user_id,key_v,op) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','closed','operation',op);
  END IF;
  IF p_action<>'apply' OR d->'confirmed' IS DISTINCT FROM 'true'::jsonb THEN PERFORM stock_error('P0400','请先确认变更'); END IF;
  reason_v:=stock_text(d->'reason','操作说明',500);
  IF cmd.actor_id IS NOT NULL THEN
    IF cmd.response IS NULL OR cmd.fingerprint IS DISTINCT FROM signature_v THEN PERFORM stock_error('P0409','核对编号已关闭或变更内容不符'); END IF;
    RETURN cmd.response;
  END IF;
  IF oid IS NOT NULL THEN
    SELECT * INTO st FROM staff WHERE id=oid FOR UPDATE;
    IF NOT FOUND THEN PERFORM stock_error('P0404','员工不存在'); END IF;
    IF st.user_id IS NOT NULL AND op IN ('edit','disable','unbind') THEN
      PERFORM FROM repair_orders WHERE engineer_id=st.user_id AND status NOT IN ('completed','cancelled') ORDER BY id FOR UPDATE;
    END IF;
  END IF;
  IF user_v IS NOT NULL THEN PERFORM FROM users WHERE id=user_v FOR SHARE; END IF;
  proposal:=api_staff_impact(d,p_user,p_rules);
  IF proposal->>'reviewVersion' IS DISTINCT FROM d->>'reviewVersion' THEN
    PERFORM stock_error('P0409','成员、权限、会话或在修工单已有变化，请重新核对');
  END IF;
  IF (proposal->>'repairs')::int>0 AND handoff<>'keep' THEN
    IF handoff<>'unassign' THEN SELECT user_id INTO STRICT next_user FROM staff WHERE id=handoff::uuid; END IF;
    FOR job IN SELECT * FROM repair_orders WHERE engineer_id=st.user_id AND status NOT IN ('completed','cancelled') ORDER BY id LOOP
      PERFORM api_repairs('update',job.id,jsonb_build_object('requestKey',gen_random_uuid(),'version',job.version,
        'signature',signature_v,'engineerId',coalesce(next_user::text,''),'reason','员工交接工单','photos','[]'::jsonb),p_user,p_request_id,NULL);
      jobs_n:=jobs_n+1;
    END LOOP;
    IF jobs_n<>(proposal->>'repairs')::int THEN PERFORM stock_error('P0409','在修工单已有变化，请重新核对'); END IF;
  END IF;

  CASE op
    WHEN 'role' THEN
      result:=api_staff_admin('roles.update',NULL,rr,d,p_user,p_rules,p_request_id);
      version_v:=(result->>'version')::int;
    WHEN 'create' THEN
      result:=api_staff_admin('create',NULL,NULL,d,p_user,p_rules,p_request_id);
      oid:=(result->>'id')::uuid;
      IF user_v IS NOT NULL THEN
        PERFORM api_staff_bind_wechat(oid,user_v,(result->>'version')::int,reason_v,p_user,p_request_id);
      END IF;
    WHEN 'bind' THEN PERFORM api_staff_bind_wechat(oid,user_v,st.version,reason_v,p_user,p_request_id);
    WHEN 'unbind' THEN PERFORM api_staff_admin('unbind',oid,NULL,d,p_user,p_rules,p_request_id);
    WHEN 'logout' THEN
      DELETE FROM sessions WHERE user_id=st.user_id AND assurance='staff' AND expires_at>statement_timestamp();
      GET DIAGNOSTICS sessions_n=ROW_COUNT;
      IF sessions_n=0 THEN PERFORM stock_error('P0409','该员工已退出登录'); END IF;
      PERFORM stock_audit(p_user,p_request_id,'结束员工会话',oid::text,jsonb_build_object('sessions',sessions_n),
        jsonb_build_object('sessions',0),reason_v);
    WHEN 'edit' THEN
      IF st.name IS DISTINCT FROM d->>'name' OR st.role_key IS DISTINCT FROM rr THEN
        PERFORM api_staff_admin('update',oid,NULL,d,p_user,p_rules,p_request_id);
      END IF;
      IF d ? 'phone' AND st.phone IS DISTINCT FROM phone_v THEN
        UPDATE staff SET phone=phone_v,version=st.version+1 WHERE id=oid;
        PERFORM stock_audit(p_user,p_request_id,'变更员工联系方式',oid::text,
          jsonb_build_object('phoneTail',right(st.phone,4)),jsonb_build_object('phoneTail',right(phone_v,4)),reason_v);
      END IF;
    WHEN 'enable','disable' THEN
      PERFORM api_staff_admin('update',oid,NULL,d||jsonb_build_object('status',proposal->'status'),p_user,p_rules,p_request_id);
    ELSE PERFORM stock_error('P0400','员工操作无效');
  END CASE;
  IF op<>'role' THEN SELECT version INTO STRICT version_v FROM staff WHERE id=oid; END IF;
  result:=jsonb_strip_nulls(jsonb_build_object('operation',op,'id',oid,'roleKey',proposal->>'roleKey','version',version_v,'transferred',jobs_n));
  INSERT INTO staff_commands(actor_id,request_key,operation,fingerprint,response) VALUES(actor.user_id,key_v,op,signature_v,result);
  RETURN result;
EXCEPTION
  WHEN unique_violation THEN PERFORM stock_error('P0409','手机号、微信或提交编号已被使用');
  WHEN deadlock_detected OR serialization_failure OR lock_not_available THEN PERFORM stock_error('P0409','正在处理其他变更，请重新核对');
  WHEN invalid_text_representation OR check_violation OR not_null_violation OR foreign_key_violation THEN
    PERFORM stock_error('P0400','员工参数无效');
END $$;

REVOKE ALL ON FUNCTION public.staff_assignment_guard() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.staff_assignment_guard() TO service_role;
REVOKE ALL ON FUNCTION public.api_staff_change(text,jsonb,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_staff_change(text,jsonb,jsonb,jsonb,text) TO service_role;
