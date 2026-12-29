-- 名册只带手机号尾号。最近一次员工登录从审计记录读取，排除顾客会话和当前已解除的绑定。
CREATE INDEX staff_employee_login ON public.audit_logs(object_id,actor_id,created_at DESC)
  WHERE action IN ('微信登录员工端','员工登录');
CREATE INDEX staff_open_repairs ON public.repair_orders(engineer_id,id)
  WHERE status NOT IN ('completed','cancelled');

CREATE FUNCTION public.staff_manager(usr jsonb) RETURNS staff
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE actor staff;
BEGIN
  SELECT s.* INTO actor FROM staff s JOIN users u ON u.id=s.user_id AND u.status='active'
    JOIN roles r ON r.role_key=s.role_key
    WHERE s.user_id=(usr->>'id')::uuid AND s.id=(usr->>'staffNo')::uuid AND s.status='active'
      AND (s.role_key='boss' OR r.permissions ? 'staff:manage');
  IF NOT FOUND THEN PERFORM stock_error('P0403','无员工管理权限'); END IF;
  RETURN actor;
END $$;

CREATE FUNCTION public.staff_last_login(s staff) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT max(created_at) FROM audit_logs WHERE object_id=s.id::text AND actor_id=s.user_id
    AND action IN ('微信登录员工端','员工登录')
