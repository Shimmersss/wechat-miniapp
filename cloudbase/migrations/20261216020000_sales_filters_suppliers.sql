-- Only match fragments of identifiers visible to this caller. Exact scans remain supported.
CREATE FUNCTION stock_matches(device units, description text, keyword text, full_code boolean)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  term text;
  searchable text;
  serial text := upper(device.serial_no);
BEGIN
  IF nullif(trim(keyword),'') IS NULL THEN RETURN true; END IF;
  IF keyword = device.imei1 OR keyword = device.imei2 OR upper(keyword) = serial THEN RETURN true; END IF;
  searchable := regexp_replace(lower(concat_ws(' ', description, device.model_id,
    device.attributes->>'storage', device.attributes->>'ram', device.attributes->>'color',
    device.attributes->>'version', device.attributes->>'grade')), '[[:space:]/_-]+', '', 'g');
  FOR term IN SELECT regexp_split_to_table(lower(trim(keyword)), '[[:space:]]+') LOOP
    term := regexp_replace(term, '[/_-]+', '', 'g');
    IF term = '' THEN CONTINUE; END IF;
    IF strpos(searchable, term) > 0 OR (length(term) >= 6 AND strpos(replace(device.id::text,'-',''),term)>0)
      THEN CONTINUE; END IF;
    IF length(term) >= 3 AND (
      (full_code AND (strpos(device.imei1,term)>0 OR strpos(device.imei2,term)>0 OR strpos(lower(serial),term)>0))
      OR right(device.imei1,4) = term OR right(lower(serial),3) = term
    ) THEN CONTINUE; END IF;
    RETURN false;
  END LOOP;
  RETURN keyword ~ '[^[:space:]/_-]';
END $$;
REVOKE ALL ON FUNCTION stock_matches(units,text,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION stock_matches(units,text,text,boolean) TO service_role;

ALTER TABLE suppliers ADD COLUMN deleted_at timestamptz;
ALTER TABLE suppliers DROP CONSTRAINT suppliers_name_key;
DROP INDEX suppliers_name_ci;
CREATE UNIQUE INDEX suppliers_name_ci ON suppliers(lower(name)) WHERE deleted_at IS NULL;
ALTER TABLE suppliers ADD CONSTRAINT deleted_supplier_inactive CHECK (deleted_at IS NULL OR NOT active);

DO $migration$
DECLARE
  rule record;
  definition text;
BEGIN
  FOR rule IN SELECT * FROM (VALUES
    ('stock_purchase(text,jsonb,jsonb,jsonb,text)',
     $old$FROM suppliers WHERE (NOT d ? 'keyword'$old$,
     $new$FROM suppliers WHERE deleted_at IS NULL AND (NOT d ? 'keyword'$new$),
    ('stock_purchase(text,jsonb,jsonb,jsonb,text)',
     $old$WHEN 'suppliers.create','suppliers.update' THEN$old$,
     $new$WHEN 'suppliers.delete' THEN
      IF u->>'role' IS DISTINCT FROM 'boss' OR NOT stock_can(u,'supplier')
        OR NOT EXISTS (SELECT 1 FROM staff WHERE user_id=(u->>'id')::uuid AND role_key='boss' AND status='active') THEN
        PERFORM stock_error('P0403','仅老板可以删除供应商');
      END IF;
      SELECT * INTO old FROM suppliers WHERE id=target FOR UPDATE;
      IF NOT FOUND THEN PERFORM stock_error('P0404','供应商不存在'); END IF;
      IF old.deleted_at IS NULL THEN
        UPDATE suppliers SET active=false, deleted_at=now() WHERE id=target;
        PERFORM stock_audit(u,req,'删除供应商',target::text,jsonb_build_object('active',old.active),
          jsonb_build_object('deleted',true),stock_text(d->'reason','删除原因',200));
      END IF;
      RETURN jsonb_build_object('id',target,'deleted',true);
 WHEN 'suppliers.create','suppliers.update' THEN$new$),
    ('stock_purchase(text,jsonb,jsonb,jsonb,text)',
     $old$SELECT * INTO old FROM suppliers WHERE id=target FOR UPDATE; IF NOT FOUND$old$,
     $new$SELECT * INTO old FROM suppliers WHERE id=target AND deleted_at IS NULL FOR UPDATE; IF NOT FOUND$new$),
    ('stock_purchase(text,jsonb,jsonb,jsonb,text)',
     $old$FROM suppliers WHERE id=sid AND active)$old$,
     $new$FROM suppliers WHERE id=sid AND active FOR SHARE)$new$),
    ('stock_insert(jsonb,jsonb,jsonb)',
     $old$SELECT * INTO supplier FROM suppliers WHERE id=sid;$old$,
     $new$SELECT * INTO supplier FROM suppliers WHERE id=sid FOR SHARE;$new$),
    ('stock_insert(jsonb,jsonb,jsonb)',
     $old$WHERE lower(name)=lower(attrs->>'supplier') AND active;$old$,
     $new$WHERE lower(name)=lower(attrs->>'supplier') AND active FOR SHARE;$new$),
    ('stock_inventory(text,jsonb,jsonb,jsonb,text)',
     $old$m.name ILIKE '%'||(d->>'keyword')||'%' OR lower(u.attributes->>'ram')=lower(d->>'keyword') OR u.id::text=d->>'keyword' OR u.imei1=d->>'keyword' OR u.imei2=d->>'keyword' OR u.serial_no=upper(d->>'keyword')$old$,
     $new$stock_matches(ROW(u.*)::units,concat_ws(' ',m.brand,m.name),d->>'keyword',stock_can($4,'fullImei'))$new$),
    ('api_sales(text,jsonb,jsonb,jsonb,text)',
     $old$so.no ILIKE '%'||(d->>'keyword')||'%' OR so.customer ILIKE '%'||(d->>'keyword')||'%'$old$,
     $new$strpos(lower(so.no),lower(d->>'keyword'))>0 OR strpos(lower(so.customer),lower(d->>'keyword'))>0
      OR EXISTS (SELECT 1 FROM sales_items si JOIN units device ON device.id=si.unit_id
        JOIN models m ON m.id=device.model_id WHERE si.order_id=so.id
        AND stock_matches(device,concat_ws(' ',m.brand,si.name,si.spec),d->>'keyword',stock_can(p_user,'fullImei')))$new$),
    ('api_sales(text,jsonb,jsonb,jsonb,text)',
     $old$'total',(SELECT count(*) FROM filtered)) INTO result_v FROM rows;$old$,
     $new$'total',(SELECT count(*) FROM filtered),
      'summary',(SELECT jsonb_build_object('qty',count(*),'gross',coalesce(sum(price),0),
        'refund',coalesce(sum(refunded),0),'net',coalesce(sum(price-refunded),0))
        FROM filtered f CROSS JOIN LATERAL jsonb_to_recordset(f.raw->'items') AS line(price numeric,refunded numeric))
      ) INTO result_v FROM rows;$new$)
  ) AS rules(signature, before_text, after_text)
  LOOP
    SELECT pg_get_functiondef(('public.' || rule.signature)::regprocedure) INTO definition;
    IF (length(definition) - length(replace(definition, rule.before_text, ''))) <> length(rule.before_text) THEN
      RAISE EXCEPTION 'Unexpected function definition for %: %', rule.signature, rule.before_text;
    END IF;
    EXECUTE replace(definition, rule.before_text, rule.after_text);
  END LOOP;
