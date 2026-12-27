const { Client, escapeIdentifier } = require("pg");
const { createHash } = require("node:crypto");
const { databaseUrl, SetupError } = require("../config");
const { schemaDigest } = require("../schema");

const fingerprint = value => createHash("sha256").update(value).digest("hex");

function connection(value, restore = false, name = restore ? "RESTORE_TEST_DATABASE_URL" : "BACKUP_DATABASE_URL") {
  const url = databaseUrl(value, name, { NODE_ENV: "production" });
  const database = url.pathname.slice(1);
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(database) || (restore && !/^[a-z][a-z0-9_]*_test$/.test(database)))
    throw new SetupError(restore ? "只允许恢复到单独的 _test 数据库" : "备份数据库名无效");
  if (url.search) throw new SetupError(name + " 仅支持本机直连，不接受额外连接参数");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const port = url.port || "5432";
  if (/[\0\r\n]/.test(user + password) || !user) throw new SetupError("数据库账号配置无效");
  const options = { host, user, password, port: Number(port), database };
  const env = { PGHOST: host, PGPORT: port, PGUSER: user, PGDATABASE: database,
    PGAPPNAME: restore ? "erp-restore-test" : "erp-backup", PGSSLMODE: "disable" };
  if (password) env.PGPASSWORD = password;
  return { database, options, env };
}

async function connected(target, task) {
  const client = new Client({
    ...target.options, application_name: target.env.PGAPPNAME, connectionTimeoutMillis: 5000,
    ssl: false, options: "-c search_path=pg_catalog -c timezone=UTC -c datestyle=ISO,YMD"
  });
  client.on("error", () => {}); // 连接中断由下一次查询或 COMMIT 上报，避免记录连接信息。
  try {
    await client.connect();
    const { rows: [session] } = await client.query(`
      SELECT current_database() AS database, pg_get_userbyid(datdba) AS owner,
             current_setting('server_version_num')::int / 10000 AS major
      FROM pg_database WHERE datname=current_database()
    `);
    if (!session || session.database !== target.database || session.major < 17)
      throw new SetupError("备份和恢复需要核实 PostgreSQL 17 或更高版本及数据库名");
    return await task(client, session);
  } finally {
    await client.end();
  }
}

async function validateBackup(client) {
  const { rows: [result] } = await client.query(`
    SELECT current_user=session_user AND rolcanlogin AND rolbypassrls AND
      NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication) AND
      NOT pg_has_role(oid,'service_role','MEMBER') AND NOT pg_has_role(oid,'erp_migration','MEMBER') AND
      NOT has_database_privilege(current_database(),'CREATE') AND
      NOT EXISTS (SELECT FROM pg_namespace n WHERE left(n.nspname,3)<>'pg_' AND n.nspname<>'information_schema'
        AND has_schema_privilege(n.oid,'CREATE')) AND
      NOT EXISTS (
        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE left(n.nspname,3)<>'pg_' AND n.nspname<>'information_schema' AND
        ((c.relkind IN ('r','p','v','m') AND (NOT has_table_privilege(c.oid,'SELECT') OR
          has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE'))) OR
         (c.relkind='S' AND (NOT has_sequence_privilege(c.oid,'SELECT') OR has_sequence_privilege(c.oid,'UPDATE,USAGE'))))
      ) AS ok, pg_try_advisory_xact_lock_shared(hashtext('erp-vps-schema')) AS idle
    FROM pg_roles WHERE rolname=current_user
  `);
  if (!result?.ok) throw new SetupError("仅允许使用已完整授权且没有表写权限的独立备份账号");
  if (!result.idle) throw new SetupError("数据库正在迁移，请稍后再备份");
}

async function validateTarget(client, session, meta) {
  if (fingerprint(session.database) === meta.source || session.owner !== meta.owner || session.major < meta.major)
    throw new SetupError("演练库须与来源不同名、所有者一致，且数据库主版本不能更低");
  const { rows: [row] } = await client.query(`
    SELECT pg_try_advisory_lock(hashtext('erp-vps-restore-test')) AS idle,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS admin,
      NOT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) AND
      NOT EXISTS(SELECT FROM pg_namespace WHERE left(nspname,3)<>'pg_' AND nspname NOT IN ('information_schema','public')) AND
      NOT EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace) AND
      NOT EXISTS(SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace) AND
      NOT EXISTS(SELECT FROM pg_type WHERE typnamespace='public'::regnamespace) AND
      NOT EXISTS(SELECT FROM pg_extension WHERE extname<>'plpgsql') AND
      NOT EXISTS(SELECT FROM pg_event_trigger) AND NOT EXISTS(SELECT FROM pg_largeobject_metadata) AND
      NOT EXISTS(SELECT FROM pg_default_acl) AS empty
  `);
  if (!row.admin) throw new SetupError("演练需要隔离实例管理员以恢复原对象所有者和授权");
  if (!row.idle || !row.empty) throw new SetupError("只允许恢复到没有其他连接的空白演练库，请另建空库");
}

// 排序行摘要，避免依赖物理行顺序；分批读取固定长度摘要，不向 Node 传输原始业务数据。
// 对大文件在 PostgreSQL 内单独取内容摘要，避免把二进制转成双倍大小的 JSON 字符串。
async function tableDigest(client, schema, name, columns, versions) {
  const table = escapeIdentifier(schema) + "." + escapeIdentifier(name);
  // 升级比对只投影原版的列。新增列可以回填，原字段的每一行仍须相同。
  const from = columns
    ? "(SELECT " + columns.map(escapeIdentifier).join(",") + " FROM " + table +
      (versions ? " WHERE version=ANY($1::text[])" : "") + ")"
    : table;
  const expression = table === '"storage"."objects"'
    ? "jsonb_build_array(t.bucket_id,t.name,t.content_type,t.byte_size,encode(sha256(t.content),'hex'))"
    : "to_jsonb(t)";
  await client.query(`DECLARE verify_rows NO SCROLL CURSOR FOR
    SELECT sha256(convert_to((${expression})::text,'UTF8')) AS digest FROM ${from} t ORDER BY 1`, versions ? [versions] : []);
  const hash = createHash("sha256");
  let count = 0;
  for (;;) {
    const result = await client.query("FETCH FORWARD 4096 FROM verify_rows");
    for (const row of result.rows) hash.update(row.digest);
    count += result.rowCount;
    if (result.rowCount < 4096) break;
  }
  await client.query("CLOSE verify_rows");
  return { count, sha256: hash.digest("hex") };
}

async function inventory(client) {
  const { rows } = await client.query(`
    SELECT n.nspname AS schema, c.relname AS name, pg_get_userbyid(c.relowner) AS owner
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE left(n.nspname,3)<>'pg_' AND n.nspname<>'information_schema'
       AND c.relkind IN ('r','p') AND NOT c.relispartition
     ORDER BY n.nspname COLLATE "C",c.relname COLLATE "C"
  `);
  const versions = await client.query("SELECT version,sha256 FROM vps_meta.schema_migrations");
  const { rows: [media] } = await client.query("SELECT count(*)::text AS files,coalesce(sum(byte_size),0)::text AS bytes FROM storage.objects");
  const tables = [];
  for (const table of rows) tables.push({ ...table, ...await tableDigest(client, table.schema, table.name) });
  return { migrations: schemaDigest(versions.rows), media, tables };
}

module.exports = { connection, connected, validateBackup, validateTarget, inventory, fingerprint, tableDigest };
