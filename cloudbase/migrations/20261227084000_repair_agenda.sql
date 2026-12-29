-- 维修看板不打包照片、维修事件、成本与支付记录。没有约定日期的旧单沿用开单七天后跟进的口径。
CREATE INDEX repair_recent_external ON public.repair_orders(identifier,phone,completed_at DESC)
  WHERE kind='external' AND status='completed' AND identifier<>'';
CREATE INDEX repair_recent_unit ON public.repair_orders(unit_id,completed_at DESC)
  WHERE kind='inventory' AND status='completed';
CREATE INDEX repair_events_actor_key ON public.repair_events(actor_id,request_key);

CREATE FUNCTION public.repair_follow_day(r repair_orders) RETURNS date
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT coalesce(r.expected_date,(r.created_at AT TIME ZONE 'Asia/Shanghai')::date+7)
$$;
CREATE FUNCTION public.repair_visible(r repair_orders,u jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT coalesce(nullif(u->>'staffNo','') IS NOT NULL AND u->'permissions' ?| ARRAY['repair:handle','repair:cash','repair:quote']
    AND (u->'permissions' ?| ARRAY['repair:assign','repair:cash','repair:quote'] OR r.engineer_id=(u->>'id')::uuid),false)
$$;
CREATE FUNCTION public.repair_display_code(v text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT CASE WHEN nullif(v,'') IS NULL THEN '{}'::jsonb
    WHEN v ~ '^[0-9]{15}$' THEN jsonb_build_object('imeiMasked',left(v,2)||'****'||right(v,4))
    ELSE jsonb_build_object('serialMasked',stock_mask_serial(v)) END
$$;

CREATE FUNCTION public.api_repair_agenda(p_data jsonb,p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; actor uuid:=(p_user->>'id')::uuid;
  today_v date:=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  all_scope boolean:=p_user->'permissions' ?| ARRAY['repair:assign','repair:cash','repair:quote'];
  full_code boolean:=stock_can(p_user,'fullImei'); kind_v text:=nullif(d->>'kind','');
  engineer uuid:=nullif(d->>'engineerId','')::uuid;
  words text[]:=regexp_split_to_array(lower(coalesce(d->>'keyword','')),'[[:space:]]+');
  area text:=coalesce(d->>'bucket','active'); sorting text:=coalesce(d->>'sort','priority');
  pg int:=(d->>'page')::int; lim int:=(d->>'pageSize')::int;
  team jsonb; response jsonb;
BEGIN
  PERFORM repair_guard(p_user,NULL);
  IF all_scope THEN
    WITH visible AS (
      SELECT engineer_id id,count(*) FILTER(WHERE status NOT IN ('completed','cancelled')) open_n,
        count(*) FILTER(WHERE status NOT IN ('completed','cancelled') AND repair_follow_day(ro)<today_v) late
      FROM repair_orders ro WHERE engineer_id IS NOT NULL GROUP BY engineer_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.user_id,'name',s.name,
      'open',coalesce(v.open_n,0),'overdue',coalesce(v.late,0),'active',s.status='active')
      ORDER BY s.status='active' DESC,coalesce(v.late,0) DESC,coalesce(v.open_n,0) DESC,s.name,s.id),'[]')
      INTO team FROM staff s LEFT JOIN visible v ON s.user_id=v.id
      WHERE (s.role_key='engineer' AND s.status='active') OR v.id IS NOT NULL;
  END IF;
  WITH scope AS MATERIALIZED (
    SELECT r.id,r.status,r.created_at,r.updated_at,r.engineer_id,r.kind,r.waiting_parts,
      r.status NOT IN ('completed','cancelled') AS active,repair_follow_day(r)-today_v AS left_days
    FROM repair_orders r
    WHERE (all_scope OR r.engineer_id=actor) AND (engineer IS NULL OR r.engineer_id=engineer)
      AND (kind_v IS NULL OR r.kind=kind_v)
      AND NOT EXISTS(
        SELECT FROM unnest(words) w(word) WHERE word<>''
          AND strpos(lower(concat_ws(' ',r.no,r.customer,right(r.phone,4),r.model,r.fault,r.unit_id::text)),word)=0
          AND NOT coalesce(CASE WHEN full_code THEN strpos(lower(r.identifier),word)>0
            WHEN r.identifier ~ '^[0-9]{15}$' THEN right(r.identifier,4)=word
            ELSE length(r.identifier)>=6 AND lower(right(r.identifier,3))=word END,false)
          AND NOT EXISTS(SELECT FROM units u WHERE u.id=r.unit_id AND (
            full_code AND (strpos(lower(u.serial_no),word)>0 OR strpos(u.imei2,word)>0) OR
            NOT full_code AND (length(u.serial_no)>=6 AND lower(right(u.serial_no,3))=word OR right(u.imei2,4)=word)))
      )
  ), matches AS (
    SELECT *,CASE WHEN NOT active THEN 5 WHEN left_days<0 THEN 0 WHEN left_days=0 THEN 1
      WHEN engineer_id IS NULL THEN 2 WHEN waiting_parts THEN 3 ELSE 4 END urgency
    FROM scope WHERE CASE area WHEN 'all' THEN true WHEN 'active' THEN active
      WHEN 'overdue' THEN active AND left_days<0 WHEN 'today' THEN active AND left_days=0
      WHEN 'unassigned' THEN active AND engineer_id IS NULL WHEN 'waiting' THEN active AND waiting_parts
      WHEN 'mine' THEN active AND engineer_id=actor ELSE status=area END
  ), batch AS (
    SELECT id,row_number() OVER priority pos FROM matches
    WINDOW priority AS (ORDER BY CASE WHEN sorting='priority' THEN urgency END,
      CASE WHEN sorting='priority' AND active THEN left_days END,CASE WHEN sorting='old' THEN created_at END,
      CASE WHEN sorting='new' THEN created_at END DESC,updated_at DESC,id)
    ORDER BY pos OFFSET (pg-1)*lim LIMIT lim
  )
  SELECT jsonb_build_object('page',pg,'pageSize',lim,'total',(SELECT count(*) FROM matches),'today',today_v,
    'team',coalesce(team,'[]'),'allScope',all_scope,
    'counts',(SELECT jsonb_build_object('all',count(*),'active',count(*) FILTER(WHERE active),
      'mine',count(*) FILTER(WHERE active AND engineer_id=actor),'overdue',count(*) FILTER(WHERE active AND left_days<0),
      'today',count(*) FILTER(WHERE active AND left_days=0),'unassigned',count(*) FILTER(WHERE active AND engineer_id IS NULL),
      'waiting',count(*) FILTER(WHERE active AND waiting_parts),
      'pending_confirm',count(*) FILTER(WHERE status='pending_confirm'),'pending_pickup',count(*) FILTER(WHERE status='pending_pickup'),
      'completed',count(*) FILTER(WHERE status='completed'),'cancelled',count(*) FILTER(WHERE status='cancelled'))
      FROM scope),
    'list',coalesce(jsonb_agg(jsonb_build_object('id',r.id,'no',r.no,'kind',r.kind,'model',r.model,'customer',r.customer,
      'phoneTail',right(r.phone,4),'fault',left(r.fault,120),'status',r.status,'waitingParts',r.waiting_parts,
      'assigned',r.engineer_id IS NOT NULL,'engineer',e.name,'expectedAt',r.expected_date,'daysLeft',repair_follow_day(r)-today_v,
      'createdAt',r.created_at,'updatedAt',r.updated_at,'completedAt',r.completed_at,'version',r.version,
      'appearanceCount',(SELECT count(*) FROM repair_files WHERE order_id=r.id AND purpose='appearance'))
      ||repair_display_code(coalesce(nullif(r.identifier,''),u.serial_no)) ORDER BY b.pos),'[]')) INTO response
  FROM batch b JOIN repair_orders r ON r.id=b.id LEFT JOIN staff e ON e.user_id=r.engineer_id LEFT JOIN units u ON u.id=r.unit_id;
  RETURN response;
END $$;

REVOKE ALL ON FUNCTION repair_follow_day(repair_orders) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_follow_day(repair_orders) TO service_role;
REVOKE ALL ON FUNCTION repair_visible(repair_orders,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_visible(repair_orders,jsonb) TO service_role;
REVOKE ALL ON FUNCTION repair_display_code(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION repair_display_code(text) TO service_role;
REVOKE ALL ON FUNCTION api_repair_agenda(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_repair_agenda(jsonb,jsonb) TO service_role;
