const { createBackup, verifyBackup } = require("./index");
const { SetupError } = require("../config");

async function main() {
  process.umask(0o077);
  const [action, ...args] = process.argv.slice(2);
  if (action === "create" && !args.length) return createBackup();
  if (action === "upgrade-test" && args.length === 1) return require("./upgrade").rehearse(args[0]);
  if (["verify", "restore-test"].includes(action) && args.length === 1)
    return verifyBackup(args[0], action === "restore-test");
  throw new SetupError("使用 backup、backup:verify、restore:test 或 upgrade:test 命令，核验与演练需要一个备份目录");
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
  const code = /^[A-Z0-9_]{2,40}$/.test(error.code || "") ? error.code : "FAILED";
  const problem = error instanceof SetupError ? error.message : "请核实数据库、文件权限、清单格式及磁盘空间";
  console.error(JSON.stringify({ ok: false, code, problem }));
  process.exitCode = 1;
});
