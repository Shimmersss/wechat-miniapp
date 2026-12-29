-- 先锁定本次交接的库存及同一标识涉及的接收流程，再重新读模板与最近流水。重借保留原设备和历史快照。
CREATE FUNCTION public.loan_validate_evidence(ids uuid[],usr jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF coalesce(cardinality(ids),0)=0 THEN RETURN; END IF;
  PERFORM FROM files WHERE id=ANY(ids) ORDER BY id FOR UPDATE;
  IF EXISTS(SELECT FROM files WHERE id=ANY(ids) AND (scope<>'internal' OR mime NOT LIKE 'image/%' OR owner_id<>(usr->>'id')::uuid))
    OR EXISTS(SELECT FROM loan_files WHERE file_id=ANY(ids))
    OR EXISTS(SELECT FROM shipments WHERE receipt_file_id=ANY(ids))
    OR EXISTS(SELECT FROM acceptance_items a CROSS JOIN LATERAL jsonb_array_elements(a.attributes->'_receiptImages') x
      WHERE a.result='fail' AND (x->>'fileId')::uuid=ANY(ids)) THEN
    PERFORM stock_error('P0400','请为本次交接单独上传本人拍摄的内部凭证');
  END IF;
END $$;

CREATE FUNCTION public.loan_issue(d jsonb,usr jsonb,request_id text) RETURNS uuid
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  actor uuid:=(usr->>'id')::uuid; oid uuid:=gen_random_uuid(); eid uuid:=gen_random_uuid();
  typ text:=d->>'type'; out_v boolean:=typ='loan_out'; why text:=stock_text(d->'reason','交接说明',500);
  due date:=(d->>'dueAt')::date; closed_flags jsonb:='{"showInShop":false,"sharePeer":false,"shareAgent":false}';
  plan_v jsonb; proof jsonb; rec jsonb; dev jsonb; uid uuid; ids uuid[]; iid uuid; code text;
  template_v jsonb; attrs jsonb; prior text; pos int; v int; description_v text;
BEGIN
  PERFORM loan_staff(usr);
  IF due IS NULL OR due<(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date THEN
    PERFORM stock_error('P0400','预计归还日不能早于今天');
  END IF;
  IF out_v THEN
    IF NOT coalesce(usr->'permissions' ? 'inventory:view',false) OR d ? 'codes' THEN
      PERFORM stock_error('P0403','请从有权查看的库存中选择出借设备');
    END IF;
    SELECT array_agg(value::uuid ORDER BY value) INTO ids FROM jsonb_array_elements_text(d->'unitIds');
    PERFORM agent_release_expired_units(ids);
    PERFORM FROM units WHERE id=ANY(ids) ORDER BY id FOR UPDATE;
  ELSE
    FOR code IN SELECT DISTINCT k FROM jsonb_array_elements(d->'devices') x CROSS JOIN LATERAL (VALUES
      ('imei:'||nullif(x->>'imei1','')),('imei:'||nullif(x->>'imei2','')),
      ('imei:'||nullif(x->>'serialNo','')),('serial:'||(x->>'modelId')||':'||nullif(x->>'serialNo',''))
    ) locks(k) WHERE k IS NOT NULL ORDER BY k LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended(code,0));
    END LOOP;
    PERFORM FROM models WHERE id IN (SELECT x->>'modelId' FROM jsonb_array_elements(d->'devices') x) ORDER BY id FOR SHARE;
    PERFORM FROM units WHERE id IN (
      SELECT u.id FROM units u JOIN jsonb_array_elements(d->'devices') x
        ON u.model_id=x->>'modelId' AND u.serial_no=x->>'serialNo'
      UNION SELECT i.unit_id FROM unit_identifiers i JOIN jsonb_array_elements(d->'devices') x
        ON i.imei IN (x->>'imei1',x->>'imei2')
    ) ORDER BY id FOR UPDATE;
  END IF;
  plan_v:=loan_device_plan(d,usr);
  IF (d->>'view'='work' OR d ? 'handoverVersion') AND d->>'handoverVersion' IS DISTINCT FROM loan_plan_version(plan_v,d,usr) THEN
    PERFORM stock_error('P0409','设备或型号已更新，请重新核对交接清单');
  END IF;
  proof:=loan_proofs(d->'photos',usr);
  PERFORM loan_validate_evidence(ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(proof)),usr);
  INSERT INTO loan_orders(id,no,type,counterparty,phone,due_date,remark,creator_id,request_key,request_hash)
    VALUES(oid,'LN'||to_char(clock_timestamp(),'YYYYMMDDHH24MISSMS')||left(oid::text,8),typ,
      stock_text(d->'counterparty','对方',120),stock_text(d->'phone','联系电话',30),due,
      stock_text(d->'remark','交接备注',2000,true),actor,d->>'requestKey',d->>'signature');
  INSERT INTO loan_states(order_id) VALUES(oid) RETURNING version INTO v;
  FOR rec IN SELECT value FROM jsonb_array_elements(plan_v) LOOP
    uid:=(rec->>'unitId')::uuid; pos:=(rec->>'position')::int;
    IF out_v THEN
      UPDATE units SET status='loaned_out',share_flags=closed_flags WHERE id=uid AND ownership='own' AND status='in_stock';
      IF NOT FOUND THEN PERFORM stock_error('P0409','可出借状态已变化，请重新核对'); END IF;
      prior:='in_stock';
    ELSE
      dev:=d->'devices'->(pos-1);
      description_v:=stock_text(dev->'description','设备交接描述',2000,true);
      template_v:=stock_form(rec->>'modelId')-'modelId'-'modelName'-'specs';
      IF template_v->'version' IS DISTINCT FROM rec->'templateVersion' THEN PERFORM stock_error('P0409','型号模板已更新'); END IF;
      attrs:=jsonb_strip_nulls(jsonb_build_object('grade',rec->'grade','storage',rec->'storage','color',rec->'color','ram',rec->'ram'));
      IF uid IS NULL THEN
        prior:=NULL;
        INSERT INTO units(model_id,imei1,imei2,serial_no,status,ownership,condition_type,attributes,template_snapshot,cost,
          retail,wholesale,agent_base,share_flags,peer_desc,customer_desc,internal_note,inbound_operator_id)
        VALUES(rec->>'modelId',rec->>'imei1',rec->>'imei2',rec->>'serialNo','borrowed_in','borrowed',rec->>'condition',
          attrs,template_v,0,0,0,0,closed_flags,'','',description_v,actor) RETURNING id INTO uid;
        IF rec->>'imei1' IS NOT NULL THEN INSERT INTO unit_identifiers(imei,unit_id,slot) VALUES(rec->>'imei1',uid,'imei1'); END IF;
        IF rec->>'imei2' IS NOT NULL THEN INSERT INTO unit_identifiers(imei,unit_id,slot) VALUES(rec->>'imei2',uid,'imei2'); END IF;
      ELSE
        prior:='returned';
        UPDATE units SET status='borrowed_in',condition_type=rec->>'condition',share_flags=closed_flags,
          attributes=attrs,template_snapshot=template_v,internal_note=description_v,inbound_operator_id=actor
          WHERE id=uid AND ownership='borrowed' AND status='returned';
        IF NOT FOUND THEN PERFORM stock_error('P0409','设备已被其他借还单占用'); END IF;
      END IF;
      rec:=rec||jsonb_build_object('description',description_v);
    END IF;
    INSERT INTO loan_active_units(unit_id,order_id) VALUES(uid,oid);
    INSERT INTO inventory_ledger(unit_id,from_status,to_status,doc_type,doc_id,operator_id,reason)
      VALUES(uid,prior,CASE WHEN out_v THEN 'loaned_out' ELSE 'borrowed_in' END,typ,oid::text,actor,why);
    INSERT INTO loan_items(id,order_id,unit_id,snapshot) VALUES(gen_random_uuid(),oid,uid,rec-'ledger'-'unitId') RETURNING id INTO iid;
    INSERT INTO loan_item_states(item_id) VALUES(iid);
  END LOOP;
  INSERT INTO loan_events(id,order_id,actor_id,action,version,reason,data,request_key,request_hash)
    VALUES(eid,oid,actor,'create',v,why,jsonb_build_object('count',jsonb_array_length(plan_v),'type',typ),d->>'requestKey',d->>'signature');
  INSERT INTO loan_files(order_id,file_id,event_id) SELECT oid,value::uuid,eid FROM jsonb_array_elements_text(proof);
  PERFORM stock_audit(usr,request_id,'借还:create',oid::text,NULL,jsonb_build_object('type',typ,'status','active','version',v),why);
  RETURN oid;
END $$;

REVOKE ALL ON FUNCTION loan_validate_evidence(uuid[],jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION loan_validate_evidence(uuid[],jsonb) TO service_role;
REVOKE ALL ON FUNCTION loan_issue(jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION loan_issue(jsonb,jsonb,text) TO service_role;
