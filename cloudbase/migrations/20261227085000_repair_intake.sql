-- 核验客户来机和自有库存分别走哪条路径。未约定质保天数不推断质保，也不自动免单。
CREATE FUNCTION public.repair_precedent(kind_v text,uid uuid,code_v text,mobile text,usr jsonb,before_v timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT jsonb_build_object('id',r.id,'model',r.model,'completedAt',r.completed_at,'warrantyDays',r.warranty_days,
    'warrantyUntil',CASE WHEN r.warranty_days>0 THEN (r.completed_at AT TIME ZONE 'Asia/Shanghai')::date+r.warranty_days END,
    'withinDays',coalesce(r.warranty_days>0 AND (r.completed_at AT TIME ZONE 'Asia/Shanghai')::date+r.warranty_days
      >=(before_v AT TIME ZONE 'Asia/Shanghai')::date,false))
  FROM repair_orders r WHERE r.kind=kind_v AND r.status='completed' AND r.completed_at<before_v
    AND CASE WHEN kind_v='inventory' THEN r.unit_id=uid
      ELSE code_v<>'' AND mobile<>'' AND r.identifier=code_v AND r.phone=mobile END
    AND repair_visible(r,usr) ORDER BY r.completed_at DESC,r.id DESC LIMIT 1
$$;

CREATE FUNCTION public.api_repair_intake(p_data jsonb,p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; typ text:=d->>'kind'; actor uuid:=(p_user->>'id')::uuid;
  code text:=upper(btrim(coalesce(d->>'identifier',''))); uid uuid; r repair_orders; u units;
  can_view boolean:=p_user->'permissions' ? 'inventory:view'; card jsonb:='{}'; hint jsonb;
  today_v date:=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  stamp text; last_v bigint; matches uuid[];
BEGIN
  PERFORM repair_guard(p_user,NULL,true);
  IF NOT (p_user->'permissions' ? 'repair:assign') THEN PERFORM repair_engineer(actor); END IF;
  IF typ='inventory' THEN
    IF NOT can_view THEN PERFORM stock_error('P0403','缺少库存查看权限'); END IF;
    uid:=CASE WHEN d ? 'unitId' THEN (d->>'unitId')::uuid ELSE stock_find_unit(lower(code)) END;
    SELECT * INTO u FROM units WHERE id=uid AND status<>'voided';
    IF NOT FOUND THEN PERFORM stock_error('P0404','未找到本店设备，请核对完整串码或设备标签'); END IF;
    IF u.status='repairing' THEN
      SELECT * INTO r FROM repair_orders WHERE unit_id=uid AND status NOT IN ('completed','cancelled') LIMIT 1;
    ELSIF u.status<>'in_stock' OR u.ownership<>'own' THEN
      PERFORM stock_error('P0409','仅本店自有的在库可售设备可以送修');
    END IF;
    code:=coalesce(u.imei1,u.serial_no,'');
    SELECT max(id) INTO last_v FROM inventory_ledger WHERE unit_id=uid;
    card:=jsonb_build_object('unitId',uid,'model',(SELECT name FROM models WHERE id=u.model_id),
      'color',u.attributes->'color','storage',u.attributes->'storage','ram',u.attributes->'ram',
      'grade',u.attributes->'grade','condition',u.condition_type,'status',u.status);
  ELSIF typ='external' THEN
    IF code<>'' THEN
      SELECT ro.* INTO r FROM repair_external_slots s JOIN repair_orders ro ON ro.id=s.order_id WHERE s.identifier=code;
      IF NOT FOUND THEN
        SELECT array_agg(id) INTO matches FROM units WHERE status NOT IN ('sold','returned','voided')
          AND (serial_no=code OR imei1=code OR imei2=code OR id::text=lower(code));
        IF cardinality(matches)>0 THEN
          RETURN jsonb_build_object('eligible',false,'issue','该串码属于门店业务库存，请从设备档案发起',
            'stockId',CASE WHEN can_view AND cardinality(matches)=1 THEN matches[1] END);
        END IF;
        IF EXISTS(SELECT FROM acceptance_items i JOIN acceptance_batches b ON b.id=i.batch_id JOIN purchase_orders p ON p.id=b.purchase_id
            WHERE i.result='fail' AND i.resolution IN ('none','dispute') AND i.unit_id IS NULL AND p.status<>'voided'
              AND code IN (i.imei1,i.imei2,i.serial_no)) THEN
          RETURN jsonb_build_object('eligible',false,'issue','该串码有待处理的验收异常');
        END IF;
      END IF;
    END IF;
    card:=jsonb_build_object('model',d->>'model');
  ELSE PERFORM stock_error('P0400','请选择维修来源'); END IF;
  IF r.id IS NOT NULL THEN
    RETURN jsonb_build_object('eligible',false,'issue','设备已有进行中的维修单',
      'repairId',CASE WHEN repair_visible(r,p_user) THEN r.id END);
  END IF;
  IF typ='inventory' AND u.status<>'in_stock' THEN PERFORM stock_error('P0409','设备当前不可送修'); END IF;
  card:=card||repair_display_code(code);
  hint:=repair_precedent(typ,uid,code,coalesce(d->>'phone',''),p_user,statement_timestamp());
  stamp:=md5(jsonb_build_array(actor,typ,card,code,last_v,d->>'phone',hint->>'id')::text);
  RETURN card||jsonb_build_object('today',today_v,'eligible',true,'intakeVersion',stamp,'previous',hint);
END $$;

REVOKE ALL ON FUNCTION repair_precedent(text,uuid,text,text,jsonb,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_precedent(text,uuid,text,text,jsonb,timestamptz) TO service_role;
REVOKE ALL ON FUNCTION api_repair_intake(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_repair_intake(jsonb,jsonb) TO service_role;
