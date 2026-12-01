-- 商城综合排序可在后台编辑：老板按优先级排列规则（手动置顶、上架时间、品牌顺序、浏览热度、价格）。
-- 顾客、同行共用一套；只影响综合排序，价格升降序不变。未设置时为“置顶 → 新上架”，与原排序一致。
CREATE TABLE shop_sort_settings (
  id text PRIMARY KEY CHECK (id = 'default'),
  config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object' AND length(config::text) <= 4000),
  version integer NOT NULL CHECK (version > 0),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE shop_pins (
  unit_id uuid PRIMARY KEY REFERENCES units(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position > 0),
  pinned_by uuid REFERENCES users(id),
  pinned_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE shop_sort_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_pins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shop_sort_settings, shop_pins FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON shop_sort_settings TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON shop_pins TO service_role;
-- 浏览热度按设备统计近期商品页访问。
CREATE INDEX visit_events_unit_pv ON visit_events (unit_id, created_at) WHERE type = 'pv' AND unit_id IS NOT NULL;

/** 启用的规则（按优先级），每条附带品牌顺序；未设置时为置顶 → 新上架。 */
CREATE FUNCTION shop_sort_rules() RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM shop_sort_settings WHERE id = 'default') THEN
    (SELECT coalesce(jsonb_agg(r.rule || jsonb_build_object('brandOrder', coalesce(s.config->'brandOrder', '[]'::jsonb))
              ORDER BY r.n) FILTER (WHERE (r.rule->>'enabled')::boolean IS TRUE), '[]'::jsonb)
     FROM shop_sort_settings s, jsonb_array_elements(s.config->'rules') WITH ORDINALITY AS r(rule, n)
     WHERE s.id = 'default')
  ELSE '[{"key":"pinned"},{"key":"newest","dir":"desc"}]'::jsonb END
$$;

CREATE FUNCTION shop_sort_view_days() RETURNS integer LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(shop_sort_rules()) r WHERE r->>'key' = 'views')
    THEN coalesce((SELECT (config->>'viewDays')::integer FROM shop_sort_settings WHERE id = 'default'), 7)
    ELSE 0 END
$$;

/** 单条规则的排序键，越小越靠前；规则缺失时为 0（不影响顺序）。 */
CREATE FUNCTION shop_sort_key(rule jsonb, pin integer, brand text, created timestamptz, views bigint, price numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE SECURITY INVOKER AS $$
  SELECT CASE rule->>'key'
    WHEN 'pinned' THEN coalesce(pin, 1000000000)::numeric
    WHEN 'brand' THEN coalesce((SELECT o.n FROM jsonb_array_elements_text(rule->'brandOrder') WITH ORDINALITY AS o(v, n)
                                 WHERE o.v = brand LIMIT 1), 1000000)::numeric
    WHEN 'newest' THEN CASE WHEN rule->>'dir' = 'asc' THEN 1 ELSE -1 END * extract(epoch FROM created)::numeric
    WHEN 'views' THEN -coalesce(views, 0)::numeric
    WHEN 'price' THEN CASE WHEN rule->>'dir' = 'desc' THEN -price ELSE price END
    ELSE 0 END
$$;

-- 在已部署的 api_shop_units 上替换综合排序段；未精确匹配即中止。
DO $migration$
DECLARE
  definition text;
  old_order text := $q$      f.created_at DESC, f.id) AS ord
    FROM filtered f
$q$;
  new_order text := $q$      CASE WHEN coalesce(p ->> 'sort', '') = '' THEN shop_sort_key(sr.rules -> 0, sp.position, f.brand, f.created_at, sv.n, f.price) END,
      CASE WHEN coalesce(p ->> 'sort', '') = '' THEN shop_sort_key(sr.rules -> 1, sp.position, f.brand, f.created_at, sv.n, f.price) END,
      CASE WHEN coalesce(p ->> 'sort', '') = '' THEN shop_sort_key(sr.rules -> 2, sp.position, f.brand, f.created_at, sv.n, f.price) END,
      CASE WHEN coalesce(p ->> 'sort', '') = '' THEN shop_sort_key(sr.rules -> 3, sp.position, f.brand, f.created_at, sv.n, f.price) END,
      CASE WHEN coalesce(p ->> 'sort', '') = '' THEN shop_sort_key(sr.rules -> 4, sp.position, f.brand, f.created_at, sv.n, f.price) END,
      f.created_at DESC, f.id) AS ord
    FROM filtered f
    CROSS JOIN (SELECT shop_sort_rules() AS rules, shop_sort_view_days() AS view_days) sr
    LEFT JOIN shop_pins sp ON sp.unit_id = f.id
    LEFT JOIN (
      SELECT ve.unit_id, count(*) AS n FROM visit_events ve
      WHERE ve.type = 'pv' AND ve.unit_id IS NOT NULL AND shop_sort_view_days() > 0
        AND ve.created_at >= now() - make_interval(days => shop_sort_view_days())
      GROUP BY ve.unit_id
    ) sv ON sv.unit_id = f.id::text
$q$;
BEGIN
  SELECT pg_get_functiondef('public.api_shop_units(jsonb)'::regprocedure) INTO definition;
  IF (length(definition) - length(replace(definition, old_order, ''))) / length(old_order) <> 1 THEN
    RAISE EXCEPTION 'api_shop_units: ordering clause not found exactly once';
  END IF;
  EXECUTE replace(definition, old_order, new_order);
