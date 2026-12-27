const { STAFF_ROLES } = require("../../miniprogram/constants/roles");
const { migrations, compareHistory, schemaDigest } = require("./schema");
const { SetupError } = require("./config");

// 只按错误码给出处理建议。原始驱动消息可能包含用户、库名、主机和连接凭据。
function databaseFailure(cause) {
  const code = cause?.code;
  let message;
  if (["42883", "42P01", "3F000", "42703"].includes(code))
    message = "数据库尚未完成初始化，请先检查 migrate:status";
  else if (["28P01", "28000"].includes(code))
    message = "数据库登录失败，请核对运行账号、口令和连接规则";
  else if (code === "42501") message = "数据库权限不足，请核对应用账号、service_role 授权和迁移状态";
  else if (code === "3D000") message = "找不到应用数据库，请核对 DATABASE_URL 的目标库";
  else if (code === "53300") message = "数据库连接数已满，请检查连接池和可用连接数";
  else if (["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "57P01", "57P03", "57014"].includes(code))
    message = "数据库暂不可用，请核对 PostgreSQL 服务、监听地址和连接超时";
  return message ? new SetupError(message + "（" + code + "）", { cause }) : cause;
}

// 必须从应用连接执行，同时核对登录者和 SET ROLE 后真正执行 SQL 的身份。
// 迁移连接持锁时暂不接流量。共享事务锁在这一条查询结束时自动释放。
async function queryStatus(pool, detailed) {
  return pool.query(`
    SELECT
      pg_try_advisory_xact_lock_shared(hashtext('erp-vps-schema')) AS idle,
      current_user='service_role' AND current_user<>session_user
        AND NOT (login.rolsuper OR login.rolcreaterole OR login.rolcreatedb OR login.rolbypassrls OR login.rolreplication)
        AND NOT (worker.rolcanlogin OR worker.rolsuper OR worker.rolcreaterole OR worker.rolcreatedb OR worker.rolreplication)
        AND NOT pg_has_role(login.oid,db.datdba,'MEMBER')
        AND NOT has_schema_privilege(session_user, 'vps_meta','USAGE')
        AND NOT has_schema_privilege(current_user, 'vps_meta','USAGE')
        AND NOT has_schema_privilege(session_user, 'public','CREATE')
        AND NOT has_schema_privilege(current_user, 'public','CREATE')
        AND has_function_privilege(current_user, 'public.api_http_session_user(text)','EXECUTE') AS access,
      NOT has_table_privilege(current_user, 'public.audit_logs','DELETE,TRUNCATE')
        AND NOT has_table_privilege(session_user, 'public.audit_logs','DELETE,TRUNCATE')
        AND NOT has_any_column_privilege(current_user, 'public.audit_logs','UPDATE')
        AND NOT has_any_column_privilege(session_user, 'public.audit_logs','UPDATE') AS audit,
      has_schema_privilege(current_user, 'storage', 'USAGE')
        AND has_table_privilege(current_user, 'storage.objects', 'SELECT')
        AND has_table_privilege(current_user, 'storage.objects', 'INSERT')
        AND has_table_privilege(current_user, 'storage.objects', 'UPDATE')
        AND has_table_privilege(current_user, 'storage.objects', 'DELETE') AS media,
      current_setting('transaction_read_only')='off' AND NOT pg_is_in_recovery() AS writable,
      NOT EXISTS (SELECT FROM unnest($1::text[]) role
                   WHERE NOT EXISTS (SELECT FROM public.roles WHERE role_key=role)) AS initialized,
      public.vps_schema_status($2) AS schema
    FROM pg_roles login JOIN pg_roles worker ON worker.rolname=current_user CROSS JOIN pg_database db
    WHERE login.rolname=session_user AND db.datname=current_database()
  `, [STAFF_ROLES, detailed]);
}

async function inspectDatabase(pool, release, detailed = false) {
  let result;
  try { result = await queryStatus(pool, detailed); } catch (cause) { throw databaseFailure(cause); }
  if (result.rows.length !== 1 || !result.rows[0])
    throw new SetupError("无法核实数据库登录身份和目标库，请检查应用账号");
  const [check] = result.rows;
  const problems = [];
  if (check.idle !== true) problems.push("数据库正在迁移");
  if (check.access !== true) problems.push("应用账号授权异常，请核对 service_role 和登录账号分离");
  if (check.audit !== true) problems.push("应用账号可以改写或清空审计日志，请核对授权");
  if (check.media !== true) problems.push("媒体存储授权不完整，请核对 storage 和 storage.objects");
  if (check.writable !== true) problems.push("数据库处于只读或恢复状态");
  if (check.initialized !== true) problems.push("员工角色尚未初始化");
  const { schema } = check;
  let history;
  if (detailed) {
    const rows = schema?.history;
    if (!Array.isArray(rows) || rows.some(row => typeof row?.version !== "string" ||
        !/^\d{14}_[A-Za-z0-9_]+\.sql$/.test(row.version) ||
        typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256))) {
      problems.push("数据库未返回完整迁移明细，请检查 migrate:status");
    } else {
      history = compareHistory(migrations(), rows);
      if (history.applied !== rows.length || rows.length !== schema.count || schemaDigest(rows) !== schema.digest)
        problems.push("迁移明细与数据库摘要不一致，请检查 migrate:status");
    }
  }
  if (schema?.count !== release.migrations || schema?.digest !== release.schema || (history && !history.current))
    problems.push("运行版本与数据库迁移记录不一致，请执行 migrate:status");
  return { ok: !problems.length, problems, history };
}

async function requireReady(pool, release) {
  const status = await inspectDatabase(pool, release);
  if (!status.ok) throw new SetupError(status.problems.join("，"));
}
module.exports = { inspectDatabase, requireReady };
