-- 逐行返回问题的位置，不回传串码、冲突单号或其他入库资料。
-- 核验不占用串码。入库事务仍执行 stock_insert 的全部规则。
CREATE FUNCTION public.api_inbound_verify(p_data jsonb, p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  mid text := stock_text(p_data->'modelId','型号',60);
  mode_v text := stock_unit_mode(mid);
  batch jsonb := p_data->'units';
  form jsonb;
  problems jsonb := '{}'; matches jsonb := '{}';
  idx int; row_v jsonb; ident jsonb; i1 text; i2 text; sn text; issue text;
  matched_model text; matched_name text;
  qty int := coalesce((p_data->>'quantity')::int,1);
  total_cost numeric := 0; cost_count int := 0; result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR
      NOT coalesce(p_user->'permissions','[]') ?| ARRAY['inbound:do','acceptance:do'] THEN
    PERFORM stock_error('P0403','无权限核验串码');
  END IF;
  form := stock_form(mid);
  IF p_data ? 'templateVersion' AND p_data->'templateVersion' IS DISTINCT FROM form->'version' THEN
    PERFORM stock_error('P0409','模板已更新，请重新选择型号');
  END IF;
  IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch) NOT BETWEEN 1 AND 100 OR
     qty NOT BETWEEN 1 AND 100 OR (qty>1 AND jsonb_array_length(batch)<>1) THEN
    PERFORM stock_error('P0400','一次可核验 1～100 件设备');
  END IF;

  -- 同一台的双卡和不同台的主副卡都参与去重，重复的两端都标出来。
  WITH codes AS (
    SELECT n::integer AS pos,code FROM jsonb_array_elements(batch) WITH ORDINALITY x(r,n)
    CROSS JOIN LATERAL (VALUES ('I'||nullif(btrim(r->>'imei1'),'')),('I'||nullif(btrim(r->>'imei2'),'')),
      ('S'||nullif(upper(btrim(r->>'serialNo')),''))) k(code) WHERE code IS NOT NULL
  ), conflicts AS (
    SELECT pos, min(other) AS first_match FROM (
      SELECT pos, CASE WHEN pos=first_pos THEN last_pos ELSE first_pos END AS other FROM (
        SELECT pos,min(pos) OVER g AS first_pos,max(pos) OVER g AS last_pos,count(*) OVER g AS occurrences
        FROM codes WINDOW g AS (PARTITION BY code)
      ) duplicates WHERE occurrences>1
    ) matched GROUP BY pos
  )
  SELECT coalesce(jsonb_object_agg(pos,CASE WHEN first_match=pos THEN '主副卡的 IMEI 相同'
    ELSE '串码与第 '||first_match||' 台重复' END),'{}') INTO problems FROM conflicts;

  FOR row_v,idx IN SELECT value,ordinality::int FROM jsonb_array_elements(batch) WITH ORDINALITY LOOP
    IF row_v ? 'cost' THEN
      total_cost := total_cost + stock_money(row_v->'cost')*qty;
      cost_count := cost_count + 1;
    END IF;
    CONTINUE WHEN problems ? idx::text;
    BEGIN
      ident := stock_identity(row_v,mode_v);
    EXCEPTION WHEN SQLSTATE 'P0400' THEN
      problems := problems || jsonb_build_object(idx,SQLERRM);
      CONTINUE;
    END;
    i1 := ident->>'imei1'; i2 := ident->>'imei2'; sn := ident->>'serialNo';
    issue := NULL;
    IF qty>1 AND coalesce(i1,i2,sn) IS NOT NULL THEN
      issue := '按数量入库只用于没有串码的设备';
    ELSIF sn IS NOT NULL AND EXISTS (SELECT FROM units WHERE model_id=mid AND serial_no=sn) THEN
      issue := '同型号下该序列号已入库';
    ELSIF sn IS NOT NULL AND EXISTS (
      SELECT FROM acceptance_items ai JOIN acceptance_batches ab ON ab.id=ai.batch_id
        JOIN purchase_orders po ON po.id=ab.purchase_id
      WHERE ai.model_id=mid AND ai.serial_no=sn AND ai.unit_id IS NULL AND ai.result='fail'
        AND ai.resolution IN ('none','dispute') AND po.status<>'voided'
    ) THEN
      issue := '该序列号正在异常验收中';
    ELSIF EXISTS (SELECT FROM repair_external_slots WHERE identifier IN (i1,i2,sn)) THEN
      issue := '串码正在外部维修中';
    ELSIF EXISTS (SELECT FROM unit_identifiers WHERE imei IN (i1,i2)) THEN
      issue := '串码已入库或正在异常验收中';
    ELSIF i1 IS NOT NULL THEN
      -- 开放库只在单独的型号识别入口给提示，不能阻断人工核实的型号。
      SELECT m.id,m.name INTO matched_model,matched_name FROM tac_mappings t JOIN models m ON m.id=t.model_id
        WHERE t.tac=left(i1,8);
      IF FOUND THEN
        matches := matches || jsonb_build_object(idx,matched_name);
        IF matched_model<>mid THEN issue := '店内识别为 '||matched_name||'，与所选型号不符'; END IF;
      END IF;
    END IF;
    IF issue IS NOT NULL THEN problems := problems || jsonb_build_object(idx,issue); END IF;
  END LOOP;

  SELECT jsonb_build_object('total',count(*),'page',1,'pageSize',100,'quantity',count(*)*qty,
    'validCount',count(*) FILTER (WHERE NOT problems ? n::text),
    'list',jsonb_agg(jsonb_strip_nulls(jsonb_build_object('index',n-1,'valid',NOT problems ? n::text,
      'message',problems->>n::text,'verifiedModel',matches->>n::text)) ORDER BY n))
    INTO result FROM generate_series(1,jsonb_array_length(batch)) s(n);
  -- 仅合计来稿中的成本，不读取历史进价。字符串避免较大批次被浮点数截断。
  IF cost_count=jsonb_array_length(batch) THEN
    result := result||jsonb_build_object('totalCost',round(total_cost,2)::text);
  END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION api_inbound_verify(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_inbound_verify(jsonb,jsonb) TO service_role;

-- 同一操作人、同一编号只有「已入库」或「已封存」一种结果。无串码设备也能核对。
CREATE TABLE public.inbound_submissions (
  actor_id uuid NOT NULL REFERENCES public.users(id),
  request_key varchar(80) NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{10,80}$'),
  kind text NOT NULL CHECK (kind IN ('single','batch')),
  payload_hash text, receipt jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((payload_hash IS NULL) = (receipt IS NULL)),
  PRIMARY KEY(actor_id,request_key)
);
ALTER TABLE public.inbound_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.inbound_submissions FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.inbound_submissions TO service_role;

CREATE FUNCTION public.api_inbound_submission(p_action text,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  actor uuid := (p_user->>'id')::uuid;
  kind_v text := CASE WHEN p_action='inbound.reconcile' THEN p_data->>'kind' ELSE split_part(p_action,'.',2) END;
  key_v text := stock_text(p_data->'requestKey','提交编号',80);
  prior inbound_submissions; fingerprint text; result jsonb;
  data_v jsonb := p_data-'requestKey'; common_v jsonb; row_v jsonb;
  ids jsonb := '[]'; uid uuid; lot uuid; lock_key bigint;
BEGIN
  IF actor IS NULL OR nullif(p_user->>'staffNo','') IS NULL OR
     NOT coalesce(p_user->'permissions','[]') ?& ARRAY['inbound:do','acceptance:do'] THEN
    PERFORM stock_error('P0403','无权限验收入库');
  END IF;
  IF p_action NOT IN ('inbound.single','inbound.batch','inbound.reconcile') OR kind_v IS NULL OR
     kind_v NOT IN ('single','batch') OR key_v !~ '^[A-Za-z0-9_-]{10,80}$' THEN
    PERFORM stock_error('P0400','入库核对信息无效');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('inbound:'||actor::text||':'||key_v,0));
  SELECT * INTO prior FROM inbound_submissions WHERE actor_id=actor AND request_key=key_v;
  IF FOUND AND prior.kind<>kind_v THEN PERFORM stock_error('P0409','该编号对应另一种入库方式'); END IF;
  IF p_action='inbound.reconcile' THEN
    IF prior.receipt IS NOT NULL THEN RETURN prior.receipt || jsonb_build_object('state','committed'); END IF;
    IF prior.actor_id IS NULL THEN
      INSERT INTO inbound_submissions(actor_id,request_key,kind) VALUES (actor,key_v,kind_v);
      PERFORM stock_audit(p_user,p_request_id,'结束未入库的提交',key_v,NULL,jsonb_build_object('kind',kind_v));
    END IF;
    RETURN jsonb_build_object('state','closed');
  END IF;
  fingerprint := encode(sha256(convert_to(data_v::text,'UTF8')),'hex');
  IF prior.actor_id IS NOT NULL THEN
    IF prior.receipt IS NULL THEN PERFORM stock_error('P0409','该次入库已结束，请重新核对'); END IF;
    IF prior.payload_hash<>fingerprint THEN PERFORM stock_error('P0409','该编号已用于其他入库内容'); END IF;
    RETURN prior.receipt;
  END IF;

  IF kind_v='single' THEN
    result := api_stock(p_action,'{}',data_v,p_user,p_request_id);
  ELSE
    common_v := data_v->'common';
    IF jsonb_typeof(data_v->'units') IS DISTINCT FROM 'array' OR jsonb_array_length(data_v->'units') NOT BETWEEN 1 AND 100 OR
       jsonb_typeof(common_v) IS DISTINCT FROM 'object' OR common_v ? 'quantity' OR
       EXISTS (SELECT FROM jsonb_array_elements(data_v->'units') WHERE value ? 'quantity'
         OR value ? 'modelId' AND value->'modelId' IS DISTINCT FROM common_v->'modelId') THEN
      PERFORM stock_error('P0400','批量入库须使用同一型号，逐台填写');
    END IF;
    -- 两人以不同顺序扫码时，也以固定顺序锁定同一组标识。插入和回执仍保留扫码顺序。
    FOR lock_key IN
      SELECT DISTINCT hashtextextended(code,0) FROM jsonb_array_elements(data_v->'units') x(v)
      CROSS JOIN LATERAL (VALUES ('imei:'||nullif(btrim(v->>'imei1'),'')),('imei:'||nullif(btrim(v->>'imei2'),'')),
        ('serial:'||(common_v->>'modelId')||':'||nullif(upper(btrim(v->>'serialNo')),''))) codes(code)
      WHERE code IS NOT NULL ORDER BY 1
    LOOP PERFORM pg_advisory_xact_lock(lock_key); END LOOP;
    lot := gen_random_uuid();
    FOR row_v IN SELECT value FROM jsonb_array_elements(data_v->'units') LOOP
      uid := stock_insert(common_v||row_v||jsonb_build_object('attributes',
        coalesce(common_v->'attributes','{}')||coalesce(row_v->'attributes','{}')),p_user,jsonb_build_object('lotId',lot));
      ids := ids || to_jsonb(uid);
    END LOOP;
    result := jsonb_build_object('created',jsonb_array_length(ids),'ids',ids,'lotId',lot);
    PERFORM stock_audit(p_user,p_request_id,'批量验收入库',ids->>0,NULL,jsonb_build_object('unitIds',ids,
      'count',jsonb_array_length(ids),'lotId',lot,'inspectionConfirmed',coalesce(common_v->'inspectionConfirmed','false')));
  END IF;
  INSERT INTO inbound_submissions(actor_id,request_key,kind,payload_hash,receipt)
    VALUES(actor,key_v,kind_v,fingerprint,result);
  RETURN result;
EXCEPTION WHEN unique_violation THEN PERFORM stock_error('P0409','串码或提交编号已存在，请核对');
 WHEN foreign_key_violation OR invalid_text_representation OR numeric_value_out_of_range OR check_violation
   OR not_null_violation OR string_data_right_truncation THEN PERFORM stock_error('P0400','入库参数无效或关联记录不存在');
 WHEN deadlock_detected OR serialization_failure OR lock_not_available THEN PERFORM stock_error('P0409','其他员工正在更新设备，请重新核对');
END $$;
REVOKE ALL ON FUNCTION api_inbound_submission(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_inbound_submission(text,jsonb,jsonb,text) TO service_role;
