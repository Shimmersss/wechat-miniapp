// 仅供隔离演练建立历史库。正式迁移逻辑始终应用完整历史，不提供跳过脚本的开关。
async function prepareHistory(client, entries) {
  await client.query(`CREATE SCHEMA vps_meta;
    CREATE TABLE vps_meta.schema_migrations(
      version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  for (const row of entries) {
    await client.query("BEGIN");
    try {
      await client.query(row.sql);
      await client.query("INSERT INTO vps_meta.schema_migrations(version,sha256) VALUES($1,$2)", [row.version,row.sha256]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error("建立历史库失败 " + row.version + " (" + (error.code || "SQL") + ")", { cause:error });
    }
  }
}

module.exports = { prepareHistory };
