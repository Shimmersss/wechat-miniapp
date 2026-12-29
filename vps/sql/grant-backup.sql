-- 在目标项目库内使用 PostgreSQL 管理员执行。重复执行只补授权，不改变已有口令。
BEGIN;
DO $grant$
BEGIN
  IF to_regclass('vps_meta.schema_migrations') IS NULL OR to_regclass('storage.objects') IS NULL THEN
    RAISE EXCEPTION '请先连接已经完成 VPS 迁移的项目库';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='erp_backup') THEN
    CREATE ROLE erp_backup LOGIN BYPASSRLS;
    ALTER ROLE erp_backup SET default_transaction_read_only = on;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_roles WHERE rolname='erp_backup' AND rolcanlogin AND rolbypassrls
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication)
      AND NOT pg_has_role(oid,'service_role','MEMBER')
      AND NOT pg_has_role(oid,'erp_migration','MEMBER')
  ) THEN RAISE EXCEPTION '备份账号权限不符合要求，请人工核对'; END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO erp_backup', current_database());
END
$grant$;
GRANT USAGE ON SCHEMA public, storage, vps_meta, xiamu_restore TO erp_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public, storage, vps_meta, xiamu_restore TO erp_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public, storage, vps_meta, xiamu_restore TO erp_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migration IN SCHEMA public, storage, vps_meta, xiamu_restore
  GRANT SELECT ON TABLES TO erp_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE erp_migration IN SCHEMA public, storage, vps_meta, xiamu_restore
  GRANT SELECT ON SEQUENCES TO erp_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE service_role IN SCHEMA xiamu_restore
  GRANT SELECT ON TABLES TO erp_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE service_role IN SCHEMA xiamu_restore
  GRANT SELECT ON SEQUENCES TO erp_backup;
COMMIT;
