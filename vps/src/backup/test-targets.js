const { connection, connected } = require("./database");
const { SetupError } = require("../config");
const { checkOwner } = require("../migrate");

// 所有演练仅从 TEST_* 读取迁移、应用连接。恢复升级还需独立管理员。
function targets(env, { restore = false } = {}) {
  const admin = restore && connection(env.RESTORE_TEST_DATABASE_URL, true);
  const owner = connection(env.TEST_MIGRATION_DATABASE_URL, true, "TEST_MIGRATION_DATABASE_URL");
  const app = connection(env.TEST_DATABASE_URL, true, "TEST_DATABASE_URL");
  const all = [owner, app, admin].filter(Boolean).map(t => t.options);
  if (!all.every(t => ["host", "port", "database"].every(k => t[k] === owner.options[k])))
    throw new SetupError("所有演练连接必须指向同一实例的同一 _test 数据库");
  if (!all.every(t => t.password) || ["user", "password"].some(k => new Set(all.map(t => t[k])).size !== all.length))
    throw new SetupError("测试和升级演练需要独立账号与各自的口令");
  return { owner, app };
}

async function preflight({ owner, app }) {
  // 预检后断开，恢复过程仍会验证空库、原所有者、来源隔离和连接独占。
  try {
    await connected(owner, checkOwner);
    await connected(app, async client => {
      await client.query("SET ROLE service_role");
      const { rows: [role] } = await client.query(`
        SELECT current_user='service_role' AND current_user<>session_user
           AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication)
           AND NOT pg_has_role(r.oid,db.datdba,'MEMBER') AS ok
          FROM pg_roles r CROSS JOIN pg_database db
         WHERE r.rolname=session_user AND db.datname=current_database()
      `);
      if (!role?.ok) throw new SetupError("请核对演练应用账号与 service_role 授权");
    });
  } catch (error) {
    throw new SetupError("演练迁移或应用连接预检失败，请核对账号、口令、库所有者和角色授权", { cause: error });
  }
}

module.exports = { targets, preflight };
