const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { connection, connected, validateBackup, validateTarget, inventory, fingerprint } = require("./database");
const { dump, replay } = require("./streams");
const { SetupError } = require("../config");

const filename = "database.dump.gpg";
const manifest = "manifest.json";
const version = "vps-backup-v1";
const sign = (key, value) => createHmac("sha256", key).update(version + "\n").update(JSON.stringify(value)).digest();
const root = path.resolve(__dirname, "../../..");
const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);

function keys(env) {
  const passphrase = env.BACKUP_PASSPHRASE, key = env.BACKUP_MANIFEST_KEY;
  if ([passphrase, key].some(value => typeof value !== "string" || Buffer.byteLength(value.trim()) < 32 ||
    /[\0\r\n]/.test(value) || value !== value.trim()) || key === passphrase)
    throw new SetupError("备份需要至少 32 字节且彼此独立的 BACKUP_PASSPHRASE 与 BACKUP_MANIFEST_KEY");
  for (const other of [env.MEDIA_SIGNING_KEY, env.ANALYTICS_HASH_KEY, env.MAINTENANCE_KEY])
    if (other === key || other === passphrase) throw new SetupError("备份和 API 必须使用各自的密钥");
  return { passphrase, key };
}

async function outputRoot(folder) {
  if (!folder || !path.isAbsolute(folder)) throw new SetupError("请将 BACKUP_DIR 指向独立的绝对路径");
  const allowed = dir => !inside(root, dir) || inside(path.join(root, ".local"), dir);
  if (!allowed(path.resolve(folder))) throw new SetupError("备份目录不能位于代码或小程序上传目录");
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const dir = await fs.realpath(folder);
  const stat = await fs.stat(dir);
  if (!allowed(dir) || (stat.mode & 0o077) || stat.uid !== process.getuid())
    throw new SetupError("备份目录必须由当前系统账号持有并仅允许本人访问");
  return dir;
}

async function sourceDump(target, passphrase, destination) {
  return connected(target, async (client, session) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await validateBackup(client);
    const { rows: [row] } = await client.query("SELECT pg_export_snapshot() AS snapshot, now() AS started");
    const report = await inventory(client);
    await dump(target, row.snapshot, passphrase, destination);
    await client.query("COMMIT");
    return {
      version, createdAt: row.started.toISOString(), source: fingerprint(session.database),
      owner: session.owner, major: session.major, report
    };
  });
}

async function openRegular(file) {
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stat = await fd.stat();
  if (!stat.isFile() || !stat.size) {
    await fd.close();
    throw new SetupError("备份文件缺失或无效");
  }
  return fd;
}

async function createBackup(env = process.env) {
  const { key, passphrase } = keys(env);
  const target = connection(env.BACKUP_DATABASE_URL);
  const base = await outputRoot(env.BACKUP_DIR);
  const staging = await fs.mkdtemp(path.join(base, ".incoming-"));
  try {
    const archive = path.join(staging, filename);
    const record = await sourceDump(target, passphrase, archive);
    const file = await openRegular(archive);
    try {
      record.bytes = (await file.stat()).size;
      record.sha256 = await replay(file, passphrase);
    } finally { await file.close(); }
    const auth = sign(key, record).toString("hex");
    await fs.writeFile(path.join(staging, manifest), JSON.stringify({ record, auth }, null, 2) + "\n",
      { mode: 0o600, flag: "wx", flush: true });
    const folder = "erp-" + record.createdAt.replace(/[-:.]/g, "") + "-" + path.basename(staging).slice(-6);
    await fs.rename(staging, path.join(base, folder));
    return { ...summary(record), folder };
  } catch (error) {
    // 只清理本次未完成的候选文件，绝不轮转、覆盖或移除已有备份。
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function readManifest(dir, key) {
  const file = await openRegular(path.join(dir, manifest));
  try {
    if ((await file.stat()).size > 4 * 1024 * 1024) throw new SetupError("备份清单过大");
    const { record, auth } = JSON.parse(await file.readFile("utf8"));
    if (record?.version !== version || typeof auth !== "string" || !/^[0-9a-f]{64}$/.test(auth) ||
        !timingSafeEqual(sign(key, record), Buffer.from(auth, "hex")))
      throw new SetupError("备份清单验证失败");
    return record;
  } finally { await file.close(); }
}

function summary(record) {
  return {
    ok: true, createdAt: record.createdAt, tables: record.report.tables.length,
    rows: record.report.tables.reduce((sum, table) => sum + table.count, 0),
    media: record.report.media, bytes: record.bytes
  };
}

// 恢复演练先复制密文到私有、无目录项的临时文件。核验和恢复只读这一份，
// 即使外部目录在核验后被替换，也无法向 pg_restore 提供另一套指令。
async function isolate(file, size) {
  const parent = os.tmpdir();
  const capacity = await fs.statfs(parent);
  if (capacity.bavail * capacity.bsize <= size) throw new SetupError("演练临时盘空间不足");
  const dir = await fs.mkdtemp(path.join(parent, "erp-restore-"));
  const name = path.join(dir, "archive");
  let copy;
  try {
    copy = await fs.open(name, "wx+", 0o600);
    await fs.unlink(name);
    let position = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, start: 0, end: size - 1 })) {
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await copy.write(chunk, offset, chunk.length - offset, position);
        if (!bytesWritten) throw new SetupError("无法写入隔离归档");
        offset += bytesWritten;
        position += bytesWritten;
      }
    }
    if (position !== size) throw new SetupError("备份文件长度不一致");
    return copy;
  } catch (error) {
    if (copy) await copy.close();
    throw error;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function encryptedDigest(file) {
  const hash = createHash("sha256");
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyBackup(dir, restore = false, env = process.env, afterMatch) {
  const { key, passphrase } = keys(env);
  const target = restore ? connection(env.RESTORE_TEST_DATABASE_URL, true) : null;
  if (!dir || !path.isAbsolute(dir)) throw new SetupError("请提供具体备份目录的绝对路径");
  const record = await readManifest(dir, key);
  const archive = await openRegular(path.join(dir, filename));
  let copy;
  try {
    if (record.bytes !== (await archive.stat()).size) throw new SetupError("归档长度不匹配");
    if (restore) copy = await isolate(archive, record.bytes);
    if (await encryptedDigest(copy || archive) !== record.sha256) throw new SetupError("归档摘要不匹配");
    if (await replay(copy || archive, passphrase) !== record.sha256) throw new SetupError("核验过程中归档内容已变化");
    if (!restore) return summary(record);
    return await connected(target, async (client, session) => {
      await validateTarget(client, session, record);
      const digest = await replay(copy, passphrase, target);
      if (digest !== record.sha256) throw new SetupError("恢复数据流与已验证的归档不一致");
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const report = await inventory(client);
      await client.query("COMMIT");
      if (!isDeepStrictEqual(report, record.report))
        throw new SetupError("演练库已恢复，但表内容、所有者、迁移历史或媒体不一致，请保留演练库排查");
      const result = { ...summary(record), restored: true, matched: true };
      // 升级演练只接受刚刚通过全量比对的副本，在同一管理员连接上持有恢复锁。
      return afterMatch ? afterMatch(client, report, result) : result;
    });
  } finally {
    if (copy) await copy.close();
    await archive.close();
  }
}

module.exports = { createBackup, verifyBackup, keys };
