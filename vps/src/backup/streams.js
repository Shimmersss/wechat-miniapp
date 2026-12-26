const { spawn } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SetupError } = require("../config");

// 子进程只继承各自需要的配置。口令不出现在命令行、归档目录或日志中。
function run(program, args, env, stdio, jobs) {
  const child = spawn(program, args, { env: { PATH: process.env.PATH, LC_ALL: "C", ...env }, stdio, shell: false });
  child.done = new Promise((resolve, reject) => {
    child.once("error", () => reject(new SetupError("无法启动 " + program + "，请检查依赖和 PATH")));
    child.once("close", code => code === 0 ? resolve() : reject(new SetupError(program + " 执行失败，请核对工具版本、授权及连接配置")));
  });
  child.done.catch(() => {});
  jobs.push(child);
  return child;
}

async function streams(passphrase, encrypt, execute) {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "erp-archive-"));
  const jobs = [];
  try {
    const mode = encrypt
      ? ["--cipher-algo", "AES256", "--compress-algo", "none", "--s2k-count", "65011712", "--symmetric"]
      : ["--decrypt"];
    const cipher = run("gpg", [
      "--homedir", home, "--no-options", "--batch", "--no-tty", "--no-autostart", "--no-symkey-cache",
      "--pinentry-mode", "loopback", "--passphrase-fd", "3", "--output", "-", ...mode
    ], {}, ["pipe", "pipe", "ignore", "pipe"], jobs);
    cipher.stdio[3].on("error", () => {}); // 启动失败统一由 child.done 处理。
    cipher.stdio[3].end(passphrase + "\n");
    const pipelines = execute(cipher, jobs);
    await Promise.all([...jobs.map(child => child.done), ...pipelines]);
  } catch (error) {
    for (const child of jobs) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(jobs.map(child => child.done));
    if (error instanceof SetupError) throw error;
    throw new SetupError("归档流中断，请核对磁盘空间、GnuPG、PostgreSQL 工具及凭据");
  } finally {
    await fs.promises.rm(home, { recursive: true, force: true });
  }
}

async function dump(target, snapshot, passphrase, filename) {
  if (!/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/i.test(snapshot)) throw new SetupError("无法确定备份快照");
  await streams(passphrase, true, (cipher, jobs) => {
    const pg = run("pg_dump", ["--no-password", "--format=custom", "--snapshot=" + snapshot],
      target.env, ["ignore", "pipe", "ignore"], jobs);
    return [
      pipeline(pg.stdout, cipher.stdin),
      pipeline(cipher.stdout, fs.createWriteStream(filename, { flags: "wx", mode: 0o600, flush: true }))
    ];
  });
}

// pg_restore 读完自定义格式的最后一项就可能退出，无需等输入端关闭。
// 留住最后一块直至解密流正常结束，再随 EOF 一起交付，避免接收端提前关管道。
// 不吞掉 EPIPE 或提前结束错误。解密失败时不把尾块送入恢复事务。
function restoreTail(done) {
  let last;
  return new Transform({
    transform(chunk, encoding, next) {
      const previous = last;
      last = chunk;
      next(null, previous);
    },
    flush(next) {
      done.then(() => next(null, last), next);
    }
  });
}

// 验证时只解密到 pg_restore 的离线解析器。恢复时使用已核实的同一个只读文件描述符。
async function replay(file, passphrase, target) {
  const hash = createHash("sha256");
  const checksum = new Transform({
    transform(chunk, encoding, done) { hash.update(chunk); done(null, chunk); }
  });
  await streams(passphrase, false, (cipher, jobs) => {
    const destination = target ? ["--single-transaction", "--dbname=" + target.database] : ["--file=" + os.devNull];
    const restore = run("pg_restore", ["--no-password", "--exit-on-error", ...destination],
      target?.env, ["pipe", "ignore", "ignore"], jobs);
    return [
      pipeline(file.createReadStream({ start: 0, autoClose: false }), checksum, cipher.stdin),
      pipeline(cipher.stdout, restoreTail(cipher.done), restore.stdin)
    ];
  });
  return hash.digest("hex");
}
module.exports = { dump, replay, restoreTail };
