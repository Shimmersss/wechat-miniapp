const { createPool } = require("./db");

async function bootstrap(pool, userId, name) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('staff-admin-roster', 0))");
    const active = await client.query("SELECT id FROM staff WHERE role_key = 'boss' AND status = 'active'");
    if (active.rowCount) throw new Error("已有在职老板，请通过员工管理绑定");
    const user = await client.query("SELECT id FROM users WHERE id = $1 AND status = 'active'", [userId]);
    if (!user.rowCount) throw new Error("绑定编号无效，请先在小程序使用微信登录");
    await client.query("INSERT INTO staff(user_id, name, role_key) VALUES ($1, $2, 'boss')", [userId, name]);
    await client.query(`
      INSERT INTO audit_logs(actor_id, action, object_id, reason, request_id)
      VALUES ($1, '初始化老板', $1::uuid::text, '服务器管理员初始化首位老板', 'vps-bootstrap')
    `, [userId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  (async () => {
    const [userId, name] = process.argv.slice(2);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(userId || "") || !name?.trim() || name.trim().length > 100)
      throw new Error("用法：npm run bootstrap -- <员工登录页绑定编号> <员工姓名>");
    const pool = createPool(process.env.MIGRATION_DATABASE_URL);
    try {
      await bootstrap(pool, userId, name.trim());
      console.log("已绑定首位老板，请在小程序重新使用微信登录员工端。");
    } finally {
      await pool.end();
    }
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { bootstrap };