END
$migration$;

-- Rank sales before filtering dates to avoid counting an earlier resale.
CREATE FUNCTION api_filtered_sales_units(p_mode text, p_day date, p_filters jsonb, p_limit integer, p_offset integer, p_user jsonb)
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
    SELECT c.* FROM candidates c
    JOIN units device ON device.id=c.unit_id JOIN models m ON m.id=device.model_id
    WHERE (p_mode = 'day' OR c.latest = 1)
      AND (p_filters->>'from' IS NULL OR c.created_at >= (p_filters->>'from')::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND (p_filters->>'to' IS NULL OR c.created_at < ((p_filters->>'to')::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND (p_filters->>'keyword' IS NULL OR strpos(lower(c.no),lower(p_filters->>'keyword'))>0
        OR stock_matches(device,concat_ws(' ',m.brand,c.name,c.spec),p_filters->>'keyword',see_code))
  ), paged AS (
    SELECT * FROM matches ORDER BY created_at DESC, id DESC LIMIT p_limit OFFSET p_offset
  ), amounts AS (
    SELECT p.*, coalesce(r.amount, 0) AS refunded, coalesce(r.returned, false) AS returned
    FROM matches p LEFT JOIN LATERAL (
      SELECT sum(ri.amount) AS amount, bool_or(rf.kind = 'return') AS returned
      FROM sales_refund_items ri JOIN sales_refunds rf ON rf.id = ri.refund_id
      WHERE ri.sale_item_id = p.id
    ) r ON true
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM matches),
    'summary', (
      SELECT jsonb_build_object('gross', coalesce(sum(price), 0),
        'refund', coalesce(sum(refunded), 0), 'net', coalesce(sum(price - refunded), 0))
      FROM amounts
    ),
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

REVOKE ALL ON FUNCTION api_filtered_sales_units(text,date,jsonb,integer,integer,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_filtered_sales_units(text,date,jsonb,integer,integer,jsonb) TO service_role;
