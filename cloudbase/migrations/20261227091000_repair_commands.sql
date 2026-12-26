-- 核对号按员工隔离。核对未到达的提交会关闭该编号；历史操作的回执不保存费用、联系方式、附件或故障内容。
CREATE TABLE public.repair_commands (
  actor_id uuid NOT NULL REFERENCES public.users(id), request_key varchar(100) NOT NULL,
  operation text NOT NULL CHECK(operation IN ('create','update','refund','close','cancel')),
  fingerprint text, response jsonb, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (actor_id,request_key)
);
CREATE TABLE public.repair_event_files (
  event_id uuid NOT NULL REFERENCES public.repair_events(id),
  order_id uuid NOT NULL, file_id uuid NOT NULL, purpose text NOT NULL,
  PRIMARY KEY(event_id,file_id),
  FOREIGN KEY(order_id,file_id,purpose) REFERENCES public.repair_files(order_id,file_id,purpose)
);
ALTER TABLE public.repair_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repair_event_files ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.repair_commands,public.repair_event_files FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.repair_commands,public.repair_event_files TO service_role;

CREATE FUNCTION public.repair_lock_photos(d jsonb,usr jsonb) RETURNS uuid[]
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE ids uuid[];
BEGIN
  SELECT array_agg((f->>'fileId')::uuid) INTO ids
    FROM jsonb_array_elements(coalesce(d->'photos','[]')||coalesce(d->'proof','[]')||
      coalesce(d->'paymentProof','[]')||coalesce(d->'expenseProof','[]')) f;
  IF ids IS NULL THEN RETURN ARRAY[]::uuid[]; END IF;
  IF cardinality(ids)<>(SELECT count(DISTINCT x) FROM unnest(ids) x) THEN
    PERFORM stock_error('P0400','请为交接、收款和费用分别上传独立凭证');
  END IF;
  PERFORM FROM files WHERE id=ANY(ids) ORDER BY id FOR UPDATE;
  IF cardinality(ids)<>(SELECT count(*) FROM files WHERE id=ANY(ids) AND owner_id=(usr->>'id')::uuid
      AND scope='internal' AND mime LIKE 'image/%')
    OR EXISTS(SELECT FROM repair_files WHERE file_id=ANY(ids))
    OR EXISTS(SELECT FROM shipments WHERE receipt_file_id=ANY(ids))
    OR EXISTS(SELECT FROM acceptance_items a CROSS JOIN LATERAL jsonb_array_elements(a.attributes->'_receiptImages') x
      WHERE a.result='fail' AND (x->>'fileId')::uuid=ANY(ids)) THEN
    PERFORM stock_error('P0400','请为本次维修单独上传本人的内部图片');
  END IF;
  RETURN ids;
END $$;

