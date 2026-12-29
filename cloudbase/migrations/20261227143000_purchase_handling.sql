-- 采购后续动作复用原验收、运单和作废事务。回执与业务操作一并提交，仅保存定位和核对必需的信息。
ALTER TABLE public.purchase_submissions DROP CONSTRAINT purchase_submissions_kind_check;
ALTER TABLE public.purchase_submissions ADD CONSTRAINT purchase_submissions_kind_check
  CHECK (kind IN ('create','update','accept','reinspect','bind','receive','void','return','dispute'));

CREATE FUNCTION public.api_purchase_handling(p_action text,p_params jsonb,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid; perms jsonb:=coalesce(p_user->'permissions','[]');
  target uuid:=(p_params->>'id')::uuid; key_v text:=p_data->>'requestKey'; kind_v text;
  prior purchase_submissions; fingerprint text; pid uuid; receipt jsonb; result jsonb;
  file_v uuid; current_order purchase_orders;
BEGIN
  kind_v:=CASE p_action WHEN 'purchase.shipment' THEN 'bind' WHEN 'shipment.receive' THEN 'receive'
    WHEN 'purchase.void' THEN 'void' WHEN 'purchase.reconcile' THEN p_data->>'kind'
    WHEN 'acceptance.resolve' THEN p_data->>'action' END;
  IF actor IS NULL OR nullif(p_user->>'staffNo','') IS NULL OR NOT perms ?| ARRAY['purchase:manage','acceptance:do']
    OR (kind_v='bind' AND NOT perms ? 'purchase:manage') OR (kind_v='void' AND p_user->>'role' IS DISTINCT FROM 'boss')
    OR (kind_v IN ('return','dispute') AND NOT perms ? 'acceptance:do') THEN
    PERFORM stock_error('P0403','无权处理该采购操作');
  END IF;
  IF key_v IS NULL OR key_v !~ '^[A-Za-z0-9_-]{10,80}$' OR kind_v IS NULL
    OR kind_v NOT IN ('bind','receive','void','return','dispute')
    OR (p_action='acceptance.resolve' AND kind_v NOT IN ('return','dispute')) THEN
    PERFORM stock_error('P0400','采购操作编号或类型无效');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('purchase:'||actor::text||':'||key_v,0));
  SELECT * INTO prior FROM purchase_submissions WHERE actor_id=actor AND request_key=key_v;
  IF FOUND AND prior.kind<>kind_v THEN PERFORM stock_error('P0409','核对编号对应其他采购操作'); END IF;
  IF p_action='purchase.reconcile' THEN
    IF prior.receipt IS NOT NULL THEN RETURN prior.receipt||jsonb_build_object('state','committed'); END IF;
    IF prior.actor_id IS NULL THEN
      INSERT INTO purchase_submissions(actor_id,request_key,kind) VALUES(actor,key_v,kind_v);
      PERFORM stock_audit(p_user,p_request_id,'结束未写入的采购提交',key_v,NULL,jsonb_build_object('kind',kind_v));
    END IF;
    RETURN jsonb_build_object('state','closed');
  END IF;
  fingerprint:=encode(sha256(convert_to(jsonb_build_array(p_action,target,p_data-'requestKey')::text,'UTF8')),'hex');
  IF prior.actor_id IS NOT NULL THEN
    IF prior.receipt IS NULL THEN PERFORM stock_error('P0409','原操作已结束，请重新核对'); END IF;
    IF prior.payload_hash<>fingerprint THEN PERFORM stock_error('P0409','该编号已用于其他采购内容'); END IF;
    RETURN prior.receipt;
  END IF;

  CASE p_action
  WHEN 'shipment.receive' THEN SELECT purchase_id INTO pid FROM shipments WHERE id=target;
  WHEN 'acceptance.resolve' THEN
    SELECT b.purchase_id INTO pid FROM acceptance_items a JOIN acceptance_batches b ON b.id=a.batch_id WHERE a.id=target;
  ELSE pid:=target;
  END CASE;
  SELECT * INTO current_order FROM purchase_orders WHERE id=pid FOR UPDATE;
  IF NOT FOUND OR current_order.status='voided' THEN PERFORM stock_error('P0404','采购单不存在或已删除'); END IF;
  IF current_order.revision IS DISTINCT FROM (p_data->>'version')::bigint THEN
    PERFORM stock_error('P0409','采购单已有变化，请核对最新进度');
  END IF;
  IF kind_v='receive' THEN
    IF EXISTS(SELECT FROM shipments WHERE id=target AND status='signed') THEN
      PERFORM stock_error('P0409','该运单已签收，不能覆盖原登记');
    END IF;
    IF nullif(p_data->>'note','') IS NOT NULL AND NOT stock_can(p_user,'internalNote') THEN
      PERFORM stock_error('P0403','无权填写签收备注');
    END IF;
    IF p_data ? 'receiptFileId' THEN
      file_v:=(p_data->>'receiptFileId')::uuid;
      PERFORM 1 FROM files WHERE id=file_v AND owner_id=actor AND scope='internal' AND upload_purpose='acceptance_receipt'
        AND mime LIKE 'image/%' FOR UPDATE;
      IF NOT FOUND THEN PERFORM stock_error('P0403','请使用本人上传的收货凭证'); END IF;
      IF EXISTS(SELECT FROM shipments WHERE receipt_file_id=file_v) THEN
        PERFORM stock_error('P0409','凭证已用于其他运单，请核对');
      END IF;
    END IF;
  END IF;
  IF p_action='acceptance.resolve' THEN
    result:=api_acceptance_action(p_action,p_params,p_data-'requestKey',p_user,p_request_id);
  ELSE
    result:=api_procurement(p_action,p_params,p_data-'requestKey',p_user,p_request_id);
  END IF;
  -- 只返回原结果的非敏感字段，即使后来删除单据也可查证，不附运单号、备注、附件和采购价。
  receipt:=jsonb_build_object('poId',pid,'kind',kind_v) || CASE kind_v
    WHEN 'bind' THEN jsonb_build_object('id',result->'id')
    WHEN 'receive' THEN jsonb_build_object('shipmentId',target,'received',result->'received','purchaseStatus',result->'purchaseStatus')
    WHEN 'void' THEN jsonb_build_object('id',pid,'deleted',result->'deleted')
    ELSE jsonb_build_object('itemId',target,'resolved',result->'resolved','purchaseStatus',result->'purchaseStatus') END;
  INSERT INTO purchase_submissions(actor_id,request_key,kind,payload_hash,receipt)
    VALUES(actor,key_v,kind_v,fingerprint,receipt);
  RETURN receipt;
EXCEPTION
  WHEN invalid_text_representation OR numeric_value_out_of_range OR string_data_right_truncation THEN
    PERFORM stock_error('P0400','运单或验收资料无效');
  WHEN unique_violation OR deadlock_detected OR serialization_failure OR lock_not_available THEN
    PERFORM stock_error('P0409','其他员工正在操作，请核对最新进度');
END $$;
REVOKE ALL ON FUNCTION public.api_purchase_handling(text,jsonb,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_purchase_handling(text,jsonb,jsonb,jsonb,text) TO service_role;
