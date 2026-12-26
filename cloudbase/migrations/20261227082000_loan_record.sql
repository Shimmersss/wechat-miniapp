-- 交接快照固定原始规格，实时状态只用于显示该台的下一步。联系号码与附件按需加载。
CREATE FUNCTION public.api_loan_record(p_id uuid,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  o loan_orders; st loan_states; day_v date:=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  notes boolean:=stock_can(p_user,'internalNote'); perms jsonb:=p_user->'permissions';
  events_v jsonb; inv boolean:=coalesce(perms ? 'inventory:view',false); result jsonb;
  page_n int:=(p_data->>'page')::int; lim int:=(p_data->>'pageSize')::int;
  eid uuid:=(p_data->>'eventId')::uuid; uid uuid:=(p_data->>'unitId')::uuid;
BEGIN
  PERFORM loan_staff(p_user);
  SELECT * INTO st FROM loan_states WHERE order_id=p_id AND status<>'voided';
  IF NOT FOUND THEN PERFORM stock_error('P0404','借还单不存在或已作废'); END IF;
  SELECT * INTO STRICT o FROM loan_orders WHERE id=p_id;
  IF p_data->>'view'='contact' THEN RETURN jsonb_build_object('phone',o.phone); END IF;
  IF p_data->>'view'='evidence' THEN
    IF NOT EXISTS(SELECT FROM loan_events WHERE id=eid AND order_id=p_id) OR (uid IS NOT NULL AND
        NOT EXISTS(SELECT FROM loan_item_proofs WHERE order_id=p_id AND event_id=eid AND unit_id=uid)) THEN
      PERFORM stock_error('P0404','找不到对应的交接凭证');
    END IF;
    WITH files_v AS MATERIALIZED (
      SELECT lf.file_id,p.position FROM loan_files lf LEFT JOIN loan_item_proofs p
        ON p.event_id=lf.event_id AND p.file_id=lf.file_id AND p.unit_id=uid
      WHERE lf.order_id=p_id AND lf.event_id=eid AND (uid IS NULL OR p.unit_id IS NOT NULL)
    ), current_v AS (
      SELECT * FROM files_v ORDER BY position,file_id LIMIT lim OFFSET (page_n-1)*lim
    )
    SELECT jsonb_build_object('loanAccess',true,'page',page_n,'pageSize',lim,'total',(SELECT count(*) FROM files_v),
      'expected',(SELECT count(*) FROM current_v),'attached',coalesce(jsonb_agg(jsonb_build_object('id',f.id,
        'scope',f.scope,'mime',f.mime,'field_key','loanPhotos') ORDER BY v.position,f.id),'[]'))
      INTO result FROM current_v v JOIN files f ON f.id=v.file_id WHERE f.scope='internal' AND f.mime LIKE 'image/%';
    RETURN result;
  END IF;

  SELECT jsonb_agg(jsonb_build_object('id',e.id,'time',e.created_at,'action',e.action,'version',e.version,
      'operator',stock_operator(e.actor_id),'count',CASE e.action WHEN 'create' THEN (e.data->>'count')::int
      WHEN 'return' THEN jsonb_array_length(e.data->'items') WHEN 'recheck' THEN jsonb_array_length(e.data->'unitIds') END,
      'photoCount',(SELECT count(*) FROM loan_files lf WHERE lf.order_id=p_id AND lf.event_id=e.id))
      ||CASE WHEN notes THEN jsonb_build_object('reason',e.reason) ELSE '{}' END ORDER BY e.version DESC)
    INTO events_v FROM loan_events e WHERE e.order_id=p_id;

  WITH returned AS MATERIALIZED (
    SELECT e.id,e.actor_id,x FROM loan_events e CROSS JOIN LATERAL jsonb_array_elements(e.data->'items') x
    WHERE e.order_id=p_id AND e.action='return'
  ), item AS (
    SELECT li.snapshot s,li.unit_id,ls.status,ls.returned_at,u.status unit_status,
      r.id return_event,r.x->>'condition' receipt,r.x->>'damage' damage,stock_operator(r.actor_id) returned_by,
      (SELECT count(*) FROM loan_item_proofs WHERE event_id=r.id AND unit_id=li.unit_id) photo_count,
      (SELECT i.created_at FROM inventory_ledger l JOIN unit_inspections i ON i.id::text=l.doc_id AND i.unit_id=l.unit_id
         WHERE l.unit_id=li.unit_id AND l.id>ls.return_ledger_id AND l.doc_type='recheck' AND l.to_status='in_stock'
           AND i.result='pass' ORDER BY l.id LIMIT 1) passed_at
    FROM loan_items li JOIN loan_item_states ls ON ls.item_id=li.id JOIN units u ON u.id=li.unit_id
      LEFT JOIN returned r ON r.x->>'unitId'=li.unit_id::text WHERE li.order_id=p_id
  )
  SELECT jsonb_build_object('id',o.id,'no',o.no,'type',o.type,'counterparty',o.counterparty,'phoneTail',right(o.phone,4),
    'dueAt',o.due_date,'daysLeft',o.due_date-day_v,'createdAt',o.created_at,'createdBy',stock_operator(o.creator_id),
    'updatedAt',st.updated_at,'version',st.version,'canVoid',p_user->>'role'='boss','canViewInventory',inv,
    'status',CASE WHEN st.status='active' AND o.due_date<day_v THEN 'overdue' ELSE st.status END,
    'count',count(*),'openCount',count(*) FILTER(WHERE status='active'),'recheckCount',count(*) FILTER(WHERE status='returned_recheck'),
    'closedCount',count(*) FILTER(WHERE status='closed'),'readyCount',count(*) FILTER(WHERE status='returned_recheck' AND passed_at IS NOT NULL),
    'timeline',events_v,'items',jsonb_agg(jsonb_strip_nulls(jsonb_build_object('unitId',unit_id,'name',s->>'name','condition',s->'condition',
      'modelId',s->>'modelId','ram',s->'ram','color',s->'color','grade',s->'grade','storage',s->'storage','status',status,
      'returnedAt',returned_at,'returnEvent',return_event,'receipt',receipt,'damage',damage,'photoCount',photo_count,
      'returnedBy',nullif(returned_by,''),'lateDays',greatest(0,coalesce((returned_at AT TIME ZONE 'Asia/Shanghai')::date,day_v)-o.due_date),
      'canFinalize',status='returned_recheck' AND passed_at IS NOT NULL,'passedAt',passed_at,
      'canRecheck',status='returned_recheck' AND passed_at IS NULL AND unit_status='recheck' AND inv AND perms ? 'acceptance:do'))
      ||loan_codes(s,false)
      ||CASE WHEN inv THEN jsonb_build_object('unitStatus',unit_status) ELSE '{}' END
      ||CASE WHEN notes THEN jsonb_build_object('description',s->>'description') ELSE '{}' END
      ORDER BY (s->>'position')::int,unit_id))
    ||CASE WHEN notes THEN jsonb_build_object('remark',o.remark) ELSE '{}' END
    INTO result FROM item;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION api_loan_record(uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_loan_record(uuid,jsonb,jsonb) TO service_role;
