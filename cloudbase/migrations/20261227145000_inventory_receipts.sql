-- 回执不保存价格、串码、附件或备注。写入与核对共用同一把事务锁，按员工隔离。
CREATE TABLE public.unit_submissions (
  actor_id uuid NOT NULL REFERENCES public.users(id),
  request_key varchar(80) NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{10,80}$'),
  operation text NOT NULL CHECK (operation IN ('price','edit','saveAlbum','recheck','restock','withdrawal',
    'soldArchive','void','flags','flags.batch')),
  payload_hash text, receipt jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((payload_hash IS NULL) = (receipt IS NULL)),
  PRIMARY KEY(actor_id, request_key)
);
ALTER TABLE public.unit_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.unit_submissions FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.unit_submissions TO service_role;

CREATE FUNCTION public.api_unit_submission(p_action text,p_params jsonb,p_data jsonb,p_key text,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid;
  perms jsonb:=coalesce(p_user->'permissions','[]');
  target uuid:=(p_params->>'id')::uuid;
  checking boolean:=p_action='units.reconcile';
  kind text:=CASE WHEN checking THEN p_data->>'operation' WHEN left(p_action,6)='units.' THEN substr(p_action,7) END;
  prior unit_submissions; fingerprint text; result jsonb; response jsonb;
BEGIN
  IF actor IS NULL OR nullif(p_user->>'staffNo','') IS NULL OR NOT perms ? 'inventory:view' THEN
    PERFORM stock_error('P0403','没有库存查看权限');
  END IF;
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{10,80}$' OR kind IS NULL OR kind NOT IN
    ('price','edit','saveAlbum','recheck','restock','withdrawal','soldArchive','void','flags','flags.batch') THEN
    PERFORM stock_error('P0400','库存操作类型或核对编号无效');
  END IF;
  IF NOT checking THEN
    IF (kind='price' AND (NOT perms ? 'price:edit'
        OR (p_data ? 'wholesale' AND NOT coalesce(p_user->'visibleFields' ? 'wholesalePrice',false))
        OR (p_data ? 'agentBase' AND coalesce(p_user->>'role','') NOT IN ('boss','manager','purchaser'))))
      OR (kind='edit' AND NOT perms ?| ARRAY['inbound:do','price:edit'])
      OR (kind IN ('saveAlbum','restock') AND NOT perms ? 'inbound:do')
      OR (kind='recheck' AND NOT perms ? 'acceptance:do')
      OR (kind IN ('flags','flags.batch') AND NOT perms ? 'share:do')
      OR (kind IN ('withdrawal','soldArchive','void') AND p_user->>'role' IS DISTINCT FROM 'boss') THEN
      PERFORM stock_error('P0403','没有相应库存操作权限');
    END IF;
    IF (kind='flags.batch') IS DISTINCT FROM (target IS NULL)
      OR (kind IN ('flags','flags.batch') AND nullif(p_data->'expected','null'::jsonb) IS NULL) THEN
      PERFORM stock_error('P0400','请核对所选设备和展示范围');
    END IF;
    PERFORM stock_text(p_data->'reason','操作原因',500);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('unit-action:'||actor::text||':'||p_key,0));
  SELECT * INTO prior FROM unit_submissions WHERE actor_id=actor AND request_key=p_key;
  IF FOUND AND prior.operation<>kind THEN PERFORM stock_error('P0409','核对编号对应另一项库存操作'); END IF;
  IF checking THEN
    IF prior.receipt IS NOT NULL THEN RETURN prior.receipt; END IF;
    IF prior.actor_id IS NULL THEN
      INSERT INTO unit_submissions(actor_id,request_key,operation) VALUES(actor,p_key,kind);
      PERFORM stock_audit(p_user,p_request_id,'结束未写入的库存提交',p_key,NULL,jsonb_build_object('operation',kind));
    END IF;
    RETURN jsonb_build_object('state','closed','operation',kind);
  END IF;
  fingerprint:=encode(sha256(convert_to(jsonb_build_array(kind,target,p_data)::text,'UTF8')),'hex');
  IF prior.actor_id IS NOT NULL THEN
    IF prior.receipt IS NULL THEN PERFORM stock_error('P0409','原库存提交已结束，请重新核对'); END IF;
    IF prior.payload_hash<>fingerprint THEN PERFORM stock_error('P0409','原编号已用于其他内容'); END IF;
    RETURN prior.receipt;
  END IF;
  result:=CASE kind
    WHEN 'saveAlbum' THEN api_stock_album(target,p_data,p_user,p_request_id)
    WHEN 'edit' THEN api_stock_unit_edit(target,p_data,p_user,p_request_id)
    WHEN 'soldArchive' THEN api_sold_archive(target,p_data,p_user,p_request_id)
    WHEN 'withdrawal' THEN api_stock_withdrawal(target,p_data,p_user,p_request_id)
    WHEN 'restock' THEN api_stock_restock(target,p_data,p_user,p_request_id)
    WHEN 'flags' THEN api_stock_visibility(target,p_data,p_user,p_request_id)
    WHEN 'flags.batch' THEN api_stock_visibility(NULL,p_data,p_user,p_request_id)
    ELSE api_stock(p_action,p_params,p_data,p_user,p_request_id)
  END;
  response:=jsonb_build_object('state','committed','operation',kind) ||
    CASE WHEN kind='flags.batch' THEN jsonb_build_object('updated',result->'updated','shareAgent',result->'shareAgent')
         ELSE jsonb_build_object('id',target) END;
  INSERT INTO unit_submissions(actor_id,request_key,operation,payload_hash,receipt)
    VALUES(actor,p_key,kind,fingerprint,response);
  RETURN response;
END $$;
REVOKE ALL ON FUNCTION public.api_unit_submission(text,jsonb,jsonb,text,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_unit_submission(text,jsonb,jsonb,text,jsonb,text) TO service_role;
