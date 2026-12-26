-- 正在进行的盘点按开单清单展示，结盘后只根据固定的结果分类。当前设备状态用于查看去向。
CREATE FUNCTION public.stocktake_progress(s stocktake_sessions,u jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  WITH live AS (
    SELECT i.scanned_at,i.scanned_by,i.unit_id,un.status,
      (i.scanned_at IS NULL AND NOT s.scope->'statuses' ? un.status) moved
    FROM stocktake_session_units i JOIN units un ON un.id=i.unit_id WHERE i.session_id=s.id
  ), scanned AS (
    SELECT scanned_by,count(*) n FROM live WHERE scanned_by IS NOT NULL GROUP BY scanned_by
  )
  SELECT jsonb_build_object('id',s.id,'sessionId',s.id,'reportId',s.stocktake_id,
      'status',s.status,'revision',s.revision,'scope',s.scope,'createdAt',s.created_at,
      'closedAt',s.closed_at,'operator',stock_operator(s.operator_id),'closer',stock_operator(s.closed_by),
      'expectedCount',count(*),'scannedCount',count(scanned_at),'changedCount',count(*) FILTER (WHERE moved),
      'pendingCount',count(*) FILTER (WHERE scanned_at IS NULL AND NOT moved),
      'version',md5(s.revision::text||':'||coalesce(string_agg(unit_id::text||':'||status,',' ORDER BY unit_id) FILTER (WHERE moved),'')),
      'extraCount',(SELECT count(*) FROM stocktake_extras WHERE session_id=s.id),
      'undoCount',(SELECT count(*) FROM stocktake_corrections WHERE session_id=s.id),
      'contributors',coalesce((SELECT jsonb_agg(jsonb_build_object('name',stock_operator(scanned_by),'count',n) ORDER BY n DESC,scanned_by)
        FROM scanned),'[]'))
      || CASE WHEN stock_can(u,'internalNote') THEN jsonb_build_object('note',s.note,'cancelReason',s.cancel_reason) ELSE '{}' END
    FROM live
$$;

CREATE FUNCTION public.api_stocktake_items(p_report boolean,p_params jsonb,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  target uuid:=(p_params->>'id')::uuid; sid uuid; s stocktake_sessions; t stocktakes;
  skip_n int:=(p_params->>'offset')::int; take_n int:=(p_params->>'limit')::int;
  bucket text:=p_data->>'state'; word text:=lower(coalesce(p_data->>'keyword',''));
  see_notes boolean:=stock_can(p_user,'internalNote'); see_codes boolean:=stock_can(p_user,'fullImei');
  manager boolean:=p_user->>'role' IN ('boss','manager');
  header jsonb; answer jsonb;
BEGIN
  PERFORM stocktake_require(p_user);
  IF p_report THEN
    SELECT * INTO t FROM stocktakes WHERE id=target;
    IF NOT FOUND THEN PERFORM stock_error('P0404','盘点结果不存在'); END IF;
    SELECT * INTO s FROM stocktake_sessions WHERE id=t.session_id;
    header:=stocktake_outcome(t)||jsonb_build_object('operator',stock_operator(coalesce(s.operator_id,t.operator_id)),
      'closer',stock_operator(t.operator_id),'version',(SELECT count(*)::text FROM stocktake_resolutions WHERE stocktake_id=t.id))
      || CASE WHEN see_notes THEN jsonb_build_object('note',t.scope->>'note') ELSE '{}' END;
  ELSE
    SELECT * INTO s FROM stocktake_sessions WHERE id=target;
    IF NOT FOUND THEN PERFORM stock_error('P0404','盘点单不存在'); END IF;
    header:=stocktake_progress(s,p_user);
    sid:=target;
  END IF;
  IF p_data->>'version' IS NOT NULL AND p_data->>'version'<>header->>'version' THEN
    PERFORM stock_error('P0409','盘点进度已有变化，请从最新清单继续');
  END IF;
  WITH items(kind,ref,uid,scan_id,raw_code,scanned_at,scanned_by,memo,from_status,to_status,ord,corrected_by,corrected_at) AS (
    SELECT CASE WHEN i.scanned_at IS NOT NULL THEN 'scanned'
             WHEN s.scope->'statuses' ? u.status THEN 'pending' ELSE 'changed' END,
      i.unit_id::text,i.unit_id,i.scan_id,i.scanned_code,i.scanned_at,i.scanned_by,NULL::text,
      i.start_status,u.status,NULL::bigint,NULL::uuid,NULL::timestamptz
    FROM stocktake_session_units i JOIN units u ON u.id=i.unit_id
    WHERE i.session_id=sid AND bucket IN ('scanned','pending','changed')
    UNION ALL
    SELECT 'extra',e.id::text,e.unit_id,e.id,e.code,e.scanned_at,e.scanned_by,e.reason,NULL,e.unit_status,NULL,NULL,NULL
    FROM stocktake_extras e WHERE e.session_id=sid AND bucket='extra'
    UNION ALL
    SELECT 'undone',c.scan_id::text,c.unit_id,c.scan_id,c.scanned_code,c.scanned_at,c.scanned_by,
      CASE WHEN see_notes THEN c.reason END,NULL,NULL,NULL,c.operator_id,c.created_at
    FROM stocktake_corrections c WHERE c.session_id=sid AND bucket='undone'
    UNION ALL
    SELECT 'scanned',z.id,z.id::uuid,NULL,NULL,i.scanned_at,i.scanned_by,NULL,i.start_status,NULL,z.n,NULL,NULL
    FROM jsonb_array_elements_text(t.result->'matchedIds') WITH ORDINALITY z(id,n)
    LEFT JOIN stocktake_session_units i ON i.session_id=t.session_id AND i.unit_id=z.id::uuid
    WHERE bucket='scanned'
    UNION ALL
    SELECT 'missing',z.id,z.id::uuid,NULL,NULL,NULL,NULL,NULL,i.start_status,NULL,z.n,NULL,NULL
    FROM jsonb_array_elements_text(t.result->'missingIds') WITH ORDINALITY z(id,n)
    LEFT JOIN stocktake_session_units i ON i.session_id=t.session_id AND i.unit_id=z.id::uuid
    WHERE bucket IN ('todo','done','missing')
    UNION ALL
    SELECT 'extra',(z.n-1)::text,(z.v->>'unitId')::uuid,NULL,z.v->>'code',(z.v->>'scannedAt')::timestamptz,
      (z.v->>'scannedBy')::uuid,z.v->>'reason',NULL,z.v->>'unitStatus',z.n,NULL,NULL
    FROM jsonb_array_elements(t.result->'extra') WITH ORDINALITY z(v,n) WHERE bucket IN ('todo','done','extra')
    UNION ALL
    SELECT 'changed',v->>'unitId',(v->>'unitId')::uuid,NULL,NULL,NULL,NULL,NULL,v->>'from',v->>'to',n,NULL,NULL
    FROM jsonb_array_elements(t.result->'changed') WITH ORDINALITY z(v,n) WHERE bucket='changed'
  ), latest AS (
    SELECT DISTINCT ON (r.target_type,r.target) r.*
    FROM stocktake_resolutions r WHERE r.stocktake_id=t.id AND bucket IN ('todo','done','extra','missing')
    ORDER BY r.target_type,r.target,r.created_at DESC,r.id DESC
  ), selected AS MATERIALIZED (
    SELECT i.*,m.name,un.status,un.imei1,un.serial_no,un.attributes->>'storage' storage,un.attributes->>'color' color,
      r.id last_id,r.resolution,r.note,r.created_at,r.operator_id
    FROM items i LEFT JOIN units un ON un.id=i.uid LEFT JOIN models m ON m.id=un.model_id
    LEFT JOIN latest r ON r.target=i.ref AND r.target_type=CASE i.kind WHEN 'extra' THEN 'extra' WHEN 'missing' THEN 'unit' END
    WHERE (i.kind=bucket OR bucket='todo' AND coalesce(r.resolution,'pending')='pending'
      OR bucket='done' AND coalesce(r.resolution,'pending')<>'pending')
      AND (word='' OR strpos(lower(concat_ws(' ',m.name,i.uid::text,un.attributes->>'storage',un.attributes->>'color')),word)>0
        OR see_codes AND (strpos(lower(i.raw_code),word)>0 OR strpos(lower(un.serial_no),word)>0
          OR strpos(un.imei1,word)>0 OR strpos(un.imei2,word)>0)
        OR NOT see_codes AND (word=right(un.imei1,4) OR word=right(un.imei2,4)
          OR length(un.serial_no)>=6 AND word=lower(right(un.serial_no,3))
          OR length(i.raw_code)>=6 AND word=lower(right(i.raw_code,CASE WHEN i.raw_code ~ '^[0-9]{15}$' THEN 4 ELSE 3 END))))
  ), sliced AS (
    SELECT *,row_number() OVER w AS rank_n FROM selected
    WINDOW w AS (ORDER BY CASE WHEN kind='missing' THEN 0 ELSE 1 END,
      coalesce(corrected_at,scanned_at) DESC NULLS LAST,name,ord,ref)
    ORDER BY rank_n LIMIT take_n OFFSET skip_n
  )
  SELECT jsonb_build_object('page',p_params->'page','pageSize',p_params->'pageSize','summary',header,
    'total',(SELECT count(*) FROM selected),
    'list',coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'type',kind,'target',ref,'unitId',uid,'name',name,'status',status,'from',from_status,'to',to_status,
      'storage',storage,'color',color,'imeiMasked',stocktake_mask(imei1),'serialMasked',stock_mask_serial(serial_no),
      'scanId',scan_id,'code',stocktake_mask(raw_code),'scannedAt',scanned_at,'scanner',stock_operator(scanned_by),
      'canUndo',s.status='open' AND kind IN ('scanned','extra') AND (scanned_by=(p_user->>'id')::uuid OR manager),
      'reason',memo,'correctedBy',stock_operator(corrected_by),'correctedAt',corrected_at,
      'latest',CASE WHEN last_id IS NOT NULL THEN jsonb_build_object('id',last_id,'resolution',resolution,
        'at',created_at,'operator',stock_operator(operator_id),'note',CASE WHEN see_notes THEN note END) END
    )) ORDER BY rank_n),'[]')) INTO answer FROM sliced;
  RETURN answer;