CREATE FUNCTION public.api_repair_operation(p_action text,p_id uuid,p_data jsonb,p_user jsonb,p_request_id text,p_policy text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; actor uuid:=(p_user->>'id')::uuid; sig text; key_v text:=stock_text(d->'requestKey','提交标识',100);
  checking boolean:=p_action='reconcile'; op text:=CASE WHEN checking THEN d->>'operation' WHEN p_action='payment' THEN 'refund'
    WHEN p_action='transition' THEN 'cancel' ELSE p_action END;
  cmd repair_commands; r repair_orders; result jsonb; body jsonb; oid uuid:=p_id; photos uuid[]; eid uuid; check_v jsonb;
BEGIN
  PERFORM repair_guard(p_user,NULL);
  IF op IS NULL OR op NOT IN ('create','update','refund','close','cancel') THEN PERFORM stock_error('P0400','维修操作无效'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('repair:'||actor::text||':'||key_v,0));
  SELECT * INTO cmd FROM repair_commands WHERE actor_id=actor AND request_key=key_v;
  IF FOUND AND cmd.operation<>op THEN PERFORM stock_error('P0409','此编号已用于其他操作'); END IF;
  IF checking THEN
    IF cmd.response IS NOT NULL THEN
      SELECT * INTO r FROM repair_orders WHERE id=(cmd.response->>'id')::uuid;
      IF NOT repair_visible(r,p_user) THEN
        RETURN jsonb_build_object('state','committed','operation',op,'reassigned',true);
      END IF;
      RETURN cmd.response||jsonb_build_object('state','committed');
    END IF;
    IF cmd.request_key IS NULL THEN INSERT INTO repair_commands(actor_id,request_key,operation) VALUES(actor,key_v,op); END IF;
    RETURN jsonb_build_object('state','closed','operation',op);
  END IF;
  IF coalesce(d->>'signature','') !~ '^[a-f0-9]{64}$' THEN PERFORM stock_error('P0400','缺少请求摘要'); END IF;
  sig:=coalesce(oid::text,'')||':'||(d->>'signature');
  IF cmd.request_key IS NOT NULL THEN
    IF cmd.response IS NULL OR cmd.fingerprint IS DISTINCT FROM sig THEN PERFORM stock_error('P0409','该编号已关闭或提交内容不同'); END IF;
    SELECT * INTO r FROM repair_orders WHERE id=(cmd.response->>'id')::uuid;
    PERFORM repair_guard(p_user,r);
    RETURN cmd.response;
  END IF;
  IF EXISTS(SELECT FROM repair_events WHERE actor_id=actor AND request_key=key_v) THEN PERFORM stock_error('P0409','请核对原维修单'); END IF;
  photos:=repair_lock_photos(d,p_user);
  IF op='create' THEN
    IF d->>'kind'='inventory' THEN
      PERFORM agent_release_expired_units(ARRAY[(d->>'unitId')::uuid]);
      PERFORM FROM units WHERE id=(d->>'unitId')::uuid FOR UPDATE;
    ELSIF nullif(d->>'identifier','') IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('imei:'||(d->>'identifier'),0));
    END IF;
    check_v:=api_repair_intake(d,p_user);
    IF NOT (check_v->>'eligible')::boolean THEN PERFORM stock_error('P0409',check_v->>'issue'); END IF;
    IF d->>'intakeVersion' IS DISTINCT FROM check_v->>'intakeVersion' THEN PERFORM stock_error('P0409','接修信息有变化，请重新核对'); END IF;
    IF nullif(d->>'expectedAt','')::date<(now() AT TIME ZONE 'Asia/Shanghai')::date THEN
      PERFORM stock_error('P0400','预计完成日不能早于今天');
    END IF;
  ELSE
    SELECT * INTO r FROM repair_orders WHERE id=oid FOR UPDATE;
    IF NOT FOUND THEN PERFORM stock_error('P0404','维修单不存在'); END IF;
    PERFORM repair_guard(p_user,r,op IN ('update','cancel'));
    IF r.version IS DISTINCT FROM (d->>'version')::int THEN PERFORM stock_error('P0409','维修单有更新，请刷新后核对'); END IF;
    IF op IN ('close','refund','cancel') THEN
      IF op='refund' AND d->>'kind' IS DISTINCT FROM 'refund' OR op='cancel' AND d->>'to' IS DISTINCT FROM 'cancelled' THEN
        PERFORM stock_error('P0400','操作与维修动作不符');
      END IF;
      IF r.kind='inventory' THEN PERFORM FROM units WHERE id=r.unit_id FOR UPDATE; END IF;
      check_v:=repair_finance_plan(r,op,d,p_user,p_policy);
      IF d->>'reviewVersion' IS DISTINCT FROM check_v->>'reviewVersion' THEN
        PERFORM stock_error('P0409','收支、设备或质保日期有变化，请重新核对');
      END IF;
    END IF;
  END IF;
  IF op='close' THEN
    PERFORM repair_checkout(r,d,p_user,p_policy,p_request_id);
  ELSE
    body:=api_repairs(p_action,oid,d,p_user,p_request_id,p_policy);
    oid:=(body->>'id')::uuid;
  END IF;
  SELECT * INTO STRICT r FROM repair_orders WHERE id=oid;
  SELECT id INTO STRICT eid FROM repair_events WHERE order_id=oid AND actor_id=actor AND request_key=key_v;
  INSERT INTO repair_event_files(event_id,order_id,file_id,purpose)
    SELECT eid,oid,file_id,purpose FROM repair_files WHERE order_id=oid AND file_id=ANY(photos);
  result:=jsonb_build_object('operation',op,'id',oid,'status',r.status,'version',r.version);
  INSERT INTO repair_commands(actor_id,request_key,operation,fingerprint,response) VALUES(actor,key_v,op,sig,result);
  RETURN result;
EXCEPTION WHEN unique_violation THEN PERFORM stock_error('P0409','设备、编号或凭证已被占用，请刷新后核对');
  WHEN invalid_text_representation OR check_violation OR not_null_violation OR numeric_value_out_of_range OR datetime_field_overflow THEN
    PERFORM stock_error('P0400','请核对维修单、附件和收支金额');
END $$;

REVOKE ALL ON FUNCTION repair_lock_photos(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_lock_photos(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_repair_operation(text,uuid,jsonb,jsonb,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_repair_operation(text,uuid,jsonb,jsonb,text,text) TO service_role;
