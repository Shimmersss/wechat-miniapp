const { SetupError } = require("./config");

// 在执行迁移或恢复的会话中持有同一把排他锁，连接销毁时释放。
// 仅后缀不足以区分空白测试库、已恢复的演练副本与正在跑的另一套测试。
async function reserveEmptyTarget(client, { admin = false } = {}) {
  const { rows: [row] } = await client.query(`
    SELECT current_database() ~ '^[a-z][a-z0-9_]*_test$' AS test,
      pg_try_advisory_lock(hashtext('erp-vps-restore-test')) AS idle,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS admin,
      NOT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) AND
      NOT EXISTS(SELECT FROM pg_namespace WHERE left(nspname,3)<>'pg_' AND nspname NOT IN ('information_schema','public')) AND
      NOT EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace) AND
      NOT EXISTS(SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace) AND
      NOT EXISTS(SELECT FROM pg_type WHERE typnamespace='public'::regnamespace) AND
      NOT EXISTS(SELECT FROM pg_extension WHERE extname<>'plpgsql') AND
      NOT EXISTS(SELECT FROM pg_event_trigger) AND NOT EXISTS(SELECT FROM pg_largeobject_metadata) AND
      NOT EXISTS(SELECT FROM pg_default_acl) AND NOT EXISTS(SELECT FROM pg_prepared_xacts WHERE database=current_database()) AND
      NOT EXISTS(SELECT FROM pg_publication) AND NOT EXISTS(SELECT FROM pg_foreign_server) AS empty
  `);
  if (!row.test) throw new SetupError("只允许在独立的 _test 数据库演练");
  if (admin && !row.admin) throw new SetupError("演练需要隔离实例管理员以恢复原对象所有者和授权");
  if (!row.idle || !row.empty) throw new SetupError("需要没有其他连接的空白演练库，请另建空库");
}

module.exports = { reserveEmptyTarget };
