-- 结盘预览和实际结盘共用同一个查询。以结盘语句的快照为准，已离开范围的未扫设备单列。
CREATE FUNCTION public.stocktake_capture(s stocktake_sessions) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  WITH checked AS (
    SELECT count(*) n,
      coalesce(jsonb_agg(i.unit_id ORDER BY i.unit_id) FILTER (WHERE i.scanned_at IS NOT NULL),'[]') matched,
      coalesce(jsonb_agg(i.unit_id ORDER BY i.unit_id)
        FILTER (WHERE i.scanned_at IS NULL AND s.scope->'statuses' ? u.status),'[]') missing,
      coalesce(jsonb_agg(jsonb_build_object('unitId',i.unit_id,'from',i.start_status,'to',u.status) ORDER BY i.unit_id)
        FILTER (WHERE i.scanned_at IS NULL AND NOT s.scope->'statuses' ? u.status),'[]') changed
    FROM stocktake_session_units i JOIN units u ON i.unit_id=u.id WHERE i.session_id=s.id
  ), extras AS (
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'code',code,'unitId',unit_id,'unitStatus',unit_status,
      'reason',reason,'scannedAt',scanned_at,'scannedBy',scanned_by) ORDER BY scanned_at,id),'[]') items
      FROM stocktake_extras WHERE session_id=s.id
  )
  SELECT jsonb_build_object('expectedCount',n,'scannedCount',jsonb_array_length(matched)+jsonb_array_length(items),
    'matched',jsonb_array_length(matched),'matchedIds',matched,'missingIds',missing,'changed',changed,'extra',items)
    FROM checked,extras
$$;

