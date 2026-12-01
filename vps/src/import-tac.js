const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");
const { createPool } = require("./db");

async function importTac(pool, csv) {
  const client = await pool.connect();
  try {
    const { rows: models } = await client.query(`
      SELECT id, brand, brand_label, name FROM models
      WHERE category_id IN ('phone','tablet') ORDER BY id
    `);
    const parser = spawn("python3", [
      "-B", path.resolve(__dirname, "../../scripts/import-open-tac.py"), csv, "--models-stdin",
    ], { stdio: ["pipe", "pipe", "inherit"] });
    const done = new Promise((resolve, reject) => {
      parser.once("error", reject);
      parser.once("close", (code) => code === 0 ? resolve() : reject(new Error("TAC 数据解析失败")));
    });
    done.catch(() => {});
    parser.stdin.on("error", () => {});
    parser.stdin.end(JSON.stringify(models));
    await client.query("BEGIN");
    let batch = [], catalogued = 0, inserted = 0, matched = 0;
    async function write() {
      if (!batch.length) return;
      const result = await client.query(`
        INSERT INTO imei_open_tac_catalog(tac, brand, description, source, model_id)
        SELECT tac, brand, description, source, model_id
        FROM jsonb_to_recordset($1::jsonb) AS incoming(tac text, brand text, description text, source text, model_id text)
        ON CONFLICT (tac) DO NOTHING
      `, [JSON.stringify(batch)]);
      inserted += result.rowCount;
      batch = [];
    }
    try {
      for await (const line of createInterface({ input: parser.stdout, crlfDelay: Infinity })) {
        const row = JSON.parse(line);
        catalogued++;
        if (row.model_id) matched++;
        batch.push(row);
        if (batch.length >= 1500) await write();
      }
      await done;
      await write();
      if (!catalogued) throw new Error("CSV 中没有可导入的 TAC");
      await client.query("COMMIT");
      return { catalogued, inserted, matched };
    } catch (error) {
      if (parser.exitCode === null) parser.kill();
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}

(async () => {
  const [csv] = process.argv.slice(2);
  if (!csv) throw new Error("用法：npm run import:tac -- /绝对路径/tac_full.csv");
  const pool = createPool(process.env.MIGRATION_DATABASE_URL);
  try {
    console.log(JSON.stringify(await importTac(pool, csv)));
  } finally {
    await pool.end();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
