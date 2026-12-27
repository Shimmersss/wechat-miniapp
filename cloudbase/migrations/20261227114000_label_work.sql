-- 打印前一次核对整批。只保存设备编号与摘要，不保存授权后取到的完整串码、价格、图片或 PDF。
CREATE TABLE public.label_commands (
  actor uuid NOT NULL REFERENCES users(id),
  request_key varchar(100) NOT NULL,
  kind text NOT NULL CHECK(kind IN ('print','label')),
  fingerprint text,
  receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(actor,request_key)
);
ALTER TABLE public.label_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.label_commands FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.label_commands TO service_role;

CREATE FUNCTION public.label_operator(usr jsonb,settings boolean) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path=public AS $$
BEGIN
  IF nullif(usr->>'staffNo','') IS NULL OR NOT coalesce(usr->'permissions' ? 'label:print',false)
    OR (NOT settings AND NOT coalesce(usr->'permissions' ? 'inventory:view',false))
    OR (settings AND usr->>'role' IS DISTINCT FROM 'boss')
    OR NOT EXISTS (SELECT FROM staff s WHERE s.user_id=(usr->>'id')::uuid AND s.id=(usr->>'staffNo')::uuid
      AND s.status='active' AND s.role_key=usr->>'role') THEN
    PERFORM stock_error('P0403','无权执行此标签操作'); END IF;
  RETURN (usr->>'id')::uuid;
END $$;

CREATE FUNCTION public.label_command(actor_v uuid,kind_v text,mode_v text,d jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE key_v text:=stock_text(d->'requestKey','核对编号',100); found_v label_commands;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('label-command:'||actor_v||':'||key_v,0));
  SELECT * INTO found_v FROM label_commands WHERE actor=actor_v AND request_key=key_v;
  IF FOUND AND found_v.kind<>kind_v THEN PERFORM stock_error('P0409','请核对原标签操作'); END IF;
  IF mode_v='reconcile' THEN
    IF found_v.receipt IS NOT NULL THEN RETURN found_v.receipt||jsonb_build_object('state','committed'); END IF;
    INSERT INTO label_commands(actor,request_key,kind) VALUES(actor_v,key_v,kind_v) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','closed','operation',kind_v);
  END IF;
  IF d->'confirmed' IS DISTINCT FROM 'true'::jsonb OR nullif(d->>'signature','') IS NULL THEN
    PERFORM stock_error('P0400','请先核对标签操作'); END IF;
  IF found_v.actor IS NULL THEN RETURN NULL; END IF;
  IF found_v.receipt IS NULL OR found_v.fingerprint IS DISTINCT FROM d->>'signature' THEN
    PERFORM stock_error('P0409','编号已封存或内容与原操作不同'); END IF;
  RETURN found_v.receipt;
END $$;

