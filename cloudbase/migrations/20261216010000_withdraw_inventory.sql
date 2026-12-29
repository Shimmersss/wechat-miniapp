-- Order by the numeric ledger ID before returning it as a string.
CREATE OR REPLACE FUNCTION stock_restock_token(unit_id_v uuid) RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT coalesce((SELECT ledger.id::text FROM inventory_ledger ledger
    WHERE ledger.unit_id = unit_id_v ORDER BY ledger.id DESC LIMIT 1),'')
$$;

CREATE FUNCTION api_stock_withdrawal(p_id uuid, p_data jsonb, p_user jsonb, p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  current_unit units;
  next_status text;
  why text;
  operation text;
  actor uuid := (p_user->>'id')::uuid;
  closed_flags jsonb := '{"showInShop":false,"sharePeer":false,"shareAgent":false}';
BEGIN
  IF p_user->>'role' IS DISTINCT FROM 'boss'
      OR NOT coalesce(p_user->'permissions' ? 'inventory:view', false)
      OR NOT EXISTS (SELECT 1 FROM staff WHERE user_id = actor AND status = 'active' AND role_key = 'boss') THEN
    PERFORM stock_error('P0403', '仅老板账号可以移出或恢复可售库存');
  END IF;
  IF jsonb_typeof(p_data->'withdrawn') IS DISTINCT FROM 'boolean' THEN
    PERFORM stock_error('P0400', '库存操作参数无效');
  END IF;
  next_status := CASE WHEN (p_data->>'withdrawn')::boolean THEN 'withdrawn' ELSE 'in_stock' END;
  operation := CASE WHEN next_status = 'withdrawn' THEN '移出可售库存' ELSE '恢复可售库存' END;
  why := stock_text(p_data->'reason', '操作原因', 200);
  SELECT * INTO current_unit FROM units WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM stock_error('P0404', '设备不存在'); END IF;
  IF current_unit.ownership <> 'own' OR current_unit.status NOT IN ('in_stock', 'withdrawn')
      OR EXISTS (SELECT 1 FROM loan_active_units WHERE unit_id = p_id) THEN
    PERFORM stock_error('P0409', '设备当前状态不能移出或恢复可售库存');
  END IF;
  IF p_data->'cycle' IS DISTINCT FROM to_jsonb(stock_restock_token(p_id)) THEN
    PERFORM stock_error('P0409', '设备流水已更新，请刷新后核对');
  END IF;
  IF current_unit.status <> next_status THEN
    UPDATE units SET status = next_status, share_flags = closed_flags, price_version = price_version + 1
      WHERE id = p_id;
    INSERT INTO inventory_ledger(unit_id,from_status,to_status,doc_type,doc_id,operator_id,reason)
      VALUES(p_id,current_unit.status,next_status,'inventory_withdrawal',p_id::text,actor,why);
    PERFORM stock_audit(p_user,p_request_id,operation,p_id::text,
      jsonb_build_object('status',current_unit.status,'shareFlags',current_unit.share_flags),
      jsonb_build_object('status',next_status,'shareFlags',closed_flags),why);
  END IF;
  RETURN jsonb_build_object('id',p_id,'status',next_status);
END $$;

REVOKE ALL ON FUNCTION api_stock_withdrawal(uuid,jsonb,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_stock_withdrawal(uuid,jsonb,jsonb,text) TO service_role;

-- Opening a stocktake preserves the original rows. Closing records any unscanned
-- device that has left its scope as a change instead of counting it as missing.
DO $migration$
DECLARE
  rule record;
  definition text;
BEGIN
  FOR rule IN SELECT * FROM (VALUES
    ('stock_unit_can_void(units)',
     $old$
    AND NOT EXISTS (
      SELECT 1 FROM stocktake_session_units i
      JOIN stocktake_sessions s ON s.id = i.session_id
      WHERE i.unit_id = target.id AND s.status = 'open'
    )$old$, ''),
    ('stock_inventory(text,jsonb,jsonb,jsonb,text)',
     $old$AND u.sold_archived_at IS NULL AND (NOT d ? 'status'$old$,
     $new$AND u.sold_archived_at IS NULL AND (u.status<>'withdrawn' OR d->>'status'='withdrawn') AND (NOT d ? 'status'$new$),
    ('stock_inventory(text,jsonb,jsonb,jsonb,text)',
     $old$jsonb_build_object('all',(SELECT count(*) FROM units WHERE status<>'voided' AND sold_archived_at IS NULL))$old$,
     $new$jsonb_build_object('all',(SELECT count(*) FROM units WHERE status NOT IN ('voided','withdrawn') AND sold_archived_at IS NULL))$new$),
    ('stock_inventory(text,jsonb,jsonb,jsonb,text)',
     $old$CASE WHEN u->>'role'='boss' THEN stock_unit_can_void(row_v) ELSE false END);$old$,
     $new$CASE WHEN u->>'role'='boss' THEN stock_unit_can_void(row_v) ELSE false END,
      'withdrawalCycle',CASE WHEN u->>'role'='boss' AND row_v.ownership='own'
        AND row_v.status IN ('in_stock','withdrawn')
        AND NOT EXISTS (SELECT 1 FROM loan_active_units WHERE unit_id=uid)
        THEN stock_restock_token(uid) END);$new$)
  ) AS rules(signature, before_text, after_text)
  LOOP
    SELECT pg_get_functiondef(('public.' || rule.signature)::regprocedure) INTO definition;
    IF (length(definition) - length(replace(definition, rule.before_text, ''))) <> length(rule.before_text) THEN
      RAISE EXCEPTION 'Unexpected function definition for %', rule.signature;
    END IF;
    EXECUTE replace(definition, rule.before_text, rule.after_text);
  END LOOP;
END
$migration$;