END $$;

CREATE FUNCTION public.api_stocktake_history(p_params jsonb,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  rid uuid:=(p_params->>'id')::uuid; item_v text:=p_data->>'target'; kind_v text:=p_data->>'type';
  skip_n int:=(p_params->>'offset')::int; take_n int:=(p_params->>'limit')::int;
  original stocktakes; response jsonb;
BEGIN
  PERFORM stocktake_require(p_user);
  SELECT * INTO original FROM stocktakes WHERE id=rid;
  IF NOT FOUND THEN PERFORM stock_error('P0404','盘点记录不存在'); END IF;
  IF (kind_v='unit' AND NOT coalesce(original.result->'missingIds' ? item_v,false))
    OR (kind_v='extra' AND (item_v !~ '^(0|[1-9][0-9]{0,7})$' OR original.result->'extra'->item_v::int IS NULL))
    THEN PERFORM stock_error('P0404','盘点差异不存在'); END IF;
  WITH history AS MATERIALIZED (
    SELECT r.* FROM stocktake_resolutions r WHERE r.stocktake_id=rid AND r.target_type=kind_v AND r.target=item_v
  ), sliced AS (SELECT * FROM history ORDER BY created_at DESC,id DESC LIMIT take_n OFFSET skip_n)
  SELECT jsonb_build_object('page',p_params->'page','pageSize',p_params->'pageSize','total',(SELECT count(*) FROM history),
    'previous',coalesce((SELECT id::text FROM history ORDER BY created_at DESC,id DESC LIMIT 1),'new'),
    'list',coalesce(jsonb_agg(jsonb_build_object('id',id,'resolution',resolution,
      'operator',stock_operator(operator_id),'at',created_at)
      || CASE WHEN stock_can(p_user,'internalNote') THEN jsonb_build_object('note',note) ELSE '{}' END
      ORDER BY created_at DESC,id DESC),'[]')) INTO response FROM sliced;
  RETURN response;
END $$;

REVOKE ALL ON FUNCTION stocktake_progress(stocktake_sessions,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_progress(stocktake_sessions,jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_stocktake_items(boolean,jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stocktake_items(boolean,jsonb,jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_stocktake_history(jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stocktake_history(jsonb,jsonb,jsonb) TO service_role;
