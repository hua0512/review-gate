import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import { acquireCargo, queueStatus } from "../skills/cargo-fast-feedback/scripts/queue.mjs";

function queueDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("reserves per checkout, respects tighter limits and releases expired waiters", async t => {
  const dir = queueDir(t);
  const env = { ...process.env, CARGO_BUILD_JOBS: "1", NEXTEST_TEST_THREADS: "1", RUST_TEST_THREADS: "1" };
  const lease = await acquireCargo({ dir, env });
  try {
    assert.equal(lease.env.CARGO_BUILD_JOBS, "1");
    assert.equal(lease.env.NEXTEST_TEST_THREADS, "1");
    await assert.rejects(acquireCargo({ dir, waitMs: 200 }), /timed out/);
    const rows = await queueStatus(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "running");
    assert.equal(rows[0].threads, 1);
  } finally {
    lease.release();
  }
  assert.deepEqual(await queueStatus(dir), []);
});

it("coordinates separate processes, declines duplicates and recovers after owner death", async t => {
  const dir = queueDir(t);
  const source = new URL("../skills/cargo-fast-feedback/scripts/queue.mjs", import.meta.url).href;
  const program = `
    import { acquireCargo } from ${JSON.stringify(source)};
    await acquireCargo({ dir: process.argv[1], args: ["check"] });
    process.stdout.write("ready");
    setTimeout(() => {}, 15000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program, dir], { stdio: "pipe" });
  const closed = once(child, "close");
  try {
    await Promise.race([once(child.stdout, "data"), closed.then(() => { throw Error("owner failed"); })]);
    await assert.rejects(acquireCargo({ dir, args: ["check"] }), {
      exitCode: 75, message: /Duplicate Cargo request/,
    });
    const pending = acquireCargo({ dir, waitMs: 10000 });
    await sleep(100);
    assert.deepEqual((await queueStatus(dir)).map(r => r.state), ["running", "waiting"]);
    child.kill();
    await closed;
    const lease = await pending;
    lease.release();
    assert.deepEqual(await queueStatus(dir), []);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    await closed;
  }
});

it("lets independent checkouts share a batch within the host ceiling", async t => {
  const dir = queueDir(t);
  const runs = Array.from({ length: 10 }, async (_, index) => {
    const cwd = path.join(dir, String(index));
    fs.mkdirSync(cwd);
    const lease = await acquireCargo({ dir, cwd, waitMs: 10000 });
    try {
      const active = (await queueStatus(dir)).filter(r => r.state === "running");
      assert(active.reduce((sum, r) => sum + r.threads, 0) <= 8);
      assert(active.every(r => r.jobs >= 1 && r.threads >= 1));
      await sleep(45);
    } finally {
      lease.release();
    }
  });
  await Promise.all(runs);
  assert.deepEqual(await queueStatus(dir), []);
});
