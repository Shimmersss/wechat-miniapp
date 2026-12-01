-- Run with psql as PostgreSQL administrator. The database is owned by the
-- migration login, and the application login explicitly assumes service_role.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE xiamu_migration LOGIN;
CREATE ROLE xiamu_vps LOGIN;
GRANT service_role TO xiamu_vps;
CREATE DATABASE xiamu_vps OWNER xiamu_migration;
REVOKE CONNECT, TEMPORARY ON DATABASE xiamu_vps FROM PUBLIC;
GRANT CONNECT ON DATABASE xiamu_vps TO xiamu_vps;