$$;
CREATE OR REPLACE FUNCTION public.staff_admin_raw(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT to_jsonb(s)||jsonb_build_object('last_login',staff_last_login(s)) FROM staff s WHERE s.id=p_id
$$;
CREATE FUNCTION public.staff_caps(r roles,cfg jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT jsonb_build_object('permissions',CASE WHEN r.role_key='boss' THEN cfg->'permissions' ELSE r.permissions END,
    'visibleFields',CASE WHEN r.role_key='boss' THEN cfg->'fields' ELSE r.visible_fields END)
$$;
CREATE FUNCTION public.staff_card(s staff,actor staff) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT jsonb_build_object('id',s.id,'name',s.name,'phoneTail',right(s.phone,4),'roleKey',s.role_key,
    'roleLabel',(SELECT label FROM roles WHERE role_key=s.role_key),'isSelf',s.id=actor.id,
    'status',s.status,'lastLoginAt',staff_last_login(s),'wechatBound',s.user_id IS NOT NULL,
    'canManage',actor.role_key='boss' OR s.role_key<>'boss','createdAt',s.created_at,'version',s.version)
$$;

CREATE FUNCTION public.api_staff_directory(p_action text,p_id uuid,p_data jsonb,p_user jsonb,p_rules jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor staff:=staff_manager(p_user); target staff; r roles; d jsonb:=p_data; result jsonb; counts jsonb;
  area text:=coalesce(d->>'bucket','active'); job text:=nullif(d->>'roleKey','');
  words text[]:=regexp_split_to_array(lower(coalesce(d->>'keyword','')),'[[:space:]]+');
  pg int:=(d->>'page')::int; lim int:=(d->>'pageSize')::int;
  can_assign boolean:=actor.role_key='boss' OR
    (SELECT permissions ?& ARRAY['repair:assign','repair:handle'] FROM roles WHERE role_key=actor.role_key);
BEGIN
  IF p_action='directory' THEN
    WITH scope AS MATERIALIZED (
      SELECT s.id,s.name,s.created_at,s.role_key,s.status='active' live,s.user_id IS NOT NULL bound
      FROM staff s JOIN roles rr ON rr.role_key=s.role_key
      WHERE (job IS NULL OR job=s.role_key)
        AND NOT EXISTS(SELECT FROM unnest(words) w(word) WHERE word<>'' AND
          strpos(lower(concat_ws(' ',s.name,rr.label,right(s.phone,4),right(s.id::text,6))),word)=0)
    ), matches AS (
      SELECT * FROM scope WHERE CASE area WHEN 'all' THEN true WHEN 'active' THEN live
        WHEN 'disabled' THEN NOT live WHEN 'unbound' THEN live AND NOT bound
        WHEN 'bound' THEN live AND bound ELSE false END
    ), page_v AS (
      SELECT id,row_number() OVER staff_order pos FROM matches
      WINDOW staff_order AS (ORDER BY live DESC,(id=actor.id) DESC,bound,(role_key='boss') DESC,name,created_at,id)
      ORDER BY pos OFFSET (pg-1)*lim LIMIT lim
    )
    SELECT jsonb_build_object('page',pg,'pageSize',lim,'total',(SELECT count(*) FROM matches),
      'counts',(SELECT jsonb_build_object('active',count(*) FILTER(WHERE live),
        'unbound',count(*) FILTER(WHERE live AND NOT bound),'bound',count(*) FILTER(WHERE live AND bound),
        'disabled',count(*) FILTER(WHERE NOT live),'all',count(*)) FROM scope),
      'list',coalesce(jsonb_agg(staff_card(s,actor) ORDER BY p.pos),'[]')) INTO result
    FROM page_v p JOIN staff s ON s.id=p.id;
    RETURN result;
  ELSIF p_action='matrix' THEN
    WITH employees AS (
      SELECT role_key,count(*) FILTER (WHERE status='active') active_n,
        count(*) FILTER (WHERE status='active' AND user_id IS NOT NULL) bound_n,
        count(*) FILTER (WHERE status<>'active') disabled_n FROM staff GROUP BY role_key
    )
    SELECT jsonb_build_object('canEdit',actor.role_key='boss',
      'list',coalesce(jsonb_agg(staff_caps(rr,p_rules)||jsonb_build_object(
        'key',rr.role_key,'label',rr.label,'version',rr.version,'editable',rr.role_key<>'boss' AND actor.role_key='boss',
        'staffCount',coalesce(e.active_n,0),'bound',coalesce(e.bound_n,0),'disabled',coalesce(e.disabled_n,0))
        ORDER BY def.n),'[]')) INTO result
    FROM jsonb_array_elements_text(p_rules->'roles') WITH ORDINALITY def(role_key,n)
      JOIN roles rr ON rr.role_key=def.role_key LEFT JOIN employees e ON e.role_key=rr.role_key;
    RETURN result;
  END IF;
  SELECT * INTO target FROM staff WHERE id=p_id;
  IF NOT FOUND THEN PERFORM stock_error('P0404','未找到员工'); END IF;
  IF p_action='contact' THEN
    IF target.phone IS NULL THEN PERFORM stock_error('P0404','该员工未登记手机号'); END IF;
    RETURN jsonb_build_object('phone',target.phone);
  END IF;
  IF p_action<>'profile' THEN PERFORM stock_error('P0400','未知的名册操作'); END IF;
  SELECT * INTO STRICT r FROM roles WHERE role_key=target.role_key;
  SELECT jsonb_build_object('activeSessions',(SELECT count(*) FROM sessions WHERE user_id=target.user_id
    AND assurance='staff' AND expires_at>statement_timestamp()),
    'repairs',(SELECT count(*) FROM repair_orders WHERE engineer_id=target.user_id AND status NOT IN ('completed','cancelled')))
    INTO counts;
  result:=staff_card(target,actor)||staff_caps(r,p_rules)||counts||
    jsonb_build_object('bindingTail',upper(right(target.user_id::text,6)),'canTransfer',can_assign);
  IF can_assign AND (counts->>'repairs')::int>0 THEN
    SELECT result||jsonb_build_object('replacements',coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'tail',right(s.phone,4),
      'load',(SELECT count(*) FROM repair_orders WHERE engineer_id=s.user_id AND status NOT IN ('completed','cancelled')))
      ORDER BY s.name,s.id),'[]')) INTO result
    FROM staff s JOIN users u ON u.id=s.user_id AND u.status='active' JOIN roles rr ON rr.role_key=s.role_key
    WHERE s.status='active' AND s.role_key='engineer' AND rr.permissions ? 'repair:handle' AND s.id<>target.id;
  END IF;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.staff_manager(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.staff_manager(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.staff_last_login(staff) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.staff_last_login(staff) TO service_role;
REVOKE ALL ON FUNCTION public.staff_admin_raw(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.staff_admin_raw(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.staff_caps(roles,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.staff_caps(roles,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.staff_card(staff,staff) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.staff_card(staff,staff) TO service_role;
REVOKE ALL ON FUNCTION public.api_staff_directory(text,uuid,jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_staff_directory(text,uuid,jsonb,jsonb,jsonb) TO service_role;
