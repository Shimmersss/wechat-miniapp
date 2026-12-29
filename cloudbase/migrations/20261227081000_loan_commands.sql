-- 照片关系在本次归还事务内登记，旧事件无逐台关系时只按整批展示。核对表只保存回执，不留号码和图片地址。
CREATE TABLE public.loan_item_proofs (
  order_id uuid NOT NULL, event_id uuid NOT NULL, file_id uuid NOT NULL, unit_id uuid NOT NULL,
  position smallint NOT NULL CHECK(position BETWEEN 1 AND 9),
  PRIMARY KEY (event_id,unit_id,file_id),
  FOREIGN KEY (order_id,file_id,event_id) REFERENCES public.loan_files(order_id,file_id,event_id),
  FOREIGN KEY (order_id,unit_id) REFERENCES public.loan_items(order_id,unit_id)
);
CREATE TABLE public.loan_commands (
  actor_id uuid NOT NULL REFERENCES public.users(id),
  request_key varchar(100) NOT NULL,
  operation text NOT NULL CHECK(operation IN ('create','return','recheck','void')),
  fingerprint text, response jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(actor_id,request_key)
);
ALTER TABLE public.loan_item_proofs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.loan_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.loan_item_proofs,public.loan_commands FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.loan_item_proofs,public.loan_commands TO service_role;

CREATE FUNCTION public.api_loan_operation(p_action text,p_id uuid,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; actor uuid:=(p_user->>'id')::uuid; oid uuid:=p_id; st loan_states;
  checking boolean:=p_action='reconcile'; op text:=CASE WHEN checking THEN d->>'operation' ELSE p_action END;
  key_v text:=stock_text(d->'requestKey','核对编号',100); prev loan_commands; sig text; files_v uuid[];
  old_sig text; result jsonb; eid uuid; brief jsonb; work boolean:=coalesce(d->>'view'='work',false);
BEGIN
  PERFORM loan_staff(p_user);
  IF op='void' AND p_user->>'role' IS DISTINCT FROM 'boss' THEN PERFORM stock_error('P0403','仅老板可以作废借还记录'); END IF;
  IF op NOT IN ('create','return','recheck','void') OR op IS NULL THEN PERFORM stock_error('P0400','借还操作无效'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('loan:'||actor::text||':'||key_v,0));
  SELECT * INTO prev FROM loan_commands WHERE actor_id=actor AND request_key=key_v;
  IF FOUND AND prev.operation<>op THEN PERFORM stock_error('P0409','提交标识已用于其他操作'); END IF;
  IF checking THEN
    IF prev.response IS NOT NULL THEN RETURN prev.response||jsonb_build_object('state','committed'); END IF;
    IF prev.request_key IS NULL THEN
      INSERT INTO loan_commands(actor_id,request_key,operation) VALUES(actor,key_v,op);
    END IF;
    RETURN jsonb_build_object('state','closed','operation',op);
  END IF;
  IF coalesce(d->>'signature','') !~ '^[a-f0-9]{64}$' THEN PERFORM stock_error('P0400','请求摘要无效'); END IF;
  sig:=coalesce(p_id::text,'')||':'||(d->>'signature');
  IF prev.request_key IS NOT NULL THEN
    IF prev.response IS NULL THEN PERFORM stock_error('P0409','此编号核对后已关闭，请刷新借还单'); END IF;
    IF prev.fingerprint IS DISTINCT FROM sig THEN PERFORM stock_error('P0409','同一提交编号的内容不同'); END IF;
    IF work THEN RETURN prev.response; END IF;
    RETURN loan_raw((prev.response->>'id')::uuid);
  END IF;
  IF op='create' THEN
    SELECT id,request_hash INTO oid,old_sig FROM loan_orders WHERE creator_id=actor AND request_key=key_v;
    IF FOUND THEN
      IF old_sig<>d->>'signature' THEN PERFORM stock_error('P0409','同一借还编号的内容不同'); END IF;
    ELSE
      oid:=loan_issue(d,p_user,p_request_id);
    END IF;
  ELSE
    SELECT * INTO st FROM loan_states WHERE order_id=oid FOR UPDATE;
    IF NOT FOUND OR st.status='voided' THEN PERFORM stock_error('P0404','借还单不存在或已作废'); END IF;
    SELECT request_hash INTO old_sig FROM loan_events WHERE order_id=oid AND request_key=key_v AND actor_id=actor;
    IF FOUND THEN
      IF old_sig<>d->>'signature' THEN PERFORM stock_error('P0409','同一提交编号的内容不同'); END IF;
    ELSE
      IF st.version IS DISTINCT FROM (d->>'version')::int THEN PERFORM stock_error('P0409','其他员工已处理，请刷新后核对'); END IF;
      IF op='return' THEN
        SELECT array_agg(DISTINCT (f->>'fileId')::uuid) INTO files_v
          FROM jsonb_array_elements(d->'items') item CROSS JOIN LATERAL jsonb_array_elements(item->'photos') f;
        PERFORM loan_validate_evidence(files_v,p_user);
      END IF;
      result:=api_loans(op,oid,d,p_user,p_request_id);
      IF op='return' THEN
        SELECT id INTO STRICT eid FROM loan_events WHERE order_id=oid AND request_key=key_v;
        INSERT INTO loan_item_proofs(order_id,event_id,file_id,unit_id,position)
          SELECT oid,eid,(f->>'fileId')::uuid,(item->>'unitId')::uuid,idx
          FROM jsonb_array_elements(d->'items') item CROSS JOIN LATERAL jsonb_array_elements(item->'photos') WITH ORDINALITY x(f,idx);
      END IF;
    END IF;
  END IF;
  SELECT * INTO STRICT st FROM loan_states WHERE order_id=oid;
  brief:=jsonb_build_object('id',oid,'operation',op,'version',st.version,'status',st.status,'deleted',st.status='voided');
  INSERT INTO loan_commands(actor_id,request_key,operation,fingerprint,response) VALUES(actor,key_v,op,sig,brief);
  IF work THEN RETURN brief; END IF;
  RETURN coalesce(result,loan_raw(oid));
EXCEPTION WHEN unique_violation THEN PERFORM stock_error('P0409','设备、串码或编号已被其他业务占用，请刷新');
  WHEN invalid_text_representation OR datetime_field_overflow OR check_violation OR not_null_violation OR numeric_value_out_of_range THEN
    PERFORM stock_error('P0400','请核对借还信息、设备和日期');
END $$;

REVOKE ALL ON FUNCTION api_loan_operation(text,uuid,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_loan_operation(text,uuid,jsonb,jsonb,text) TO service_role;
