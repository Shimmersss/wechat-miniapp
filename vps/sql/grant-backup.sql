-- Run as administrator after migrations, while connected to xiamu_vps.
CREATE ROLE xiamu_backup LOGIN BYPASSRLS;
GRANT CONNECT ON DATABASE xiamu_vps TO xiamu_backup;
GRANT USAGE ON SCHEMA public, storage, vps_meta, xiamu_restore TO xiamu_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public, storage, vps_meta, xiamu_restore TO xiamu_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public, storage, vps_meta, xiamu_restore TO xiamu_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE xiamu_migration IN SCHEMA public, storage, vps_meta, xiamu_restore
  GRANT SELECT ON TABLES TO xiamu_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE xiamu_migration IN SCHEMA public, storage, vps_meta, xiamu_restore
  GRANT SELECT ON SEQUENCES TO xiamu_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE service_role IN SCHEMA xiamu_restore
  GRANT SELECT ON TABLES TO xiamu_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE service_role IN SCHEMA xiamu_restore
  GRANT SELECT ON SEQUENCES TO xiamu_backup;
