-- 在名册锁内重新计算相同的变更预览。把角色与受影响成员的版本、在修单版本和会话变化都计入核对范围。
CREATE FUNCTION public.staff_delta(previous jsonb, proposed jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT coalesce(jsonb_agg(value ORDER BY value),'[]') FROM jsonb_array_elements_text(coalesce(proposed,'[]')) AS t(value)
    WHERE NOT coalesce(previous,'[]') ? value
$$;

CREATE FUNCTION public.api_staff_impact(p_data jsonb,p_user jsonb,p_rules jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; op text:=p_data->>'operation'; actor staff:=staff_manager(p_user);
  st staff; replacement staff; uid uuid:=nullif(d->>'userId','')::uuid;
  rr roles; old_role roles; next_key text:=d->>'roleKey'; next_status text; next_name text;
  before_v jsonb:='{}'; after_v jsonb:='{}'; delta_v jsonb; preview jsonb; scope_v jsonb:='{}';
  affected bigint:=0; bound_v bigint:=0; sessions_v bigint:=0; last_v timestamptz;
  members jsonb; sample_v jsonb; jobs jsonb; job_count bigint:=0; job_action text:=coalesce(d->>'handoff','keep');
  can_assign boolean; job_label text; changing boolean:=false; new_phone text:=nullif(d->>'phone','');
BEGIN
  IF op IS NULL OR op NOT IN ('role','create','edit','disable','enable','bind','unbind','logout') THEN
    PERFORM stock_error('P0400','员工操作无效'); END IF;
  IF op='role' THEN
    IF actor.role_key<>'boss' THEN PERFORM stock_error('P0403','仅老板可调整角色权限'); END IF;
    IF next_key='boss' THEN PERFORM stock_error('P0400','老板权限固定'); END IF;
    IF NOT p_rules->'roles' ? next_key OR NOT (p_rules->'permissions') @> (d->'permissions')
      OR NOT (p_rules->'fields') @> (d->'visibleFields') THEN PERFORM stock_error('P0400','权限点或角色无效'); END IF;
    SELECT * INTO rr FROM roles WHERE role_key=next_key;
    IF NOT FOUND THEN PERFORM stock_error('P0404','角色不存在'); END IF;
    IF rr.version IS DISTINCT FROM (d->>'version')::int THEN PERFORM stock_error('P0409','角色权限已有修改，请核对最新版本'); END IF;
    before_v:=staff_caps(rr,p_rules);
    after_v:=jsonb_build_object('permissions',d->'permissions','visibleFields',d->'visibleFields');
    IF before_v @> after_v AND after_v @> before_v THEN PERFORM stock_error('P0400','该角色没有改动'); END IF;
    WITH current_members AS (
      SELECT id,user_id,name,version,row_number() OVER (ORDER BY name,id) AS pos
      FROM staff WHERE role_key=next_key AND status='active'
    )
    SELECT count(*),count(user_id),jsonb_agg(jsonb_build_array(id,version) ORDER BY id),
      coalesce(jsonb_agg(jsonb_build_object('name',name,'suffix',upper(right(id::text,6)),'bound',user_id IS NOT NULL)
        ORDER BY pos) FILTER(WHERE pos<=8),'[]') INTO affected,bound_v,members,sample_v FROM current_members;
    SELECT count(*),max(se.created_at) INTO sessions_v,last_v FROM sessions se JOIN staff s ON s.user_id=se.user_id
      WHERE s.role_key=next_key AND s.status='active' AND se.assurance='staff' AND se.expires_at>statement_timestamp();
    scope_v:=jsonb_build_object('members',members);
    preview:=jsonb_build_object('sample',sample_v);
  ELSE
    IF op<>'create' THEN
      SELECT * INTO st FROM staff WHERE id=(d->>'staffId')::uuid;
      IF NOT FOUND THEN PERFORM stock_error('P0404','员工不存在'); END IF;
      IF st.version IS DISTINCT FROM (d->>'version')::int THEN PERFORM stock_error('P0409','员工资料有变化，请重新读取'); END IF;
      IF st.role_key='boss' AND actor.role_key<>'boss' THEN PERFORM stock_error('P0403','仅老板可以管理该账号'); END IF;
      IF st.id=actor.id AND op IN ('unbind','logout','disable') THEN PERFORM stock_error('P0400','不能对自己的账号执行此操作'); END IF;
      IF op='disable' AND st.status<>'active' OR op='enable' AND st.status<>'disabled' THEN
        PERFORM stock_error('P0409','员工状态已变化'); END IF;
      IF op='bind' AND (st.user_id IS NOT NULL OR st.status<>'active') THEN PERFORM stock_error('P0409','只可为未绑定的在职员工绑定微信'); END IF;
      IF op IN ('unbind','logout') AND st.user_id IS NULL THEN PERFORM stock_error('P0409','尚未绑定微信'); END IF;
      IF op='edit' AND st.name=d->>'name' AND st.role_key=next_key AND (NOT d ? 'phone' OR st.phone IS NOT DISTINCT FROM new_phone) THEN
        PERFORM stock_error('P0400','员工资料没有改动');
      END IF;
      SELECT * INTO STRICT old_role FROM roles WHERE role_key=st.role_key;
      next_key:=coalesce(next_key,st.role_key);
      next_status:=CASE op WHEN 'disable' THEN 'disabled' WHEN 'enable' THEN 'active' ELSE st.status END;
      PERFORM staff_admin_transition_guard(to_jsonb(st),next_key,next_status,p_user||jsonb_build_object('role',actor.role_key),
        (SELECT count(*) FROM staff WHERE role_key='boss' AND status='active'));
      SELECT count(*),max(created_at) INTO sessions_v,last_v FROM sessions
        WHERE user_id=st.user_id AND assurance='staff' AND expires_at>statement_timestamp();
      IF op='logout' AND sessions_v=0 THEN PERFORM stock_error('P0409','没有仍然有效的员工会话'); END IF;
      changing:=op IN ('disable','unbind') OR op='edit' AND st.role_key IS DISTINCT FROM next_key;
      IF st.user_id IS NOT NULL AND st.status='active' THEN before_v:=staff_caps(old_role,p_rules); END IF;
    ELSE
      next_status:='active';
    END IF;
    IF NOT coalesce((p_rules->'roles') ? next_key,false) THEN PERFORM stock_error('P0400','请选择有效岗位'); END IF;
    IF next_key='boss' AND actor.role_key<>'boss' THEN PERFORM stock_error('P0403','仅老板可以授予老板身份'); END IF;
    SELECT * INTO STRICT rr FROM roles WHERE role_key=next_key;
    IF new_phone IS NOT NULL AND EXISTS(SELECT FROM staff WHERE phone=new_phone AND id IS DISTINCT FROM st.id) THEN
      PERFORM stock_error('P0409','这个号码已登记，请核对员工资料'); END IF;
    IF uid IS NOT NULL THEN
      IF NOT EXISTS(SELECT FROM users WHERE id=uid AND status='active') THEN PERFORM stock_error('P0404','未找到可绑定的微信，请向员工核对编号'); END IF;
      IF EXISTS(SELECT FROM staff WHERE user_id=uid) THEN PERFORM stock_error('P0409','该微信已绑定员工'); END IF;
    END IF;
    next_name:=coalesce(d->>'name',st.name);
    affected:=1;
    bound_v:=CASE WHEN op='unbind' OR coalesce(uid,st.user_id) IS NULL THEN 0 ELSE 1 END;
    IF next_status='active' AND op<>'unbind' THEN after_v:=staff_caps(rr,p_rules); END IF;
    IF changing AND st.user_id IS NOT NULL THEN
      SELECT count(*),jsonb_agg(jsonb_build_array(id,version) ORDER BY id) INTO job_count,jobs
      FROM repair_orders WHERE engineer_id=st.user_id AND status NOT IN ('completed','cancelled');
    END IF;
    IF job_action<>'keep' THEN
      can_assign:=actor.role_key='boss' OR
        (SELECT permissions ?& ARRAY['repair:assign','repair:handle'] FROM roles WHERE role_key=actor.role_key);
      IF NOT can_assign THEN PERFORM stock_error('P0403','当前账号不能分派维修单'); END IF;
      IF job_count=0 THEN PERFORM stock_error('P0409','没有需要交接的在修工单'); END IF;
      IF job_action='unassign' THEN job_label:='转为待分派';
      ELSE
        SELECT * INTO replacement FROM staff WHERE id=job_action::uuid AND id<>st.id AND status='active' AND user_id IS NOT NULL;
        IF NOT FOUND THEN PERFORM stock_error('P0409','接手人当前不可用'); END IF;
        PERFORM repair_engineer(replacement.user_id);
        job_label:=replacement.name;
      END IF;
    END IF;
    preview:=jsonb_strip_nulls(jsonb_build_object('staffId',st.id,'name',next_name,'priorName',st.name,'priorRole',old_role.label,
      'priorStatus',st.status,'status',next_status,'phoneTail',right(CASE WHEN d ? 'phone' THEN new_phone ELSE st.phone::text END,4),
      'changedPhone',op='edit' AND d ? 'phone' AND st.phone IS DISTINCT FROM new_phone,
      'bindingTail',upper(right(coalesce(uid,st.user_id)::text,6)),'repairs',job_count,'handoffLabel',job_label,
      'handoffTail',upper(right(replacement.id::text,6))));
    scope_v:=jsonb_build_object('oldRoleVersion',old_role.version,'assignments',jobs,'successor',replacement.version,'binding',st.user_id);
  END IF;
  delta_v:=jsonb_build_object('add',staff_delta(before_v->'permissions',after_v->'permissions'),
    'remove',staff_delta(after_v->'permissions',before_v->'permissions'),
    'expose',staff_delta(before_v->'visibleFields',after_v->'visibleFields'),
    'hide',staff_delta(after_v->'visibleFields',before_v->'visibleFields'));
  preview:=preview||delta_v||jsonb_build_object('operation',op,'roleKey',next_key,'roleLabel',rr.label,
    'affected',affected,'bound',bound_v,'activeSessions',sessions_v);
  RETURN preview||jsonb_build_object('reviewVersion',md5(jsonb_build_array(actor.id,actor.version,
    d-'requestKey'-'signature'-'confirmed'-'reason'-'reviewVersion',preview,scope_v,rr.version,last_v)::text));
END $$;

REVOKE ALL ON FUNCTION public.staff_delta(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.staff_delta(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.api_staff_impact(jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_staff_impact(jsonb,jsonb,jsonb) TO service_role;
