-- 全店共用的设备标签样式，以及带样式所需字段的标签数据。
-- 样式只存一行（id='default'），老板保存时校验版本并写审计；读取需要打印标签权限。
-- 标签数据按字段可见性裁剪：批发价需 wholesalePrice，完整 IMEI 需 fullImei。
CREATE TABLE label_templates (
  id text PRIMARY KEY CHECK (id = 'default'),
  config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object' AND length(config::text) <= 4000),
  version integer NOT NULL CHECK (version > 0),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE label_templates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON label_templates FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON label_templates TO service_role;

CREATE FUNCTION api_label_template(p_action text, p_data jsonb, p_user jsonb, p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  current_row label_templates;
  next_version integer;
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL
      OR NOT coalesce(p_user->'permissions' ? 'label:print', false) THEN
    PERFORM stock_error('P0403', '无权限查看标签样式');
  END IF;
  IF p_action = 'get' THEN
    SELECT * INTO current_row FROM label_templates WHERE id = 'default';
    RETURN jsonb_build_object('config', coalesce(current_row.config, '{}'::jsonb),
      'version', coalesce(current_row.version, 0), 'updatedAt', current_row.updated_at);
  ELSIF p_action = 'save' THEN
    IF p_user->>'role' IS DISTINCT FROM 'boss' THEN
      PERFORM stock_error('P0403', '仅老板账号可以修改标签样式');
    END IF;
    IF jsonb_typeof(p_data->'config') IS DISTINCT FROM 'object'
        OR jsonb_typeof(p_data->'version') IS DISTINCT FROM 'number' THEN
      PERFORM stock_error('P0400', '标签样式参数无效');
    END IF;
    SELECT * INTO current_row FROM label_templates WHERE id = 'default' FOR UPDATE;
    IF coalesce(current_row.version, 0) <> (p_data->>'version')::integer THEN
      PERFORM stock_error('P0409', '标签样式已被修改，请刷新后再保存');
    END IF;
    next_version := coalesce(current_row.version, 0) + 1;
    INSERT INTO label_templates(id, config, version, updated_by, updated_at)
    VALUES ('default', p_data->'config', next_version, (p_user->>'id')::uuid, now())
    ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, version = EXCLUDED.version,
      updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
    PERFORM stock_audit(p_user, p_request_id, '修改标签样式', 'label-template',
      current_row.config, p_data->'config', '');
    RETURN jsonb_build_object('config', p_data->'config', 'version', next_version);
  END IF;
  PERFORM stock_error('P0400', '不支持的标签样式操作');
END $$;

CREATE FUNCTION api_stock_label(p_id uuid, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  row_v units;
  attrs jsonb;
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL
      OR NOT coalesce(p_user->'permissions' ? 'inventory:view', false)
      OR NOT coalesce(p_user->'permissions' ? 'label:print', false) THEN
    PERFORM stock_error('P0403', '无权限打印标签');
  END IF;
  SELECT * INTO row_v FROM units WHERE id = p_id;
  IF NOT FOUND THEN PERFORM stock_error('P0404', '设备不存在'); END IF;
  attrs := coalesce(row_v.attributes, '{}'::jsonb);
  RETURN jsonb_strip_nulls(jsonb_build_object(
    'unitId', row_v.id,
    'qrcodeText', row_v.id,
    'name', (SELECT name FROM models WHERE id = row_v.model_id),
    'storage', attrs->'storage',
    'ram', attrs->'ram',
    'grade', attrs->'grade',
    'color', attrs->'color',
    'battery', attrs->'battery',
    'shopWarranty', attrs->'shopWarranty',
    'system', attrs->'system',
    'version', attrs->'version',
    'retail', row_v.retail,
    'wholesale', CASE WHEN stock_can(p_user, 'wholesalePrice') THEN row_v.wholesale END,
    'imei1', CASE WHEN stock_can(p_user, 'fullImei') THEN row_v.imei1 END,
    'imeiMasked', left(row_v.imei1, 2) || '****' || right(row_v.imei1, 4),
    'serialMasked', stock_mask_serial(row_v.serial_no),
    'identifierMode', stock_unit_mode(row_v.model_id)));
END $$;

REVOKE ALL ON FUNCTION api_label_template(text, jsonb, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_label_template(text, jsonb, jsonb, text) TO service_role;
REVOKE ALL ON FUNCTION api_stock_label(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_stock_label(uuid, jsonb) TO service_role;
