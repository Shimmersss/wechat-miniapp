// 不读取 .env、PG* 或外部连接串。只在本进程创建的临时目录启动、停止和清理 PostgreSQL。
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const os = require("node:os");
const { randomBytes } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const random = () => randomBytes(32).toString("hex");
const scripts = name => fs.readFileSync(path.join(__dirname, "../sql", name), "utf8");

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function isolatedPostgres() {
  if (process.getuid?.() === 0) throw Error("请用非 root 账号运行本机 PostgreSQL 测试");
  const port = await freePort();
  const user = "drill_admin";
  const credentials = { [user]: random(), erp_app: random(), erp_migration: random(), erp_backup: random() };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "erp-drill-"));
  const data = path.join(dir, "data"), password = path.join(dir, "password");
  const command = (tool, args, input) => {
    try {
      return execFileSync(tool, args, {
        input, stdio: ["pipe", "pipe", "pipe"], timeout: 45000, encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LC_ALL: "C", PGHOST: "127.0.0.1", PGPORT: String(port),
          PGUSER: user, PGPASSWORD: credentials[user], PGSSLMODE: "disable", PGDATABASE: "postgres" }
      });
    } catch (error) {
      // psql 错误可能引用 ALTER ROLE 原文，不输出 SQL、环境和连接串。
      if (error.code === "ENOENT") throw Error("找不到 " + tool + "，请将 PostgreSQL 17 或以上版本的 bin 目录加入 PATH");
      throw Error("临时 PostgreSQL 命令 " + tool + " 执行失败，请核对版本、临时目录权限和可用空间");
    }
  };
  const sql = (database, input) => command("psql", ["-XqAt", "-v", "ON_ERROR_STOP=1", "-w", "-d", database], input);
  const address = (role, database) => {
    if (!Object.hasOwn(credentials, role) || !/^[a-z][a-z0-9_]*_test$/.test(database)) throw Error("只允许临时测试账号和 _test 数据库");
    return "postgresql://" + role + ":" + credentials[role] + "@127.0.0.1:" + port + "/" + database;
  };

  let closed = false;
  function close() {
    if (closed) return;
    process.off("exit", close);
    // 未能确认数据库已停止时，保留工作目录。不能对运行中的实例递归删除。
    if (fs.existsSync(path.join(data, "postmaster.pid"))) {
      try { command("pg_ctl", ["-D", data, "-w", "-t", "30", "-m", "fast", "stop"]); }
      catch { throw Error("临时实例未确认停止，已保留目录 " + dir); }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    closed = true;
  }
  process.once("exit", close);
  try {
    const major = Number(command("initdb", ["--version"]).match(/PostgreSQL\) (\d+)/)?.[1]);
    if (!(major >= 17)) throw Error("临时实例需要 PostgreSQL 17 或以上版本的服务端工具");
    fs.writeFileSync(password, credentials[user] + "\n", { mode: 0o600 });
    command("initdb", ["-D", data, "--auth=scram-sha-256", "--encoding=UTF8", "--username=" + user, "--pwfile=" + password]);
    fs.unlinkSync(password);
    command("pg_ctl", ["-D", data, "-l", path.join(dir, "postgres.log"), "-w", "-t", "30", "-o",
      "-h 127.0.0.1 -p " + port + " -c unix_socket_directories='' -c log_min_error_statement=panic", "start"]);
    const location = sql("postgres", "SHOW data_directory;").trim();
    if (fs.realpathSync(location) !== fs.realpathSync(data)) throw Error("回环端口与本次临时实例不匹配");
    sql("postgres", scripts("init-roles.sql").replace(/\berp\b/g, "source_test"));
    sql("postgres", `
      ALTER ROLE erp_migration PASSWORD '${credentials.erp_migration}';
      ALTER ROLE erp_app PASSWORD '${credentials.erp_app}';
    `);
    return { address, sql, close, dir, scripts, credentials };
  } catch (error) {
    close();
    throw error;
  }
}

module.exports = { isolatedPostgres };
