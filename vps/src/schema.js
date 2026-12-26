const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "../..");
const sha = value => createHash("sha256").update(value).digest("hex");

function migrations(base = root) {
  const entries = [{ lane: "storage", version: "00000000000000_storage.sql", file: path.join(base, "vps/sql/storage.sql") }];
  for (const lane of ["cloudbase/migrations", "vps/sql/migrations"]) {
    const dir = path.join(base, lane);
    for (const version of fs.readdirSync(dir)) {
      if (!/\.sql$/i.test(version)) continue;
      if (!/^\d{14}_[A-Za-z0-9_]+\.sql$/.test(version)) throw Error("迁移文件名无效，请使用 14 位版本号和英文名称");
      entries.push({ lane, version, file: path.join(dir, version) });
    }
  }
  const versions = new Set();
  return entries.sort((a, b) => a.version < b.version ? -1 : 1).map(entry => {
    const stamp = entry.version.slice(0, 14);
    if (versions.has(stamp)) throw Error("迁移版本重复 " + stamp);
    versions.add(stamp);
    if (!fs.lstatSync(entry.file).isFile()) throw Error("迁移必须是普通文件 " + entry.version);
    const sql = fs.readFileSync(entry.file, "utf8");
    if (!sql.trim()) throw Error("迁移内容为空 " + entry.version);
    return { ...entry, sql, sha256: sha(sql) };
  });
}

function schemaDigest(entries) {
  return sha(entries.map(row => row.version + "=" + row.sha256).sort().join("\n"));
}

// 两个迁移目录可以独立追加，但不能悄悄补跑同目录中已经跨过的版本。
function compareHistory(entries, rows) {
  const applied = new Map(rows.map(row => [row.version, row.sha256]));
  const known = new Set(entries.map(entry => entry.version));
  const unknown = Array.from(applied.keys()).filter(v => !known.has(v)).sort();
  const modified = [], pending = [], gaps = [];
  const seen = new Set();
  for (const { version, sha256, lane } of [...entries].reverse()) {
    if (applied.has(version)) {
      if (applied.get(version) !== sha256) modified.push(version);
      seen.add(lane);
    } else if (seen.has(lane) || (lane === "storage" && applied.size)) {
      gaps.push(version);
    } else pending.push(version);
  }
  const compatible = !unknown.length && !gaps.length && !modified.length;
  return {
    applied: applied.size, total: entries.length, pending: pending.reverse(),
    modified: modified.reverse(), gaps: gaps.reverse(), unknown, compatible,
    current: compatible && pending.length === 0
  };
}

module.exports = { migrations, schemaDigest, compareHistory };
