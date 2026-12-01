-- Run as administrator after migrations, while connected to erp.
CREATE ROLE erp_backup LOGIN BYPASSRLS;
GRANT CONNECT ON DATABASE erp TO erp_backup;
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
