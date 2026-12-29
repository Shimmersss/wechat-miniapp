-- Retain sale, refund and stock history while archiving currently sold units.
ALTER TABLE units ADD COLUMN sold_archived_at timestamptz
  CHECK (sold_archived_at IS NULL OR status = 'sold');
CREATE INDEX sales_refund_items_sale_item_idx ON sales_refund_items (sale_item_id);

CREATE FUNCTION reset_sold_archive() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.status <> 'sold' THEN NEW.sold_archived_at := NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reset_sold_archive BEFORE UPDATE OF status ON units
FOR EACH ROW WHEN (OLD.sold_archived_at IS NOT NULL) EXECUTE FUNCTION reset_sold_archive();
REVOKE ALL ON FUNCTION reset_sold_archive() FROM PUBLIC, anon, authenticated;

CREATE FUNCTION api_sold_archive(p_id uuid, p_data jsonb, p_user jsonb, p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  current_unit units;
  archived boolean;
  why text;
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL OR p_user->>'role' IS DISTINCT FROM 'boss'
      OR NOT coalesce(p_user->'permissions' ? 'inventory:view', false) THEN
    PERFORM stock_error('P0403', '仅老板账号可以归档或恢复已售设备');
  END IF;
  IF jsonb_typeof(p_data->'archived') IS DISTINCT FROM 'boolean' THEN
    PERFORM stock_error('P0400', '归档状态无效');
  END IF;
  archived := (p_data->>'archived')::boolean;
  why := stock_text(p_data->'reason', '操作原因', 200);
  SELECT * INTO current_unit FROM units WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM stock_error('P0404', '设备不存在'); END IF;
  IF current_unit.status <> 'sold' OR current_unit.ownership <> 'own' THEN
    PERFORM stock_error('P0409', '仅可归档或恢复已售自有设备');
  END IF;
  IF p_data->>'cycle' IS DISTINCT FROM stock_restock_token(p_id) THEN
    PERFORM stock_error('P0409', '设备流水已更新，请刷新后核对');
  END IF;
  IF (current_unit.sold_archived_at IS NOT NULL) <> archived THEN
    UPDATE units SET sold_archived_at = CASE WHEN archived THEN now() END WHERE id = p_id;
    PERFORM stock_audit(p_user, p_request_id,
      CASE WHEN archived THEN '归档已售设备' ELSE '恢复已售设备' END, p_id::text,
      jsonb_build_object('archived', NOT archived), jsonb_build_object('archived', archived), why);
  END IF;
  RETURN jsonb_build_object('id', p_id, 'archived', archived);
END $$;

-- A business day is the local sale date. Amounts are the sale snapshot and all
-- refunds against that line, including refunds processed on subsequent days.
CREATE FUNCTION api_sales_units(p_mode text, p_day date, p_limit integer, p_offset integer, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  result jsonb;
  from_time timestamptz := p_day::timestamp AT TIME ZONE 'Asia/Shanghai';
  to_time timestamptz := (p_day + 1)::timestamp AT TIME ZONE 'Asia/Shanghai';
  see_code boolean := stock_can(p_user, 'fullImei');
  see_inventory boolean := coalesce(p_user->'permissions' ? 'inventory:view', false);
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL
      OR NOT coalesce(p_user->'permissions' ?| ARRAY['stats:view','sales:create','sales:refund'], false)
      OR (p_mode IN ('sold','archived') AND NOT see_inventory) THEN
    PERFORM stock_error('P0403', '无权限查看设备成交明细');
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('day','sold','archived') OR (p_mode = 'day' AND p_day IS NULL)
      OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset < 0 THEN
    PERFORM stock_error('P0400', '明细筛选参数无效');
  END IF;
  WITH candidates AS (
    SELECT i.id, i.order_id, i.unit_id, i.name, i.spec, i.price, o.no, o.seller_id, o.created_at,
      u.status, u.sold_archived_at, u.imei1, u.serial_no,
      row_number() OVER (PARTITION BY i.unit_id ORDER BY o.created_at DESC, i.id DESC) AS latest
    FROM sales_orders o
    JOIN sales_items i ON i.order_id = o.id
    LEFT JOIN units u ON u.id = i.unit_id
    WHERE CASE WHEN p_mode = 'day' THEN o.created_at >= from_time AND o.created_at < to_time
      ELSE u.status = 'sold' AND ((u.sold_archived_at IS NOT NULL) = (p_mode = 'archived')) END
  ), matches AS (
    SELECT * FROM candidates WHERE p_mode = 'day' OR latest = 1
  ), paged AS (
    SELECT * FROM matches ORDER BY created_at DESC, id DESC LIMIT p_limit OFFSET p_offset
  ), lines_to_price AS (
    SELECT * FROM matches WHERE p_mode = 'day'
    UNION ALL
    SELECT * FROM paged WHERE p_mode <> 'day'
  ), amounts AS (
    SELECT p.*, coalesce(r.amount, 0) AS refunded, coalesce(r.returned, false) AS returned
    FROM lines_to_price p LEFT JOIN LATERAL (
      SELECT sum(ri.amount) AS amount, bool_or(rf.kind = 'return') AS returned
      FROM sales_refund_items ri JOIN sales_refunds rf ON rf.id = ri.refund_id
      WHERE ri.sale_item_id = p.id
    ) r ON true
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM matches),
    'summary', CASE WHEN p_mode = 'day' THEN (
      SELECT jsonb_build_object('gross', coalesce(sum(price), 0),
        'refund', coalesce(sum(refunded), 0), 'net', coalesce(sum(price - refunded), 0))
      FROM amounts
    ) END,
    'rows', coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id', id, 'orderId', order_id, 'unitId', unit_id, 'name', name, 'spec', spec,
      'no', no, 'seller', stock_operator(seller_id),
      'soldAt', to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI'), 'price', price,
      'refunded', refunded, 'net', price - refunded, 'returned', returned,
      'archived', sold_archived_at IS NOT NULL, 'canOpenUnit', see_inventory AND status IS NOT NULL AND status <> 'voided',
      'imeiMasked', CASE WHEN imei1 IS NOT NULL THEN left(imei1,2) || '****' || right(imei1,4) END,
      'serialMasked', stock_mask_serial(serial_no),
      'imei1', CASE WHEN see_code THEN imei1 END, 'serialNo', CASE WHEN see_code THEN serial_no END
    )) ORDER BY created_at DESC, id DESC), '[]'::jsonb))
  INTO result FROM amounts WHERE id IN (SELECT id FROM paged);
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION api_sold_archive(uuid,jsonb,jsonb,text), api_sales_units(text,date,integer,integer,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_sold_archive(uuid,jsonb,jsonb,text), api_sales_units(text,date,integer,integer,jsonb)
  TO service_role;

-- Extend existing RPCs in place, requiring each targeted fragment before applying.
DO $migration$
DECLARE
  rule record;
  definition text;
BEGIN
  FOR rule IN SELECT * FROM (VALUES
    ('api_stock_label(uuid,jsonb)',
     $old$'shopWarranty', attrs->'shopWarranty',$old$,
     $new$'shopWarranty', attrs->'shopWarranty',
    'warrantyUntil', attrs->'warrantyUntil',
    'condition', row_v.condition_type,
    'activation', attrs->'activation',
    'networkLock', attrs->'networkLock',
    'repairStatus', attrs->'repairStatus',$new$),
    ('stock_inventory(text,jsonb,jsonb,jsonb,text)',
     $old$JOIN models m ON m.id=u.model_id WHERE u.status<>'voided' AND (NOT d ? 'status'$old$,
     $new$JOIN models m ON m.id=u.model_id WHERE u.status<>'voided' AND u.sold_archived_at IS NULL AND (NOT d ? 'status'$new$),
    ('stock_inventory(text,jsonb,jsonb,jsonb,text)',
     $old$FROM units WHERE status<>'voided' GROUP BY status$old$,
     $new$FROM units WHERE status<>'voided' AND sold_archived_at IS NULL GROUP BY status$new$),
    ('stock_inventory(text,jsonb,jsonb,jsonb,text)',
     $old$jsonb_build_object('all',(SELECT count(*) FROM units WHERE status<>'voided'))$old$,
     $new$jsonb_build_object('all',(SELECT count(*) FROM units WHERE status<>'voided' AND sold_archived_at IS NULL))$new$),
    ('api_stock_unit_edit(uuid,jsonb,jsonb,text)',
     $old$  IF current_unit.status <> 'in_stock' OR current_unit.ownership <> 'own' THEN
    PERFORM stock_error('P0409', '仅可编辑在库自有设备，请刷新库存');
  END IF;$old$,
     $new$  IF current_unit.status = 'sold' AND current_unit.ownership = 'own' THEN
    IF p_user->>'role' IS DISTINCT FROM 'boss' THEN
      PERFORM stock_error('P0403', '仅老板账号可以编辑已售设备资料');
    END IF;
    edit_cost := false;
  ELSIF current_unit.status <> 'in_stock' OR current_unit.ownership <> 'own' THEN
    PERFORM stock_error('P0409', '仅可编辑在库或已售自有设备，请刷新库存');
  END IF;$new$),
    ('api_label_template(text,jsonb,jsonb,text)',
     $old$    SELECT * INTO current_row FROM label_templates WHERE id = 'default' FOR UPDATE;$old$,
     $new$    PERFORM pg_advisory_xact_lock(hashtext('label_templates:default'));
    SELECT * INTO current_row FROM label_templates WHERE id = 'default' FOR UPDATE;$new$),
    ('api_shop_home_content(text,jsonb,jsonb,text)',
     $old$    SELECT * INTO current_row FROM shop_home_settings WHERE id = 'default' FOR UPDATE;$old$,
     $new$    PERFORM pg_advisory_xact_lock(hashtext('shop_home_settings:default'));
    SELECT * INTO current_row FROM shop_home_settings WHERE id = 'default' FOR UPDATE;$new$)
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
