-- Run with psql as PostgreSQL administrator. The database is owned by the
-- migration login, and the application login explicitly assumes service_role.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE erp_migration LOGIN;
CREATE ROLE erp_app LOGIN;
GRANT service_role TO erp_app;
CREATE DATABASE erp OWNER erp_migration;
REVOKE CONNECT, TEMPORARY ON DATABASE erp FROM PUBLIC;
GRANT CONNECT ON DATABASE erp TO erp_app;
