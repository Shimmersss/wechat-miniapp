-- 按实物包裹核对到店。一张采购单可以分箱，同一运单号在不同承运商下也可能重复。
CREATE INDEX shipments_tracking_lookup ON public.shipments(lower(tracking_no));
CREATE INDEX shipments_proof_lookup ON public.shipments(receipt_file_id) WHERE receipt_file_id IS NOT NULL;
ALTER TABLE public.purchase_submissions DROP CONSTRAINT purchase_submissions_kind_check;
ALTER TABLE public.purchase_submissions ADD CONSTRAINT purchase_submissions_kind_check
  CHECK (kind IN ('create','update','accept','reinspect','bind','receive','void','return','dispute','batchReceive'));

CREATE FUNCTION public.stock_shipment_plan(items jsonb, actor uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
WITH wanted AS MATERIALIZED (
  SELECT ordinality::int AS seq, value->>'trackingNo' AS code, value->>'carrier' AS selected
  FROM jsonb_array_elements(items) WITH ORDINALITY
), matched AS MATERIALIZED (
  SELECT w.seq, s.id AS sid, s.carrier, s.tracking_no, s.status AS state, s.signed_at,
    o.id AS pid, o.no, o.revision, o.quantity, o.expected_at
  FROM wanted w JOIN shipments s ON lower(s.tracking_no)=lower(w.code)
    JOIN purchase_orders o ON o.id=s.purchase_id AND o.status<>'voided'
), choices AS (
  SELECT seq, count(*) AS n, jsonb_agg(jsonb_build_object('carrier',carrier,'poNo',no,
    'signed',state='signed') ORDER BY carrier) AS options FROM matched GROUP BY seq
), picked AS (
  SELECT w.code, w.selected, c.n, c.options, m.*, w.seq AS position,
    min(w.seq) OVER (PARTITION BY m.sid) first_seen
  FROM wanted w LEFT JOIN choices c ON c.seq=w.seq LEFT JOIN matched m
    ON m.seq=w.seq AND (m.carrier=w.selected OR (w.selected IS NULL AND c.n=1))
), resolved AS (
  SELECT *, CASE
    WHEN sid IS NULL AND n>0 THEN 'choose'
    WHEN sid IS NULL THEN 'missing'
    WHEN first_seen<>position THEN 'duplicate'
    WHEN state='signed' THEN 'signed'
    WHEN state='in_transit' THEN 'ready'
    ELSE 'unavailable' END AS mark
  FROM picked
), cards AS (
  SELECT position,pid,mark, jsonb_build_object('position',position,'trackingNo',coalesce(tracking_no,code),'state',mark)
    || CASE WHEN n>1 OR mark='choose' THEN jsonb_build_object('options',options) ELSE '{}' END
    || CASE WHEN mark='duplicate' THEN jsonb_build_object('first',first_seen) ELSE '{}' END
    || CASE WHEN sid IS NOT NULL THEN jsonb_build_object(
      'id',sid,'carrier',carrier,'poId',pid,'poNo',no,'version',revision,'expectedAt',expected_at,'qty',quantity,
      'model',(SELECT m.name FROM purchase_lines l JOIN models m ON m.id=l.model_id
        WHERE l.purchase_id=pid ORDER BY l.line_no,l.id LIMIT 1)) ELSE '{}' END
    || CASE WHEN mark='signed' THEN jsonb_build_object('signedAt',signed_at) ELSE '{}' END AS card
  FROM resolved
), summary AS (
  SELECT count(*)::int total, count(*) FILTER (WHERE mark='ready')::int ready,
    count(DISTINCT pid) FILTER (WHERE mark='ready')::int orders, jsonb_agg(card ORDER BY position) AS list
  FROM cards
)
SELECT jsonb_build_object('list',list,'total',total,'ready',ready,'orders',orders,'page',1,'pageSize',total,
  'reviewVersion',CASE WHEN total>0 AND ready=total THEN
    encode(sha256(convert_to(jsonb_build_array(actor,list)::text,'UTF8')),'hex') END)
FROM summary
$$;

CREATE FUNCTION public.api_shipment_batch(p_action text,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid; perms jsonb:=coalesce(p_user->'permissions','[]');
  items jsonb:=p_data->'items'; key_v text:=p_data->>'requestKey'; prior purchase_submissions;
  plan jsonb; fingerprint text; entry jsonb; row_v jsonb; result jsonb; proof_count int; locked_proofs int; reason_v text;
BEGIN
  IF actor IS NULL OR nullif(p_user->>'staffNo','') IS NULL OR NOT perms ?| ARRAY['purchase:manage','acceptance:do'] THEN
    PERFORM stock_error('P0403','无权登记签收');
  END IF;
  IF p_action NOT IN ('preview','receive','reconcile') OR p_action IS NULL THEN PERFORM stock_error('P0400','签收操作无效'); END IF;
  IF p_action<>'reconcile' THEN
    IF jsonb_typeof(items) IS DISTINCT FROM 'array' OR jsonb_array_length(items) NOT BETWEEN 1 AND 50
        OR EXISTS(SELECT FROM jsonb_array_elements(items) WHERE coalesce(value->>'trackingNo','') !~ '^[0-9a-zA-Z]{8,40}$'
          OR (value ? 'carrier' AND coalesce(value->>'carrier','') NOT IN ('SF','JD','OTHER'))) THEN
      PERFORM stock_error('P0400','请核对运单号与承运商，一次最多 50 件');
    END IF;
  END IF;
  IF p_action='preview' THEN RETURN stock_shipment_plan(items,actor); END IF;
  IF key_v IS NULL OR key_v !~ '^[A-Za-z0-9_-]{10,80}$' THEN PERFORM stock_error('P0400','核对编号无效'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('purchase:'||actor::text||':'||key_v,0));
  SELECT * INTO prior FROM purchase_submissions WHERE actor_id=actor AND request_key=key_v;
  IF FOUND AND prior.kind<>'batchReceive' THEN PERFORM stock_error('P0409','核对编号对应其他采购操作'); END IF;
  IF p_action='reconcile' THEN
    IF prior.receipt IS NOT NULL THEN RETURN prior.receipt||jsonb_build_object('state','committed'); END IF;
    IF prior.actor_id IS NULL THEN
      INSERT INTO purchase_submissions(actor_id,request_key,kind) VALUES(actor,key_v,'batchReceive');
      PERFORM stock_audit(p_user,p_request_id,'结束未写入的采购提交',key_v,NULL,'{"kind":"batchReceive"}');
    END IF;
    RETURN jsonb_build_object('state','closed');
  END IF;
  fingerprint:=encode(sha256(convert_to((p_data-'requestKey')::text,'UTF8')),'hex');
  IF prior.actor_id IS NOT NULL THEN
    IF prior.receipt IS NULL THEN PERFORM stock_error('P0409','原编号已关闭，请重新核对'); END IF;
    IF prior.payload_hash<>fingerprint THEN PERFORM stock_error('P0409','该编号已用于其他签收内容'); END IF;
    RETURN prior.receipt;
  END IF;
  reason_v:=stock_text(p_data->'reason','签收说明',200);
  IF NOT stock_can(p_user,'internalNote') AND EXISTS(SELECT FROM jsonb_array_elements(items) WHERE nullif(value->>'note','') IS NOT NULL)
    THEN PERFORM stock_error('P0403','无权填写签收备注'); END IF;
  plan:=stock_shipment_plan(items,actor);
  IF plan->>'reviewVersion' IS NULL OR plan->>'reviewVersion' IS DISTINCT FROM p_data->>'reviewVersion' THEN
    PERFORM stock_error('P0409','运单或采购单进度已变，请重新核对');
  END IF;
  -- 先采购单、再运单、再凭证，均按主键排序。锁定后再次读取新快照，防止其他人抢先签收或作废。
  PERFORM 1 FROM purchase_orders WHERE id IN (SELECT (value->>'poId')::uuid FROM jsonb_array_elements(plan->'list')) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM shipments WHERE id IN (SELECT (value->>'id')::uuid FROM jsonb_array_elements(plan->'list')) ORDER BY id FOR UPDATE;
  IF stock_shipment_plan(items,actor)->>'reviewVersion' IS DISTINCT FROM plan->>'reviewVersion' THEN
    PERFORM stock_error('P0409','签收进度已变，请重新核对');
  END IF;
  SELECT count(*) INTO proof_count FROM jsonb_array_elements(items) WHERE value ? 'receiptFileId';
  IF proof_count>0 THEN
    PERFORM 1 FROM files WHERE id IN (SELECT (value->>'receiptFileId')::uuid FROM jsonb_array_elements(items))
      AND owner_id=actor AND scope='internal' AND upload_purpose='acceptance_receipt' AND mime LIKE 'image/%' ORDER BY id FOR UPDATE;
    GET DIAGNOSTICS locked_proofs=ROW_COUNT;
    IF proof_count<>locked_proofs THEN
      PERFORM stock_error('P0403','请为每件包裹使用不同的本人收货凭证');
    END IF;
    IF EXISTS(SELECT FROM shipments WHERE receipt_file_id IN (SELECT (value->>'receiptFileId')::uuid FROM jsonb_array_elements(items))) THEN
      PERFORM stock_error('P0409','有凭证已用于其他运单，请重新核对');
    END IF;
  END IF;
  FOR row_v IN SELECT value FROM jsonb_array_elements(plan->'list') LOOP
    entry:=items->((row_v->>'position')::int-1);
    -- 共用人工签收的判权、图片校验、采购状态和逐单审计。任一失败整批撤销。
    result:=api_procurement('shipment.receive',jsonb_build_object('id',row_v->'id'),
      jsonb_strip_nulls(jsonb_build_object('reason',reason_v,'note',entry->'note','receiptFileId',entry->'receiptFileId')),
      p_user,p_request_id);
    IF result->>'received' IS DISTINCT FROM 'true' OR result ? 'alreadySigned' THEN
      PERFORM stock_error('P0409','已有包裹被签收，请重新核对');
    END IF;
  END LOOP;
  WITH grouped AS (
    SELECT value->>'poId' po_id,value->>'poNo' po_no,count(*) qty,min(ordinality) pos
    FROM jsonb_array_elements(plan->'list') WITH ORDINALITY GROUP BY 1,2
  )
  SELECT jsonb_build_object('kind','batchReceive','signed',plan->'total','proofs',proof_count,
    'orders',jsonb_agg(jsonb_build_object('poId',po_id,'no',po_no,'signed',qty) ORDER BY pos)) INTO result FROM grouped;
  INSERT INTO purchase_submissions(actor_id,request_key,kind,payload_hash,receipt)
    VALUES(actor,key_v,'batchReceive',fingerprint,result);
  RETURN result;
EXCEPTION
  WHEN invalid_text_representation OR numeric_value_out_of_range OR string_data_right_truncation THEN
    PERFORM stock_error('P0400','签收资料无效');
  WHEN unique_violation OR deadlock_detected OR serialization_failure OR lock_not_available THEN
    PERFORM stock_error('P0409','其他员工正在操作，请核对最新进度');
END $$;

REVOKE ALL ON FUNCTION public.stock_shipment_plan(jsonb,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.stock_shipment_plan(jsonb,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.api_shipment_batch(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_shipment_batch(text,jsonb,jsonb,text) TO service_role;
