-- 顾客端首页自定义内容：老板在后台编排文字块、图片块，显示在首页搜索框下方或品牌入口下方。
-- 只存一行（id='default'），保存时校验版本、图片必须是已上传的公开图片，并写审计。
-- 顾客端只读取已启用的块；图片由云函数按公开文件签名后返回。
CREATE TABLE shop_home_settings (
  id text PRIMARY KEY CHECK (id = 'default'),
  config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object' AND length(config::text) <= 12000),
  version integer NOT NULL CHECK (version > 0),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE shop_home_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shop_home_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON shop_home_settings TO service_role;

CREATE FUNCTION api_shop_home_content(p_action text, p_data jsonb, p_user jsonb, p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  current_row shop_home_settings;
  next_version integer;
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL OR p_user->>'role' IS DISTINCT FROM 'boss'
      OR NOT coalesce(p_user->'permissions' ? 'share:do', false) THEN
    PERFORM stock_error('P0403', '仅老板账号可以设置首页内容');
  END IF;
  IF p_action = 'get' THEN
    SELECT * INTO current_row FROM shop_home_settings WHERE id = 'default';
    RETURN jsonb_build_object('config', coalesce(current_row.config, '{"blocks":[]}'::jsonb),
      'version', coalesce(current_row.version, 0), 'updatedAt', current_row.updated_at);
  ELSIF p_action = 'save' THEN
    IF jsonb_typeof(p_data->'config') IS DISTINCT FROM 'object'
        OR jsonb_typeof(p_data->'config'->'blocks') IS DISTINCT FROM 'array'
        OR jsonb_typeof(p_data->'version') IS DISTINCT FROM 'number' THEN
      PERFORM stock_error('P0400', '首页内容参数无效');
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_data->'config'->'blocks') b
      WHERE b->>'type' = 'image' AND NOT EXISTS (
        SELECT 1 FROM files f WHERE f.id::text = b->>'fileId' AND f.scope = 'public' AND f.mime LIKE 'image/%')
    ) THEN
      PERFORM stock_error('P0400', '图片不存在或不是公开图片，请重新上传');
    END IF;
    SELECT * INTO current_row FROM shop_home_settings WHERE id = 'default' FOR UPDATE;
    IF coalesce(current_row.version, 0) <> (p_data->>'version')::integer THEN
      PERFORM stock_error('P0409', '首页内容已被修改，请刷新后再保存');
    END IF;
    next_version := coalesce(current_row.version, 0) + 1;
    INSERT INTO shop_home_settings(id, config, version, updated_by, updated_at)
    VALUES ('default', p_data->'config', next_version, (p_user->>'id')::uuid, now())
    ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, version = EXCLUDED.version,
      updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
    PERFORM stock_audit(p_user, p_request_id, '修改首页内容', 'shop-home', current_row.config, p_data->'config', '');
    RETURN jsonb_build_object('config', p_data->'config', 'version', next_version);
  END IF;
  PERFORM stock_error('P0400', '不支持的首页内容操作');
END $$;

/** 顾客端首页：已启用的块（按保存顺序），图片块只返回仍存在的公开图片。 */
CREATE FUNCTION api_shop_home_blocks() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT coalesce(jsonb_agg(b.block ORDER BY b.n), '[]'::jsonb)
  FROM shop_home_settings s, jsonb_array_elements(s.config->'blocks') WITH ORDINALITY AS b(block, n)
  WHERE s.id = 'default' AND (b.block->>'enabled')::boolean IS TRUE
    AND (b.block->>'type' <> 'image' OR EXISTS (
      SELECT 1 FROM files f WHERE f.id::text = b.block->>'fileId' AND f.scope = 'public' AND f.mime LIKE 'image/%'))
$$;

REVOKE ALL ON FUNCTION api_shop_home_content(text, jsonb, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_shop_home_content(text, jsonb, jsonb, text) TO service_role;
REVOKE ALL ON FUNCTION api_shop_home_blocks() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_shop_home_blocks() TO service_role;
