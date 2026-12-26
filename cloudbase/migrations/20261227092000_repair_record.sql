-- 工单详情、进度、收支、照片和联系信息独立读取。每次均按当前接单人和当前权限复核。
CREATE FUNCTION public.repair_allowed_proofs(r repair_orders,usr jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN usr->'permissions' ? 'repair:handle' AND
      (usr->'permissions' ? 'repair:assign' OR r.engineer_id=(usr->>'id')::uuid) THEN 'appearance' END,
    CASE WHEN usr->'permissions' ? 'repair:cash' THEN 'payment' END,
    CASE WHEN usr->'permissions' ? 'repair:cash' AND stock_can(usr,'cost') THEN 'expense' END,
    CASE WHEN usr->'permissions' ? 'repair:cash' OR (usr->'permissions' ? 'repair:handle' AND
      (usr->'permissions' ? 'repair:assign' OR r.engineer_id=(usr->>'id')::uuid)) THEN 'pickup' END
  ],NULL)
$$;

CREATE FUNCTION public.api_repair_record(p_id uuid,p_data jsonb,p_user jsonb,p_policy text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  r repair_orders; unit_v units; allocation repair_cost_allocations;
  perms jsonb:=p_user->'permissions'; viewer text:=p_data->>'view'; actor uuid:=(p_user->>'id')::uuid;
  costs boolean:=stock_can(p_user,'cost'); cash boolean:=perms ? 'repair:cash'; manage boolean;
  pg int:=(p_data->>'page')::int; lim int:=(p_data->>'pageSize')::int;
  allowed_v text[]; purpose_v text:=p_data->>'purpose'; event_v uuid:=(p_data->>'eventId')::uuid;
  result jsonb; counts jsonb; t jsonb; code text; today_v date:=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  live boolean; stock_side boolean:=perms ? 'inventory:view'; total_v numeric; parts_v numeric; fees_v numeric;
BEGIN
  PERFORM repair_guard(p_user,NULL);
  SELECT * INTO r FROM repair_orders WHERE id=p_id;
  IF NOT FOUND THEN PERFORM stock_error('P0404','维修单不存在'); END IF;
  PERFORM repair_guard(p_user,r);
  IF p_data ? 'version' AND r.version<>(p_data->>'version')::int THEN PERFORM stock_error('P0409','工单已更新，请重新打开记录'); END IF;
  manage:=perms ? 'repair:handle' AND (perms ? 'repair:assign' OR r.engineer_id=actor);
  live:=r.status NOT IN ('completed','cancelled');
  allowed_v:=repair_allowed_proofs(r,p_user);
  IF r.kind='inventory' THEN
    SELECT * INTO unit_v FROM units WHERE id=r.unit_id;
  END IF;
  code:=coalesce(nullif(r.identifier,''),unit_v.serial_no,'');
  IF viewer='contact' THEN
    IF r.kind<>'external' OR r.phone='' THEN PERFORM stock_error('P0404','没有外部联系方式'); END IF;
    RETURN jsonb_build_object('phone',r.phone);
  ELSIF viewer='identity' THEN
    IF NOT stock_can(p_user,'fullImei') THEN PERFORM stock_error('P0403','无权查看完整串码'); END IF;
    RETURN jsonb_strip_nulls(jsonb_build_object('identifier',code,'imei2',unit_v.imei2,
      'serialNo',CASE WHEN unit_v.serial_no<>code THEN unit_v.serial_no END));
  ELSIF viewer='evidence' THEN
    IF purpose_v IS NULL OR NOT purpose_v=ANY(allowed_v) THEN PERFORM stock_error('P0403','无权查看该类维修凭证'); END IF;
    IF event_v IS NOT NULL AND NOT EXISTS(SELECT FROM repair_event_files WHERE event_id=event_v AND order_id=r.id AND purpose=purpose_v)
      THEN PERFORM stock_error('P0404','没有对应的工单凭证'); END IF;
    SELECT jsonb_build_object('repairAccess',true,'expected',count(*),'attached',coalesce(jsonb_agg(jsonb_build_object(
      'id',f.id,'field_key','repairPhotos','scope',f.scope,'mime',f.mime)
      ORDER BY e.version NULLS FIRST,rf.position,rf.file_id),'[]'))
    INTO result FROM repair_files rf JOIN files f ON f.id=rf.file_id
      LEFT JOIN repair_event_files link ON link.order_id=rf.order_id AND link.file_id=f.id AND link.purpose=rf.purpose
      LEFT JOIN repair_events e ON e.id=link.event_id
    WHERE rf.order_id=r.id AND rf.purpose=purpose_v AND f.scope='internal' AND f.mime LIKE 'image/%'
      AND (event_v IS NULL OR e.id=event_v);
    RETURN result;
  ELSIF viewer='payments' THEN
    IF NOT cash THEN PERFORM stock_error('P0403','无权查看维修收支明细'); END IF;
    WITH entries AS MATERIALIZED (
      SELECT * FROM repair_payments WHERE order_id=r.id AND (costs OR kind IN ('receipt','refund'))
    ), slice AS (
      SELECT * FROM entries ORDER BY created_at DESC,id OFFSET (pg-1)*lim LIMIT lim
    )
    SELECT jsonb_build_object('page',pg,'pageSize',lim,'total',(SELECT count(*) FROM entries),'version',r.version,
      'list',coalesce(jsonb_agg(jsonb_build_object('id',s.id,'kind',s.kind,'amount',s.amount,'method',s.method,
        'reason',s.reason,'time',s.created_at,'operator',stock_operator(s.actor_id)) ORDER BY s.created_at DESC,s.id),'[]'))
    INTO result FROM slice s;
    RETURN result;
  ELSIF viewer='events' THEN
    WITH entries AS MATERIALIZED (
      SELECT e.id,e.version,e.actor_id,e.action,e.public_data v,e.created_at,e.from_status,e.to_status,e.note
      FROM repair_events e WHERE e.order_id=r.id AND
        (e.action<>'payment' OR cash AND (costs OR e.public_data->>'kind' IN ('receipt','refund')))
    ), slice AS (
      SELECT * FROM entries ORDER BY version DESC,id OFFSET (pg-1)*lim LIMIT lim
    )
    SELECT jsonb_build_object('page',pg,'pageSize',lim,'total',(SELECT count(*) FROM entries),'version',r.version,
      'list',coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id',s.id,'version',s.version,'action',s.action,'operator',stock_operator(s.actor_id),'time',s.created_at,
        'from',s.from_status,'to',s.to_status,'reason',s.note,'kind',s.v->'kind',
        'contactChanged',s.v ?| ARRAY['phone','customer'],'assigned',s.v ? 'engineer_id',
        'engineer',CASE WHEN s.v ? 'engineer_id' THEN coalesce(nullif(stock_operator((s.v->>'engineer_id')::uuid),''),'未分派') END,
        'dateChanged',s.v ? 'expected_date','expectedAt',s.v->'expected_date','waitingParts',s.v->'waiting_parts',
        'fault',s.v->'fault','diagnosis',s.v->'diagnosis','result',coalesce(s.v->'result',s.v->'note'),
        'amount',CASE WHEN cash THEN s.v->'amount' END,'quantity',s.v->'quantity',
        'media',coalesce((SELECT jsonb_agg(jsonb_build_object('purpose',g.purpose,'count',g.n) ORDER BY g.purpose)
          FROM (SELECT purpose,count(*) n FROM repair_event_files
            WHERE event_id=s.id AND purpose=ANY(allowed_v) GROUP BY purpose) g),'[]')
      )) ORDER BY s.version DESC,s.id),'[]')) INTO result FROM slice s;
    RETURN result;
  END IF;

  t:=repair_totals(r.id);
  total_v:=(t->>'received')::numeric; parts_v:=(t->>'parts')::numeric; fees_v:=(t->>'expenses')::numeric;
  SELECT coalesce(jsonb_object_agg(purpose,n),'{}') INTO counts FROM (
    SELECT purpose,count(*) n FROM repair_files WHERE order_id=r.id AND purpose=ANY(allowed_v) GROUP BY purpose
  ) groups_v;
  result:=jsonb_build_object('id',r.id,'no',r.no,'kind',r.kind,'model',r.model,'customer',r.customer,'phoneTail',right(r.phone,4),
    'fault',r.fault,'diagnosis',r.diagnosis,'status',r.status,'active',live,'waitingParts',live AND r.waiting_parts,
    'expectedAt',r.expected_date,'followAt',repair_follow_day(r),'daysLeft',repair_follow_day(r)-today_v,
    'createdAt',r.created_at,'createdBy',stock_operator(r.creator_id),'completedAt',r.completed_at,'updatedAt',r.updated_at,'today',today_v,
    'engineer',nullif(stock_operator(r.engineer_id),''),'engineerId',r.engineer_id,'version',r.version,
    'pickupName',r.pickup_name,'warrantyDays',r.warranty_days,
    'warrantyUntil',CASE WHEN r.warranty_days>0 THEN (r.completed_at AT TIME ZONE 'Asia/Shanghai')::date+r.warranty_days END,
    'previous',repair_precedent(r.kind,r.unit_id,r.identifier,r.phone,p_user,r.created_at),
    'media',counts,'canManage',manage,'canAssign',manage AND perms ? 'repair:assign','canCash',cash,
    'canExpense',cash AND costs,'canRefund',cash AND perms ? 'sales:refund' AND r.kind='external' AND total_v>0,
    'canReveal',stock_can(p_user,'fullImei') AND code<>'','hasBalance',total_v>0,
    'hasParts',EXISTS(SELECT FROM repair_part_ledger WHERE order_id=r.id GROUP BY part_id
      HAVING sum(CASE WHEN kind='issue' THEN quantity ELSE -quantity END)>0))
    ||repair_display_code(code);
  IF r.kind='inventory' AND stock_side THEN
    result:=result||jsonb_build_object('unitId',r.unit_id,'unitStatus',unit_v.status,
      'canRecheck',perms ? 'acceptance:do' AND unit_v.status='recheck',
      'color',unit_v.attributes->'color','storage',unit_v.attributes->'storage','ram',unit_v.attributes->'ram');
  END IF;
  IF cash THEN
    result:=result||jsonb_build_object('received',total_v,'refunded',coalesce((SELECT sum(amount) FROM repair_payments
      WHERE order_id=r.id AND kind='refund'),0));
    IF r.kind='external' AND stock_can(p_user,'profit') AND perms ? 'profit:view' THEN
      result:=result||jsonb_build_object('profit',total_v-parts_v-fees_v);
    END IF;
  END IF;
  IF costs THEN
    result:=result||jsonb_build_object('partsCost',parts_v,'expenses',fees_v,'totalCost',parts_v+fees_v);
    IF r.kind='inventory' THEN
      SELECT * INTO allocation FROM repair_cost_allocations WHERE order_id=r.id;
      result:=result||jsonb_build_object('costPolicy',coalesce(allocation.policy,p_policy),
        'oldUnitCost',allocation.old_unit_cost,'newUnitCost',allocation.new_unit_cost);
    END IF;
  END IF;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION repair_allowed_proofs(repair_orders,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_allowed_proofs(repair_orders,jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_repair_record(uuid,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_repair_record(uuid,jsonb,jsonb,text) TO service_role;
