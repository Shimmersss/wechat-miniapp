-- 首屏固定本次查阅的最高日志号，继续查阅使用严格小于的游标。所有 bigint 编号按十进制文本传输。
CREATE FUNCTION public.api_audit_journal(p_action text,p_data jsonb,p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  d jsonb:=p_data;
  actor uuid:=nullif(d->>'actorId','')::uuid; current_user_id uuid;
  act text:=nullif(d->>'action',''); area_v text:=nullif(d->>'area','');
  ref text:=nullif(d->>'objectId',''); req text:=nullif(d->>'requestId','');
  since_v timestamptz:=(d->>'fromTime')::timestamptz; until_v timestamptz:=(d->>'toTime')::timestamptz;
  word text:=lower(nullif(d->>'keyword',''));
  maximum_v bigint:=(d->>'anchor')::bigint; cursor_v bigint:=(d->>'cursor')::bigint;
  target_v bigint:=(d->>'id')::bigint;
  take_v int:=coalesce((d->>'pageSize')::int,1); offset_v int:=coalesce((d->>'offset')::int,0);
  output jsonb; details boolean:=p_action IN ('detail','legacy');
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ? 'audit:view',false) THEN
    PERFORM stock_error('P0403','无审计查看权限'); END IF;
  IF p_action='filters' THEN
    RETURN jsonb_build_object(
      'actions',coalesce((SELECT jsonb_agg(a ORDER BY a) FROM (SELECT DISTINCT action a FROM audit_logs) actions),'[]'),
      'actors',coalesce((SELECT jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'role',s.role_key,'status',s.status) ORDER BY s.name,s.id)
        FROM staff s WHERE s.user_id IS NOT NULL OR EXISTS (SELECT FROM audit_logs al WHERE al.operator_staff_id=s.id)),'[]'),
      'today',(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date);
  END IF;
  IF p_action NOT IN ('cards','detail','legacy') OR (p_action='detail' AND target_v IS NULL)
    OR take_v<1 OR take_v>1000 OR offset_v<0 THEN PERFORM stock_error('P0400','日志参数无效'); END IF;
  IF actor IS NOT NULL THEN SELECT user_id INTO current_user_id FROM staff WHERE id=actor; END IF;
  SELECT least(coalesce(max(id),0),maximum_v) INTO maximum_v FROM audit_logs;

  -- 关键字匹配一次。绝大多数记录无需计算展示用替代编号，私有原编号即使命中也不能暴露其存在。
  WITH hits AS MATERIALIZED (
    SELECT al.id
    FROM audit_logs al
    WHERE word IS NOT NULL AND al.id<=maximum_v AND (
      strpos(lower(al.action),word)>0 OR al.id::text=word OR strpos(lower(al.request_id),word)>0
      OR strpos(lower(al.operator_name),word)>0
      OR (al.operator_captured IS NULL AND al.actor_id IN (SELECT s.user_id FROM staff s WHERE strpos(lower(s.name),word)>0))
      OR al.action IN (SELECT jsonb_array_elements_text(d->'actionTerms'))
      OR CASE WHEN strpos(lower(al.object_id),word)>0 OR word~'^(agent|share|ref)-[a-f0-9]{32}$'
              THEN strpos(lower(audit_subject(al.action,al.object_id)),word)>0 ELSE false END)
  ), eligible AS NOT MATERIALIZED (
    SELECT al.id
    FROM audit_logs al
    WHERE al.id<=maximum_v
      AND (target_v IS NULL OR al.id=target_v)
      AND (ref IS NULL OR audit_subject(al.action,al.object_id)=ref)
      AND (act IS NULL OR al.action=act)
      AND (area_v IS NULL OR audit_area(al.action)=area_v)
      AND (req IS NULL OR al.request_id=req AND al.request_id<>'')
      AND (since_v IS NULL OR al.created_at>=since_v)
      AND (until_v IS NULL OR al.created_at<until_v)
      AND (actor IS NULL OR al.operator_staff_id=actor OR al.operator_captured IS NULL AND al.actor_id=current_user_id)
      AND (word IS NULL OR al.id IN (SELECT id FROM hits))
  ), page_ids AS MATERIALIZED (
    SELECT id FROM eligible WHERE cursor_v IS NULL OR id<cursor_v ORDER BY id DESC LIMIT take_v+1 OFFSET offset_v
  ), page AS (
    SELECT id FROM page_ids ORDER BY id DESC LIMIT take_v
  ), entries AS (
    SELECT al.id AS row_id,al.id::text,al.action,audit_area(al.action) AS area,
      audit_subject(al.action,al.object_id) AS object_id,
      CASE WHEN al.operator_captured THEN al.operator_staff_id ELSE s.id END AS actor_id,
      CASE WHEN al.operator_captured THEN al.operator_name ELSE s.name END AS actor_name,
      CASE WHEN al.operator_captured THEN al.operator_role ELSE s.role_key END AS actor_role,
      CASE WHEN al.actor_id IS NULL THEN 'system'
        WHEN al.operator_staff_id IS NOT NULL THEN 'recorded'
        WHEN al.operator_captured IS NULL AND s.id IS NOT NULL THEN 'current'
        ELSE 'account' END AS actor_source,
      al.created_at,nullif(al.request_id,'') AS request_id,
      CASE WHEN nullif(al.request_id,'') IS NULL THEN 1
        ELSE (SELECT count(*) FROM audit_logs related WHERE related.request_id=al.request_id AND related.request_id<>'' AND related.id<=maximum_v) END AS related,
      audit_document(al.action,al.object_id,p_user) AS document,
      CASE WHEN details THEN al.before_data END AS before_data,CASE WHEN details THEN al.after_data END AS after_data,
      CASE WHEN details THEN al.reason END AS reason,CASE WHEN details THEN nullif(al.ip,'') END AS ip
    FROM page JOIN audit_logs al USING(id)
    LEFT JOIN staff s ON al.operator_captured IS NULL AND s.user_id=al.actor_id
  )
  SELECT jsonb_build_object('total',(SELECT count(*) FROM eligible),'anchor',maximum_v::text,
    'more',(SELECT count(*)>take_v FROM page_ids),'rows',coalesce(jsonb_agg(to_jsonb(x)-'row_id' ORDER BY row_id DESC),'[]'))
  INTO output FROM entries x;
  IF p_action='detail' AND jsonb_array_length(output->'rows')=0 THEN PERFORM stock_error('P0404','没有这条日志'); END IF;
  RETURN output;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow THEN
  PERFORM stock_error('P0400','日志筛选参数无效');
END $$;
REVOKE ALL ON FUNCTION public.api_audit_journal(text,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_audit_journal(text,jsonb,jsonb) TO service_role;
