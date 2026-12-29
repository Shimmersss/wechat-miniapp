const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Readable, Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setImmediate: turn } = require("node:timers/promises");
const { restoreTail } = require("../src/backup/streams");

function collect(chunks) {
  return new Writable({ write(chunk, encoding, next) { chunks.push(chunk); next(); } });
}

test("恢复管道在上游成功退出前留住最后一块，前面的数据持续传输", async () => {
  const checked = Promise.withResolvers(), chunks = [];
  const first = Buffer.alloc(512 * 1024, 42);
  const final = Buffer.from([2, 1, 0]);
  const pump = pipeline(Readable.from([first, final]), restoreTail(checked.promise), collect(chunks));
  await turn();
  assert.deepEqual(chunks, [first]);
  checked.resolve();
  await pump;
  assert.deepEqual(chunks, [first, final]);
});

test("单块归档等待上游结果，失败不会送出尾块或吞掉错误", async () => {
  const checked = Promise.withResolvers(), chunks = [];
  const pump = pipeline(Readable.from([Buffer.alloc(256)]), restoreTail(checked.promise), collect(chunks));
  await turn();
  assert.equal(chunks.length, 0);
  checked.reject(new Error("源进程未成功完成"));
  await assert.rejects(pump, /源进程未成功完成/);
  assert.equal(chunks.length, 0);
});
