const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { test } = require("node:test");
const { targets } = require("../src/backup/test-targets");

test("业务回归只接收同一个本地 _test 库的两个独立账号，拒绝参数覆盖和通用环境回退", () => {
  const password = () => randomBytes(24).toString("hex");
  const url = (role, secret) => "postgresql://" + role + ":" + secret + "@127.0.0.1:5433/store_test";
  const ownerKey = password(), appKey = password();
  const owner = url("owner", ownerKey), app = url("app", appKey);
  const verify = (a, b) => targets({ TEST_DATABASE_URL:a, TEST_MIGRATION_DATABASE_URL:b,
    RESTORE_TEST_DATABASE_URL:"bad", MIGRATION_DATABASE_URL:owner, DATABASE_URL:app });
  assert.equal(verify(app, owner).app.database, "store_test");
  for (const [a,b] of [[undefined,owner],[app,undefined],["bad",owner],[app,app],[url("owner", appKey),owner],
    [url("app", ownerKey),owner],[url("app",""),owner],[app,owner.replace("5433","5434")],
    [app,owner.replace("store_test","other_test")],[app+"?database=production",owner],[app,owner+"#fragment"]]) {
    assert.throws(() => verify(a,b), err => !err.message.includes(appKey) && !err.message.includes(ownerKey));
  }
  for (const [from,to] of [["127.0.0.1","store.invalid"],["store_test","store"],["store_test","store%5ftest"],
    ["store_test","t".repeat(60)+"_test"],["store_test","store_test?sslmode=disable"]])
    assert.throws(() => verify(app.replace(from,to),owner.replace(from,to)));
});