-- STABLE 保证标签内容、模板、时间和受权限控制的字段来自同一快照。
CREATE FUNCTION public.label_batch(ids jsonb,usr jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  actor_v uuid:=label_operator(usr,false);
  layout_v jsonb; labels_v jsonb; version_v int; plan jsonb;
BEGIN
  IF jsonb_typeof(ids) IS DISTINCT FROM 'array' OR jsonb_array_length(ids) NOT BETWEEN 1 AND 50
    OR EXISTS (SELECT FROM jsonb_array_elements_text(ids) id WHERE
        id IS NULL OR id !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
    OR jsonb_array_length(ids)<>(SELECT count(DISTINCT id) FROM jsonb_array_elements_text(ids) id) THEN
    PERFORM stock_error('P0400','请选择 1 至 50 台不同的设备'); END IF;
  SELECT config,version INTO layout_v,version_v FROM label_templates WHERE id='default';
  SELECT jsonb_agg(api_stock_label(u.id,usr)||jsonb_build_object('status',u.status) ORDER BY x.n)
    INTO labels_v FROM jsonb_array_elements_text(ids) WITH ORDINALITY AS x(id,n)
    JOIN units u ON u.id=x.id::uuid;
  IF coalesce(jsonb_array_length(labels_v),0)<>jsonb_array_length(ids) THEN
    PERFORM stock_error('P0404','部分设备不存在，请重新选择'); END IF;
  plan:=jsonb_build_object('labels',labels_v,'version',coalesce(version_v,0),
    'config',coalesce(layout_v->'layout2',layout_v->'legacy',layout_v,'{}'::jsonb),
    'day',to_char(statement_timestamp() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD'));
  RETURN plan||jsonb_build_object('reviewVersion',md5(jsonb_build_array(actor_v,plan)::text));
END $$;

CREATE FUNCTION public.api_label_print(p_action text,p_data jsonb,p_user jsonb,p_request_id text) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; actor_v uuid:=label_operator(p_user,false); ids jsonb:=d->'unitIds';
  response jsonb; plan jsonb; reason_v text; dpi_v int;
BEGIN
  IF p_action='preview' THEN RETURN label_batch(ids,p_user); END IF;
  IF p_action NOT IN ('export','reconcile') THEN PERFORM stock_error('P0400','标签操作无效'); END IF;
  response:=label_command(actor_v,'print',p_action,d);
  IF response IS NOT NULL THEN
    IF response->>'state'='closed' THEN RETURN response; END IF;
    -- 仅允许在短期内恢复完全相同的一批标签。权限变化或跨日时也不能取回旧资料。
    IF (response->>'validUntil')::timestamptz>statement_timestamp() AND NOT EXISTS (
      SELECT FROM jsonb_array_elements_text(response->'unitIds') want(id)
        WHERE NOT EXISTS (SELECT FROM units u WHERE u.id=want.id::uuid)) THEN
      plan:=label_batch(response->'unitIds',p_user);
      IF plan->'reviewVersion'=response->'reviewVersion' THEN RETURN response||jsonb_build_object('plan',plan); END IF;
    END IF;
    RETURN response||jsonb_build_object('outdated',true);
  END IF;
  reason_v:=stock_text(d->'reason','导出原因',200);
  dpi_v:=(d->>'dpi')::int;
  IF coalesce(dpi_v,0) NOT IN (203,300) THEN PERFORM stock_error('P0400','标签分辨率无效'); END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('label_templates:default'));
  PERFORM 1 FROM units WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(ids)) ORDER BY id FOR SHARE;
  plan:=label_batch(ids,p_user);
  IF plan->'reviewVersion' IS DISTINCT FROM d->'reviewVersion' THEN
    PERFORM stock_error('P0409','设备资料、打印日期或样式有变化，请核对新预览'); END IF;
  IF NOT stock_can(p_user,'wholesalePrice') AND
    (CASE WHEN plan->'config' ? 'rows' THEN EXISTS (
      SELECT FROM jsonb_array_elements(plan->'config'->'rows') r,
        jsonb_array_elements(r->'cells') c WHERE c->'fields' ? 'wholesale')
      ELSE coalesce(plan->'config'->>'price','wholesale')='wholesale' END) THEN
    PERFORM stock_error('P0403','当前样式包含无权查看的批发价，请联系老板调整样式'); END IF;
  PERFORM stock_audit(p_user,p_request_id,'导出设备标签',id,NULL,
     jsonb_build_object('position',n,'total',jsonb_array_length(ids),'version',plan->'version','dpi',dpi_v),reason_v)
    FROM jsonb_array_elements_text(ids) WITH ORDINALITY AS x(id,n);
  response:=jsonb_build_object('unitIds',ids,'version',plan->'version','reviewVersion',plan->'reviewVersion',
    'operation','print','dpi',dpi_v,'validUntil',statement_timestamp()+interval '15 minutes');
  INSERT INTO label_commands(actor,request_key,kind,fingerprint,receipt)
    VALUES(actor_v,d->>'requestKey','print',d->>'signature',response);
  RETURN response||jsonb_build_object('plan',plan);
END $$;
REVOKE ALL ON FUNCTION public.label_operator(jsonb,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.label_operator(jsonb,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.label_command(uuid,text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.label_command(uuid,text,text,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.label_batch(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.label_batch(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.api_label_print(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_label_print(text,jsonb,jsonb,text) TO service_role;
