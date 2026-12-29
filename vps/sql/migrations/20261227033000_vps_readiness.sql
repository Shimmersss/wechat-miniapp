-- 运行账号不能直接读写迁移表。只允许核对迁移版本及文件摘要。
REVOKE ALL ON SCHEMA vps_meta FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE vps_meta.schema_migrations FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.vps_schema_status(detailed boolean DEFAULT false)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object(
    'count',count(*),
    'digest',encode(sha256(convert_to(string_agg(version || '=' || sha256, E'\n' ORDER BY version COLLATE "C"),'UTF8')),'hex'),
    'history',jsonb_agg(jsonb_build_object('version',version,'sha256',sha256) ORDER BY version COLLATE "C") FILTER (WHERE detailed)
  ) FROM vps_meta.schema_migrations
$$;
REVOKE ALL ON FUNCTION public.vps_schema_status(boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.vps_schema_status(boolean) TO service_role;