END
$migration$;

CREATE FUNCTION api_shop_sort(p_action text, p_data jsonb, p_user jsonb, p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  current_row shop_sort_settings;
  next_version integer;
  ids uuid[];
  before_pins jsonb;
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL OR p_user->>'role' IS DISTINCT FROM 'boss' THEN
    PERFORM stock_error('P0403', '仅老板账号可以设置商城排序');
  END IF;
  IF p_action = 'get' THEN
    SELECT * INTO current_row FROM shop_sort_settings WHERE id = 'default';
    RETURN jsonb_build_object(
      'config', coalesce(current_row.config, '{}'::jsonb),
      'version', coalesce(current_row.version, 0),
      'brands', coalesce((SELECT jsonb_agg(jsonb_build_object('value', b.brand, 'label', b.label) ORDER BY b.label)
        FROM (SELECT m.brand, min(m.brand_label) AS label FROM models m WHERE nullif(m.brand, '') IS NOT NULL GROUP BY m.brand) b), '[]'::jsonb),
      'pins', coalesce((SELECT jsonb_agg(jsonb_build_object('unitId', u.id, 'name', m.name, 'storage', u.attributes->'storage',
          'color', u.attributes->'color', 'status', u.status, 'imeiMasked', left(u.imei1, 2) || '****' || right(u.imei1, 4))
          ORDER BY sp.position)
        FROM shop_pins sp JOIN units u ON u.id = sp.unit_id JOIN models m ON m.id = u.model_id), '[]'::jsonb));
  ELSIF p_action = 'save' THEN
    IF jsonb_typeof(p_data->'config') IS DISTINCT FROM 'object'
        OR jsonb_typeof(p_data->'version') IS DISTINCT FROM 'number' THEN
      PERFORM stock_error('P0400', '排序设置参数无效');
    END IF;
    SELECT * INTO current_row FROM shop_sort_settings WHERE id = 'default' FOR UPDATE;
    IF coalesce(current_row.version, 0) <> (p_data->>'version')::integer THEN
      PERFORM stock_error('P0409', '排序设置已被修改，请刷新后再保存');
    END IF;
    next_version := coalesce(current_row.version, 0) + 1;
    INSERT INTO shop_sort_settings(id, config, version, updated_by, updated_at)
    VALUES ('default', p_data->'config', next_version, (p_user->>'id')::uuid, now())
    ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, version = EXCLUDED.version,
      updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
    PERFORM stock_audit(p_user, p_request_id, '修改商城排序', 'shop-sort', current_row.config, p_data->'config', '');
    RETURN jsonb_build_object('config', p_data->'config', 'version', next_version);
  ELSIF p_action = 'pins' THEN
    -- 提交完整的置顶列表（按先后），一次性替换。
    IF jsonb_typeof(p_data->'unitIds') IS DISTINCT FROM 'array' OR jsonb_array_length(p_data->'unitIds') > 20 THEN
      PERFORM stock_error('P0400', '置顶设备最多 20 台');
    END IF;
    SELECT array_agg(value::uuid ORDER BY n) INTO ids FROM jsonb_array_elements_text(p_data->'unitIds') WITH ORDINALITY AS t(value, n);
    ids := coalesce(ids, ARRAY[]::uuid[]);
    IF cardinality(ids) <> (SELECT count(DISTINCT x) FROM unnest(ids) x) THEN
      PERFORM stock_error('P0400', '置顶设备不能重复');
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(ids) x WHERE NOT EXISTS (SELECT 1 FROM units u WHERE u.id = x)) THEN
      PERFORM stock_error('P0404', '设备不存在，请刷新后重选');
    END IF;
    PERFORM 1 FROM shop_pins ORDER BY unit_id FOR UPDATE;
    SELECT coalesce(jsonb_agg(unit_id ORDER BY position), '[]'::jsonb) INTO before_pins FROM shop_pins;
    DELETE FROM shop_pins WHERE unit_id <> ALL(ids);
    INSERT INTO shop_pins(unit_id, position, pinned_by)
    SELECT x, n, (p_user->>'id')::uuid FROM unnest(ids) WITH ORDINALITY AS t(x, n)
    ON CONFLICT (unit_id) DO UPDATE SET position = EXCLUDED.position;
    PERFORM stock_audit(p_user, p_request_id, '调整商城置顶', 'shop-sort', before_pins, to_jsonb(ids), '');
    RETURN jsonb_build_object('pinned', cardinality(ids));
  END IF;
  PERFORM stock_error('P0400', '不支持的排序设置操作');
END $$;

REVOKE ALL ON FUNCTION shop_sort_rules() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION shop_sort_view_days() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION shop_sort_key(jsonb, integer, text, timestamptz, bigint, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION api_shop_sort(text, jsonb, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION shop_sort_rules() TO service_role;
GRANT EXECUTE ON FUNCTION shop_sort_view_days() TO service_role;
GRANT EXECUTE ON FUNCTION shop_sort_key(jsonb, integer, text, timestamptz, bigint, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION api_shop_sort(text, jsonb, jsonb, text) TO service_role;
