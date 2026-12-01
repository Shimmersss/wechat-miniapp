const fs = require("node:fs");
const path = require("node:path");
const { syncShared } = require("../../scripts/sync-cloudfunctions");

const modules = require("./modules");
const platform = path.join(__dirname, "platform");
const runtime = path.resolve(__dirname, "../.runtime");
const source = path.resolve(__dirname, "../../cloudfunctions");
const staging = fs.mkdtempSync(path.join(path.dirname(runtime), ".runtime-"));

try {
  const shared = path.join(staging, "shared");
  syncShared(shared, { exclude: ["gateway.js", "sms-provider.js", "storage-provider.js", "startup-timing.js"] });
  for (const file of ["gateway.js", "storage-provider.js"])
    fs.copyFileSync(path.join(platform, file), path.join(shared, file));
  fs.writeFileSync(path.join(shared, "startup-timing.js"), "module.exports = (routes) => routes;\n");
  for (const name of modules) {
    const dir = path.join(staging, name);
    fs.mkdirSync(dir);
    if (name === "auth") {
      fs.copyFileSync(path.join(platform, "auth.js"), path.join(dir, "index.js"));
    } else {
      for (const file of fs.readdirSync(path.join(source, name)).filter((f) => f.endsWith(".js")))
        fs.copyFileSync(path.join(source, name, file), path.join(dir, file));
    }
    fs.symlinkSync("../shared", path.join(dir, "shared"), "dir");
  }
  fs.rmSync(runtime, { recursive: true, force: true });
  fs.renameSync(staging, runtime);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
