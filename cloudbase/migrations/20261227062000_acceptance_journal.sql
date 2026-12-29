-- 保存初验时的事实和逐次处置，不拿旧单上已被替换过的处理说明猜测原始原因。
ALTER TABLE public.acceptance_batches ADD COLUMN partial_reason varchar(500);
ALTER TABLE public.acceptance_items ADD COLUMN initial_issue varchar(500);
UPDATE public.acceptance_items SET initial_issue=reason WHERE result='fail' AND resolution='none';
CREATE TABLE public.acceptance_decisions (
  item_id uuid NOT NULL REFERENCES public.acceptance_items(id),
  action text NOT NULL CHECK (action IN ('return','dispute','reinspect')),
  operator_id uuid NOT NULL REFERENCES public.users(id),
  reason varchar(500) NOT NULL, created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(item_id,action)
);
ALTER TABLE public.acceptance_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.acceptance_decisions FROM PUBLIC,anon,authenticated,service_role;
GRANT INSERT,SELECT ON public.acceptance_decisions TO service_role;
CREATE INDEX acceptance_pending_serial ON public.acceptance_items(model_id,serial_no)
  WHERE serial_no IS NOT NULL AND result='fail' AND unit_id IS NULL AND resolution IN ('none','dispute');
CREATE INDEX acceptance_pending_imei ON public.acceptance_items(imei1)
  WHERE imei1 IS NOT NULL AND result='fail' AND unit_id IS NULL AND resolution IN ('none','dispute');
CREATE INDEX acceptance_pending_imei2 ON public.acceptance_items(imei2)
  WHERE imei2 IS NOT NULL AND result='fail' AND unit_id IS NULL AND resolution IN ('none','dispute');

-- 验收失败也会占用串码。序列号按型号排重，与入库、外部维修按相同顺序串行。
CREATE FUNCTION public.stock_reserve_exception() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE code text;
BEGIN
  IF NEW.result<>'fail' THEN RETURN NEW; END IF;
  NEW.initial_issue:=NEW.reason;
  IF NEW.serial_no IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('serial:'||NEW.model_id||':'||NEW.serial_no,0));
    IF EXISTS(SELECT FROM units WHERE model_id=NEW.model_id AND serial_no=NEW.serial_no)
      OR EXISTS(SELECT FROM acceptance_items i JOIN acceptance_batches b ON b.id=i.batch_id
          JOIN purchase_orders p ON p.id=b.purchase_id WHERE i.model_id=NEW.model_id AND i.serial_no=NEW.serial_no
          AND i.result='fail' AND i.resolution IN ('none','dispute') AND i.unit_id IS NULL AND p.status<>'voided') THEN
      PERFORM stock_error('P0409','同型号序列号已入库或在处理异常');
    END IF;
  END IF;
  FOR code IN SELECT value FROM unnest(ARRAY[NEW.serial_no::text,NEW.imei1::text,NEW.imei2::text]) value
      WHERE value IS NOT NULL ORDER BY value LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('imei:'||code,0));
    IF EXISTS(SELECT FROM repair_external_slots WHERE identifier=code) THEN
      PERFORM stock_error('P0409','串码正在外部维修中，不能重复接收');
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER reserve_exception BEFORE INSERT ON public.acceptance_items
  FOR EACH ROW EXECUTE FUNCTION stock_reserve_exception();

CREATE FUNCTION public.stock_serial_against_repair() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.serial_no IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('imei:'||NEW.serial_no,0));
    IF EXISTS(SELECT FROM repair_external_slots WHERE identifier=NEW.serial_no) THEN
      PERFORM stock_error('P0409','串码正在外部维修中，不能重复接收');
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_external_serial BEFORE INSERT ON public.units FOR EACH ROW EXECUTE FUNCTION stock_serial_against_repair();