CREATE FUNCTION public.stocktake_review(s stocktake_sessions,snapshot_v jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT jsonb_build_object('id',s.id,'expectedCount',snapshot_v->'expectedCount',
    'scannedCount',snapshot_v->'matched','missingCount',jsonb_array_length(snapshot_v->'missingIds'),
    'extraCount',jsonb_array_length(snapshot_v->'extra'),'changedCount',jsonb_array_length(snapshot_v->'changed'),
    'version',md5(s.id::text||':'||s.revision||':'||snapshot_v::text))
$$;

CREATE FUNCTION public.api_stocktake_review(p_id uuid,p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE s stocktake_sessions;
BEGIN
  PERFORM stocktake_require(p_user);
  SELECT * INTO s FROM stocktake_sessions WHERE id=p_id;
  IF NOT FOUND THEN PERFORM stock_error('P0404','盘点单不存在'); END IF;
  IF s.status<>'open' THEN PERFORM stock_error('P0409','盘点单已结束或作废，请刷新'); END IF;
  RETURN stocktake_review(s,stocktake_capture(s));
END $$;

-- 盘点扫码允许使用设备标签、双卡中任一卡或序列号。相同序列号的多台实机不猜测归属。
CREATE FUNCTION public.stocktake_scan(s stocktake_sessions,entry text,actor uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE unit_v units; uid uuid; scan_v uuid; choices uuid[]; seen uuid; event_v text; memo text; display_name text;
BEGIN
  IF entry ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN
    SELECT id INTO uid FROM units WHERE id=entry::uuid AND status<>'voided';
  ELSIF entry ~ '^[0-9]{15}$' THEN
    SELECT id INTO uid FROM units WHERE (imei1=entry::char(15) OR imei2=entry::char(15)) AND status<>'voided' LIMIT 1;
  END IF;
  IF uid IS NULL THEN
    SELECT array_agg(id) INTO choices FROM units WHERE serial_no=upper(entry) AND status<>'voided';
    IF cardinality(choices)>1 THEN PERFORM stock_error('P0409','此序列号对应多台设备，请改扫门店标签'); END IF;
    uid:=choices[1];
  END IF;
  IF uid IS NOT NULL THEN
    SELECT * INTO unit_v FROM units WHERE id=uid;
    SELECT name INTO display_name FROM models WHERE id=unit_v.model_id;
  END IF;
  SELECT scanned_by,scan_id INTO seen,scan_v FROM stocktake_session_units WHERE session_id=s.id AND unit_id=uid;
  IF FOUND THEN
    IF seen IS NOT NULL THEN event_v:='duplicate'; memo:='已盘到，本次不重复计数';
    ELSE
      UPDATE stocktake_session_units SET scanned_by=actor,scanned_at=clock_timestamp(),scanned_code=entry
        WHERE session_id=s.id AND unit_id=uid RETURNING scan_id INTO scan_v;
      event_v:='matched'; memo:='已盘到';
    END IF;
  ELSE
    SELECT scanned_by,id INTO seen,scan_v FROM stocktake_extras
      WHERE session_id=s.id AND (upper(code)=upper(entry) OR unit_id=uid) ORDER BY scanned_at,id LIMIT 1;
    IF FOUND THEN event_v:='duplicate'; memo:='已记为异常，本次不重复计数';
    ELSE
      scan_v:=gen_random_uuid();
      event_v:=CASE WHEN uid IS NULL THEN 'unknown' ELSE 'out_of_scope' END;
      memo:=CASE WHEN uid IS NULL THEN '未找到对应设备'
        WHEN s.scope->'statuses' ? unit_v.status AND (s.scope->>'modelId' IS NULL OR s.scope->>'modelId'=unit_v.model_id)
          AND (s.scope->>'category' IS NULL OR s.scope->>'category'=(SELECT category_id FROM models WHERE id=unit_v.model_id))
        THEN '开盘后才进入范围' ELSE '不在本次盘点范围' END;
      INSERT INTO stocktake_extras(id,session_id,code,unit_id,unit_status,reason,scanned_by,scanned_at)
        VALUES(scan_v,s.id,entry,uid,unit_v.status,memo,actor,clock_timestamp());
    END IF;
  END IF;
  RETURN jsonb_build_object('scanId',scan_v,'unitId',uid,'result',event_v,'message',memo,'code',stocktake_mask(entry),
    'name',display_name,'status',unit_v.status,'previousScanner',stock_operator(seen));
END $$;

CREATE FUNCTION public.stocktake_reverse(sid uuid,scan_v uuid,why text,u jsonb,req text) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE actor uuid:=(u->>'id')::uuid; matched stocktake_session_units; extra_v stocktake_extras; prior uuid;
BEGIN
  SELECT * INTO matched FROM stocktake_session_units WHERE session_id=sid AND scan_id=scan_v;
  IF NOT FOUND THEN SELECT * INTO extra_v FROM stocktake_extras WHERE session_id=sid AND id=scan_v; END IF;
  prior:=coalesce(matched.scanned_by,extra_v.scanned_by);
  IF prior IS NULL THEN PERFORM stock_error('P0409','这条扫码记录已变化，请刷新清单'); END IF;
  IF prior<>actor AND coalesce(u->>'role','') NOT IN ('boss','manager') THEN
    PERFORM stock_error('P0403','只能撤销自己的扫码记录');
  END IF;
  INSERT INTO stocktake_corrections(scan_id,session_id,unit_id,scanned_by,scanned_at,scanned_code,
    extra,original_reason,operator_id,reason)
    VALUES(scan_v,sid,coalesce(matched.unit_id,extra_v.unit_id),prior,coalesce(matched.scanned_at,extra_v.scanned_at),
      coalesce(matched.scanned_code,extra_v.code),extra_v.id IS NOT NULL,extra_v.reason,actor,why);
  IF extra_v.id IS NOT NULL THEN
    DELETE FROM stocktake_extras WHERE session_id=sid AND id=scan_v;
  ELSE
    UPDATE stocktake_session_units SET scanned_at=NULL,scanned_code=NULL,scanned_by=NULL
      WHERE session_id=sid AND scan_id=scan_v;
  END IF;
  PERFORM stock_audit(u,req,'撤销盘点扫码',sid::text,jsonb_build_object('scanId',scan_v,'scanner',prior),NULL,why);
  RETURN jsonb_build_object('sessionId',sid,'scanId',scan_v,'reversed',true);
END $$;

-- 处理意见只追加。同一差异两人同时核实时，后提交者需先看到新的结论。
CREATE FUNCTION public.stocktake_decide(rid uuid,d jsonb,u jsonb,req text) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  item_v text:=d->>'target'; kind_v text:=d->>'type'; choice text:=d->>'resolution';
  why text:=stock_text(d->'note','处理说明',200); original stocktakes; latest uuid; uid uuid:=gen_random_uuid();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('count:item:'||rid::text||':'||kind_v||':'||item_v,0));
  SELECT * INTO original FROM stocktakes WHERE id=rid;
  IF NOT FOUND THEN PERFORM stock_error('P0404','盘点结果不存在'); END IF;
  IF kind_v='unit' AND NOT coalesce(original.result->'missingIds' ? item_v,false) THEN
    PERFORM stock_error('P0400','这台设备不在缺失清单');
  ELSIF kind_v='extra' AND (item_v !~ '^(0|[1-9][0-9]{0,7})$' OR original.result->'extra'->item_v::int IS NULL) THEN
    PERFORM stock_error('P0400','异常编号不在本次清单');
  END IF;
  SELECT id INTO latest FROM stocktake_resolutions WHERE stocktake_id=rid AND target_type=kind_v AND target=item_v
    ORDER BY created_at DESC,id DESC LIMIT 1;
  IF coalesce(latest::text,'new') IS DISTINCT FROM d->>'previous' THEN
    PERFORM stock_error('P0409','同事已更新处理结论，请核对最新记录');
  END IF;
  INSERT INTO stocktake_resolutions(id,stocktake_id,target_type,target,resolution,note,operator_id,created_at)
    VALUES(uid,rid,kind_v,item_v,choice,why,(u->>'id')::uuid,clock_timestamp());
  PERFORM stock_audit(u,req,'处理盘点差异',rid::text,jsonb_build_object('previous',latest),
    jsonb_build_object('id',uid,'type',kind_v,'target',item_v,'resolution',choice),why);
  RETURN jsonb_build_object('reportId',rid,'resolutionId',uid,'resolution',choice);
END $$;

CREATE FUNCTION public.api_stocktake_operation(p_action text,p_params jsonb,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid; target uuid:=(p_params->>'id')::uuid; s stocktake_sessions;
  action_v text:=CASE WHEN p_action='sessions.check' THEN p_data->>'operation' ELSE p_action END;
  key_v text:=stock_text(p_data->'requestKey','核对编号',80);
  digest text:=md5(jsonb_build_array(target,p_data-'requestKey')::text); prior stocktake_commands;
  data_v jsonb; response jsonb; summary jsonb; rev text; rid uuid;
  entries jsonb:='[]'; entry text; n int; result_v jsonb; i int;
BEGIN
  PERFORM stocktake_require(p_user);
  IF action_v NOT IN ('sessions.create','sessions.scan','sessions.undo','sessions.cancel','sessions.close','records.resolve')
    OR action_v IS NULL THEN PERFORM stock_error('P0400','盘点操作无效'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('count:action:'||actor::text||':'||key_v,0));
  SELECT * INTO prior FROM stocktake_commands WHERE actor_id=actor AND request_key=key_v;
  IF FOUND AND prior.action<>action_v THEN PERFORM stock_error('P0409','核对编号与操作不符'); END IF;
  IF p_action='sessions.check' THEN
    IF prior.actor_id IS NULL THEN
      INSERT INTO stocktake_commands(actor_id,request_key,action) VALUES(actor,key_v,action_v);
    END IF;
    IF prior.response IS NULL THEN RETURN jsonb_build_object('state','closed'); END IF;
    RETURN prior.response||jsonb_build_object('state','committed');
  END IF;
  IF prior.actor_id IS NOT NULL THEN
    IF prior.response IS NULL OR prior.fingerprint<>digest THEN PERFORM stock_error('P0409','该核对编号已使用，请刷新盘点记录'); END IF;
    RETURN prior.response;
  END IF;

  IF action_v='sessions.create' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('stocktake:'||key_v,0));
    IF EXISTS(SELECT FROM stocktake_sessions WHERE request_key=key_v) THEN PERFORM stock_error('P0409','盘点编号已使用'); END IF;
    data_v:=stock_count('sessions.create','{}',p_data-'scopeVersion'-'view',p_user,p_request_id);
    target:=(data_v->>'id')::uuid;
    SELECT count(*),md5(coalesce(string_agg(unit_id::text||':'||start_status,',' ORDER BY unit_id),''))
      INTO n,rev FROM stocktake_session_units WHERE session_id=target;
    IF rev IS DISTINCT FROM p_data->>'scopeVersion' THEN
      PERFORM stock_error('P0409','库存已变化，请重新确认应盘范围');
    END IF;
    IF n<1 THEN PERFORM stock_error('P0400','所选范围暂无应盘设备'); END IF;
    response:=jsonb_build_object('sessionId',target,'expectedCount',n);
  ELSIF action_v='records.resolve' THEN
    response:=stocktake_decide(target,p_data,p_user,p_request_id);
  ELSE
    SELECT * INTO s FROM stocktake_sessions WHERE id=target FOR UPDATE;
    IF NOT FOUND THEN PERFORM stock_error('P0404','盘点单不存在'); END IF;
    IF s.status<>'open' THEN PERFORM stock_error('P0409','盘点单已结束或作废，请刷新'); END IF;
    CASE action_v
    WHEN 'sessions.scan' THEN
      IF jsonb_typeof(p_data->'codes') IS DISTINCT FROM 'array' OR jsonb_array_length(p_data->'codes') NOT BETWEEN 1 AND 100
        THEN PERFORM stock_error('P0400','一次可核对 1～100 个编号'); END IF;
      FOR entry,i IN SELECT value,ordinality FROM jsonb_array_elements_text(p_data->'codes') WITH ORDINALITY LOOP
        BEGIN
          result_v:=stocktake_scan(s,stock_text(to_jsonb(entry),'设备编号',80),actor);
        EXCEPTION WHEN SQLSTATE 'P0409' THEN PERFORM stock_error('P0409','第 '||i||' 行，'||SQLERRM||'。本次整批未登记');
        END;
        entries:=entries||jsonb_build_array(result_v);
      END LOOP;
      summary:=stock_session(target);
      response:=jsonb_build_object('sessionId',target,'list',entries,'scannedCount',summary->'scannedCount',
        'expectedCount',summary->'expectedCount','extraCount',summary->'extraCount');
    WHEN 'sessions.undo' THEN
      response:=stocktake_reverse(target,(p_data->>'scanId')::uuid,stock_text(p_data->'reason','撤销原因',200),p_user,p_request_id);
    WHEN 'sessions.cancel' THEN
      IF s.revision IS DISTINCT FROM (p_data->>'revision')::bigint THEN
        PERFORM stock_error('P0409','刚有新的扫码记录，请刷新后再确认');
      END IF;
      PERFORM stock_count('sessions.cancel',p_params,p_data,p_user,p_request_id);
      response:=jsonb_build_object('sessionId',target,'cancelled',true);
    WHEN 'sessions.close' THEN
      result_v:=stocktake_capture(s);
      summary:=stocktake_review(s,result_v);
      IF summary->>'version' IS DISTINCT FROM p_data->>'version' THEN
        PERFORM stock_error('P0409','扫码进度或设备状态已有变化，请重新核对结盘清单');
      END IF;
      rid:=gen_random_uuid();
      INSERT INTO stocktakes(id,operator_id,scope,result,session_id,created_at)
        VALUES(rid,actor,s.scope||jsonb_build_object('note',s.note,'startedAt',s.created_at),result_v,target,clock_timestamp());
      UPDATE stocktake_sessions SET status='closed',stocktake_id=rid,closed_by=actor,closed_at=clock_timestamp() WHERE id=target;
      PERFORM stock_audit(p_user,p_request_id,'结束盘点',rid::text,NULL,summary-'version');
      response:=jsonb_build_object('sessionId',target,'reportId',rid);
    END CASE;
  END IF;
  response:=response||jsonb_build_object('operation',action_v);
  INSERT INTO stocktake_commands(actor_id,request_key,action,fingerprint,response)
    VALUES(actor,key_v,action_v,digest,response);
  RETURN response;
EXCEPTION
  WHEN deadlock_detected OR serialization_failure OR lock_not_available OR unique_violation THEN
    PERFORM stock_error('P0409','盘点数据已有变化，刷新后再核对');
  WHEN invalid_text_representation OR string_data_right_truncation OR numeric_value_out_of_range THEN
    PERFORM stock_error('P0400','盘点信息无效');
END $$;

REVOKE ALL ON FUNCTION stocktake_capture(stocktake_sessions) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_capture(stocktake_sessions) TO service_role;
REVOKE ALL ON FUNCTION stocktake_review(stocktake_sessions,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_review(stocktake_sessions,jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_stocktake_review(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stocktake_review(uuid,jsonb) TO service_role;
REVOKE ALL ON FUNCTION stocktake_scan(stocktake_sessions,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_scan(stocktake_sessions,text,uuid) TO service_role;
REVOKE ALL ON FUNCTION stocktake_reverse(uuid,uuid,text,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_reverse(uuid,uuid,text,jsonb,text) TO service_role;
REVOKE ALL ON FUNCTION stocktake_decide(uuid,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_decide(uuid,jsonb,jsonb,text) TO service_role;
REVOKE ALL ON FUNCTION api_stocktake_operation(text,jsonb,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stocktake_operation(text,jsonb,jsonb,jsonb,text) TO service_role;
