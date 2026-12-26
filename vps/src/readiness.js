const { STAFF_ROLES } = require("../../miniprogram/constants/roles");
const { migrations, compareHistory } = require("./schema");
const { SetupError } = require("./config");

// 必须从应用连接执行，同时核对登录者和 SET ROLE 后真正执行 SQL 的身份。
// 迁移连接持锁时暂不接流量。共享事务锁在这一条查询结束时自动释放。
async function inspectDatabase(pool, release, detailed = false) {
  const { rows: [check] } = await pool.query(`
    SELECT
      pg_try_advisory_xact_lock_shared(hashtext('erp-vps-schema')) AS idle,
      current_user='service_role' AND current_user<>session_user
        AND NOT (login.rolsuper OR login.rolcreaterole OR login.rolcreatedb OR login.rolbypassrls OR login.rolreplication)
        AND NOT pg_has_role(login.oid,db.datdba,'MEMBER')
        AND NOT has_schema_privilege(session_user, 'vps_meta','USAGE')
        AND NOT has_schema_privilege(current_user, 'vps_meta','USAGE')
        AND NOT has_schema_privilege(current_user, 'public','CREATE')
        AND NOT has_table_privilege(current_user, 'public.audit_logs','DELETE')
        AND has_function_privilege(current_user, 'public.api_http_session_user(text)','EXECUTE')
        AND has_table_privilege(current_user, 'storage.objects', 'SELECT')
        AND has_table_privilege(current_user, 'storage.objects', 'INSERT') AS access,
      current_setting('transaction_read_only')='off' AND NOT pg_is_in_recovery() AS writable,
      NOT EXISTS (SELECT FROM unnest($1::text[]) role
                   WHERE NOT EXISTS (SELECT FROM public.roles WHERE role_key=role)) AS initialized,
      public.vps_schema_status($2) AS schema
    FROM pg_roles login CROSS JOIN pg_database db
    WHERE login.rolname=session_user AND db.datname=current_database()
  `, [STAFF_ROLES, detailed]);
  const problems = [];
  if (!check?.idle) problems.push("数据库正在迁移");
  if (!check?.access) problems.push("应用账号授权异常，请核对 service_role 和登录账号分离");
  if (!check?.writable) problems.push("数据库处于只读或恢复状态");
  if (!check?.initialized) problems.push("员工角色尚未初始化");
  const schema = check?.schema;
  if (schema?.count !== release.migrations || schema?.digest !== release.schema)
    problems.push("运行版本与数据库迁移记录不一致，请执行 migrate:status");
  const history = detailed && schema?.history ? compareHistory(migrations(), schema.history) : undefined;
  return { ok: !problems.length, problems, history };
}

async function requireReady(pool, release) {
  try {
    const status = await inspectDatabase(pool, release);
    if (!status.ok) throw new SetupError(status.problems.join("，"));
  } catch (error) {
    if (["42883", "42P01", "3F000"].includes(error.code)) throw new SetupError("数据库尚未完成初始化，请检查 VPS 迁移");
    throw error;
  }
}
module.exports = { inspectDatabase, requireReady };