CREATE FUNCTION public.repair_against_receiving() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('imei:'||NEW.identifier,0));
  IF EXISTS(SELECT FROM units WHERE serial_no=NEW.identifier AND status NOT IN ('sold','returned')) THEN
    PERFORM stock_error('P0409','序列号已关联门店库存，请从库存档案发起');
  END IF;
  IF EXISTS(SELECT FROM acceptance_items i JOIN acceptance_batches b ON b.id=i.batch_id JOIN purchase_orders p ON p.id=b.purchase_id
      WHERE i.result='fail' AND i.resolution IN ('none','dispute') AND i.unit_id IS NULL AND p.status<>'voided'
        AND NEW.identifier IN (i.imei1,i.imei2,i.serial_no)) THEN
    PERFORM stock_error('P0409','该串码有待处理的验收异常');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER repair_against_receiving BEFORE INSERT ON public.repair_external_slots
  FOR EACH ROW EXECUTE FUNCTION repair_against_receiving();

CREATE FUNCTION public.api_acceptance_action(p_action text,p_params jsonb,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  outcome jsonb; actor uuid:=(p_user->>'id')::uuid;
  key_v text:=p_data->>'requestKey'; pid uuid; ident jsonb; item jsonb; mid text;
  n int; i int; current_state text;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ? 'acceptance:do',false) THEN
    PERFORM stock_error('P0403','无权限验收设备');
  END IF;
  IF p_action NOT IN ('acceptance.submit','acceptance.resolve') THEN PERFORM stock_error('P0400','验收操作无效'); END IF;
  IF NOT (p_user->'permissions' ?& ARRAY['share:do','inventory:view']) AND EXISTS (
    SELECT FROM jsonb_array_elements(CASE WHEN p_action='acceptance.submit' THEN p_data->'items'
      ELSE jsonb_build_array(p_data->'unit') END) x(unit)
      WHERE unit->'flags'->>'showInShop'='true' OR unit->'flags'->>'sharePeer'='true' OR unit->'flags'->>'shareAgent'='true'
  ) THEN PERFORM stock_error('P0403','无权限开启对外展示'); END IF;
  -- 一致的订单锁次序。回执优先于版本检查，核对已完成的提交不再写历史。
  IF key_v IS NOT NULL AND (p_action='acceptance.submit' OR p_data->>'action'='reinspect') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('purchase:'||actor::text||':'||key_v,0));
    IF EXISTS(SELECT FROM purchase_submissions WHERE actor_id=actor AND request_key=key_v) THEN
      RETURN api_procurement(p_action,p_params,p_data,p_user,p_request_id);
    END IF;
  END IF;
  IF p_action='acceptance.submit' THEN
    pid:=(p_params->>'id')::uuid;
    PERFORM 1 FROM purchase_orders WHERE id=pid FOR UPDATE;
    IF NOT FOUND THEN PERFORM stock_error('P0404','采购单不存在'); END IF;
    SELECT sum(quantity-received_count)::int INTO n FROM purchase_lines WHERE purchase_id=pid;
    FOR item,i IN SELECT value,ordinality::int FROM jsonb_array_elements(p_data->'items') WITH ORDINALITY LOOP
      SELECT model_id INTO mid FROM purchase_lines WHERE purchase_id=pid AND id=(item->>'lineId')::uuid;
      IF NOT FOUND OR mid IS DISTINCT FROM item->>'modelId' THEN
        PERFORM stock_error('P0400','第 '||i||' 台与采购型号不符，实机差异请记在异常说明');
      END IF;
      BEGIN
        ident:=stock_identity(item,stock_unit_mode(mid));
      EXCEPTION WHEN SQLSTATE 'P0400' THEN PERFORM stock_error('P0400','第 '||i||' 台，'||SQLERRM); END;
      IF item->>'result'='pass' AND EXISTS(SELECT FROM tac_mappings WHERE tac=left(ident->>'imei2',8) AND model_id<>mid) THEN
        PERFORM stock_error('P0400','第 '||i||' 台的副卡串码与所选型号不符');
      END IF;
    END LOOP;
  ELSE
    SELECT b.purchase_id INTO pid FROM acceptance_items a JOIN acceptance_batches b ON b.id=a.batch_id WHERE a.id=(p_params->>'id')::uuid;
    PERFORM 1 FROM purchase_orders WHERE id=pid FOR UPDATE;
    SELECT resolution INTO current_state FROM acceptance_items a WHERE a.id=(p_params->>'id')::uuid;
    IF current_state='dispute' AND p_data->>'action'='dispute' THEN PERFORM stock_error('P0409','该异常已登记争议'); END IF;
    IF p_data->>'action'='reinspect' AND EXISTS(
        SELECT FROM acceptance_items a JOIN tac_mappings t ON t.tac=left(a.imei2,8)
        WHERE a.id=(p_params->>'id')::uuid AND t.model_id<>a.model_id) THEN
      PERFORM stock_error('P0400','原副卡串码与型号不符，请核实后处理');
    END IF;
  END IF;
  outcome:=api_procurement(p_action,p_params,p_data,p_user,p_request_id);
  IF p_action='acceptance.submit' THEN
    IF jsonb_array_length(p_data->'items')<n THEN
      UPDATE acceptance_batches SET partial_reason=stock_text(p_data->'partialReason','分批验收原因',500)
        WHERE id=(outcome->>'batchId')::uuid AND operator_id=actor AND partial_reason IS NULL;
    END IF;
  ELSE
    INSERT INTO acceptance_decisions(item_id,action,operator_id,reason)
      VALUES((p_params->>'id')::uuid,p_data->>'action',actor,stock_text(p_data->'reason','异常处理原因',500));
  END IF;
  RETURN outcome;
EXCEPTION
  WHEN invalid_text_representation OR string_data_right_truncation THEN PERFORM stock_error('P0400','验收信息无效');
  WHEN deadlock_detected OR serialization_failure OR lock_not_available OR unique_violation THEN
    PERFORM stock_error('P0409','已有同事处理，请刷新后核对');
END $$;

-- 查询不附原始模板和文件。记录按每批实收顺序展示，复验成功后仍可找到原来异常。
CREATE FUNCTION public.api_acceptance_journal(p_params jsonb,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  perms jsonb:=coalesce(p_user->'permissions','[]'); target uuid:=(p_params->>'id')::uuid; response jsonb; rev bigint;
  show_codes boolean:=stock_can(p_user,'fullImei'); notes boolean:=stock_can(p_user,'internalNote');
  kind text:=coalesce(p_data->>'kind','all'); keyword text:=lower(coalesce(p_data->>'keyword',''));
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT perms ?| ARRAY['purchase:manage','acceptance:do'] THEN
    PERFORM stock_error('P0403','无权限查阅验收记录');
  END IF;
  SELECT revision INTO rev FROM purchase_orders WHERE id=target AND status<>'voided';
  IF NOT FOUND THEN PERFORM stock_error('P0404','采购单不存在或已删除'); END IF;
  WITH batch AS (
    SELECT id,created_at,operator_id,result->'itemIds' item_ids,partial_reason
      FROM acceptance_batches WHERE purchase_id=target
  ), records AS MATERIALIZED (
    SELECT a.id,a.batch_id,a.purchase_line_id,a.imei1,a.imei2,a.serial_no,a.no_serial_reason,a.unit_id,a.result,
      a.model_id,a.resolution,a.initial_issue,a.attributes->>'_observedModel' observed,m.name,
      b.created_at,b.operator_id,b.partial_reason,
      coalesce((SELECT ordinal FROM jsonb_array_elements_text(b.item_ids) WITH ORDINALITY r(item_id,ordinal)
        WHERE item_id=a.id::text),0) position,
      (a.result='fail' AND a.resolution IN ('none','dispute')) pending
    FROM batch b JOIN acceptance_items a ON a.batch_id=b.id JOIN models m ON m.id=a.model_id
    WHERE keyword='' OR strpos(lower(m.name),keyword)>0
      OR show_codes AND (strpos(lower(coalesce(a.serial_no,'')),keyword)>0 OR strpos(a.imei1,keyword)>0 OR strpos(a.imei2,keyword)>0)
      OR NOT show_codes AND (keyword=right(a.imei1,4) OR keyword=right(a.imei2,4)
        OR length(a.serial_no)>=6 AND keyword=lower(right(a.serial_no,3)))
  ), filtered AS (
    SELECT * FROM records WHERE CASE kind
      WHEN 'todo' THEN pending WHEN 'pass' THEN result='pass' OR resolution='reinspected'
      WHEN 'returned' THEN resolution='returned' WHEN 'issues' THEN result='fail' ELSE true END
  ), windowed AS (
    SELECT * FROM filtered ORDER BY created_at DESC,batch_id,position,id
      LIMIT (p_params->>'limit')::int OFFSET (p_params->>'offset')::int
  )
  SELECT jsonb_build_object('version',rev,'total',(SELECT count(*) FROM filtered),
    'counts',(SELECT jsonb_build_object('all',count(*),'pass',count(*) FILTER(WHERE result='pass' OR resolution='reinspected'),
      'todo',count(*) FILTER(WHERE pending),'issues',count(*) FILTER(WHERE result='fail'),
      'returned',count(*) FILTER(WHERE resolution='returned')) FROM records),
    'page',p_params->'page','pageSize',p_params->'pageSize',
    'list',coalesce(jsonb_agg(
      jsonb_build_object('id',id,'batchId',batch_id,'lineId',purchase_line_id,'position',position,'modelId',model_id,
        'modelName',name,'result',result,'resolution',resolution,'pending',pending,'createdAt',created_at,
        'operator',stock_operator(operator_id),'identifierMode',stock_unit_mode(model_id),'partial',partial_reason IS NOT NULL,
        'imeiMasked',CASE WHEN imei1 IS NOT NULL THEN left(imei1,2)||'****'||right(imei1,4) END,'serialMasked',stock_mask_serial(serial_no))
      || CASE WHEN show_codes THEN jsonb_build_object('imei1',imei1,'imei2',imei2,'serialNo',serial_no) ELSE '{}' END
      || CASE WHEN notes THEN jsonb_build_object('reason',initial_issue,'observedModel',observed,'partialReason',partial_reason,'noSerialReason',no_serial_reason) ELSE '{}' END
      || CASE WHEN perms ? 'inventory:view' AND unit_id IS NOT NULL THEN jsonb_build_object('unitId',unit_id) ELSE '{}' END
      ORDER BY created_at DESC,batch_id,position,id),'[]')) INTO response FROM windowed;
  RETURN response;
END $$;

-- 单条记录再取证据。原始异常凭证与通过验收的入库凭证分开，签名前仍经附件归属鉴权。
CREATE FUNCTION public.api_acceptance_evidence(p_id uuid,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  notes boolean:=stock_can(p_user,'internalNote'); target acceptance_items; rev bigint; history jsonb; media jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions','[]') ?| ARRAY['purchase:manage','acceptance:do'] THEN
    PERFORM stock_error('P0403','无权限查阅验收记录');
  END IF;
  SELECT * INTO target FROM acceptance_items WHERE id=p_id;
  SELECT o.revision INTO rev FROM purchase_orders o JOIN acceptance_batches b ON b.purchase_id=o.id
    WHERE b.id=target.batch_id AND o.status<>'voided';
  IF NOT FOUND THEN PERFORM stock_error('P0404','验收记录不存在或已删除'); END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('action',action,'at',created_at,'operator',stock_operator(operator_id))
    ||CASE WHEN notes THEN jsonb_build_object('reason',reason) ELSE '{}' END ORDER BY created_at,action),'[]')
    INTO history FROM acceptance_decisions WHERE item_id=p_id;
  IF notes THEN
    WITH links AS (
      SELECT (value->>'fileId')::uuid fid,'initial' src,ordinality idx
        FROM jsonb_array_elements(target.attributes->'_receiptImages') WITH ORDINALITY WHERE target.result='fail'
      UNION ALL
      SELECT u.file_id,'inbound',u.position FROM unit_files u WHERE u.unit_id=target.unit_id AND u.field_key='receiptImages'
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',f.id,'owner_id',f.owner_id,'scope',f.scope,'mime',f.mime,'field_key',src)
      ORDER BY src,idx),'[]') INTO media FROM links JOIN files f ON f.id=fid WHERE f.scope='internal' AND f.mime LIKE 'image/%';
  END IF;
  RETURN jsonb_build_object('version',rev,'history',history,'attached',coalesce(media,'[]'));
END $$;
REVOKE ALL ON FUNCTION stock_reserve_exception(),stock_serial_against_repair(),repair_against_receiving(),
  api_acceptance_action(text,jsonb,jsonb,jsonb,text),api_acceptance_journal(jsonb,jsonb,jsonb),
  api_acceptance_evidence(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stock_reserve_exception(),stock_serial_against_repair(),repair_against_receiving(),
  api_acceptance_action(text,jsonb,jsonb,jsonb,text),api_acceptance_journal(jsonb,jsonb,jsonb),
  api_acceptance_evidence(uuid,jsonb) TO service_role;
