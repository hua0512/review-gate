import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { verificationBudget } from "./budget.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const defaultDir = path.join(os.homedir(), ".review-gate", "queue");
const waitLimit = 30 * 60 * 1000;

async function openQueue(dir) {
  const sqlite = await import("node:sqlite");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, digest(os.hostname() + process.platform).slice(0, 16) + ".sqlite");
  const Database = sqlite.Database ?? sqlite.DatabaseSync;
  const db = new Database(file, { timeout: 5000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER NOT NULL, child INTEGER,
      workspace TEXT NOT NULL, request TEXT, queued INTEGER NOT NULL,
      jobs INTEGER DEFAULT 0, threads INTEGER DEFAULT 0
    )`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

// Serialize admission decisions only. No transaction spans a build or a sleep.
function update(db, action) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT * FROM runs ORDER BY id").all().filter(row => {
      if (alive(row.pid) || alive(row.child)) return true;
      db.prepare("DELETE FROM runs WHERE id = ?").run(row.id);
      return false;
    });
    const result = action(rows);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** @returns {Promise<Array<{pid: number, child: number | null, state: "running" | "waiting", elapsedMs: number, jobs: number, threads: number}>>} */
export async function queueStatus(dir = defaultDir) {
  const db = await openQueue(dir);
  try {
    return update(db, rows => rows.map(({ pid, child, queued, jobs, threads }) => ({
      pid, child, state: jobs ? "running" : "waiting", elapsedMs: Date.now() - queued, jobs, threads,
    })));
  } finally {
    db.close();
  }
}

function clamp(value, cap) {
  return /^[1-9]\d*$/.test(value) ? Math.min(Number(value), cap) : cap;
}

// Raw Cargo invocations have no lease. Sample executable names only, outside
// the transaction. An unavailable process list never blocks verification.
const probeProcesses = promisify(execFile);
async function cargoCount() {
  const win = process.platform === "win32";
  try {
    const { stdout } = await probeProcesses(win ? "tasklist.exe" : "ps",
      win ? ["/FI", "IMAGENAME eq cargo.exe", "/FO", "CSV", "/NH"] : ["-A", "-o", "comm="],
      { encoding: "utf8", windowsHide: true, timeout: 1000 });
    return stdout.split(/\r?\n/).filter(line =>
      win ? /^"cargo\.exe",/i.test(line) : path.basename(line.trim()) === "cargo",
    ).length;
  } catch {
    return 0;
  }
}

// A running Cargo process cannot shrink its allocation. Reserve its original
// limits until exit and split remaining capacity among queued checkouts.
function admit(db, rows, id, env, observed) {
  const active = rows.filter(row => row.jobs);
  const waiting = rows.filter(row => !row.jobs);
  const busy = new Set(active.map(row => row.workspace));
  const eligible = waiting.filter(row => {
    if (busy.has(row.workspace)) return false;
    busy.add(row.workspace);
    return true;
  });
  if (eligible[0]?.id !== id) return null;
  const capacity = verificationBudget(1, 8);
  const jobs = capacity.cargoBuildJobs - active.reduce((sum, r) => sum + r.jobs, 0);
  const threads = capacity.testThreads - active.reduce((sum, r) => sum + r.threads, 0);
  // Extra processes are a pressure signal only. Never wait on an unowned PID.
  const external = Math.max(0, observed - active.length);
  const batch = Math.min(eligible.length + external, jobs, threads);
  if (batch < 1) return null;
  const buildJobs = clamp(env.CARGO_BUILD_JOBS, Math.floor(jobs / batch));
  const nextest = clamp(env.NEXTEST_TEST_THREADS, Math.floor(threads / batch));
  const standard = clamp(env.RUST_TEST_THREADS, Math.floor(threads / batch));
  db.prepare("UPDATE runs SET jobs = ?, threads = ? WHERE id = ?")
    .run(buildJobs, Math.max(nextest, standard), id);
  return {
    CARGO_BUILD_JOBS: String(buildJobs),
    NEXTEST_TEST_THREADS: String(nextest),
    RUST_TEST_THREADS: String(standard),
  };
}

/**
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, args?: string[] | null, dir?: string,
 *          waitMs?: number, report?: (message: string) => void}} options
 */
export async function acquireCargo({
  cwd = process.cwd(), env = process.env, args = null, dir = defaultDir,
  waitMs = waitLimit, report = () => {},
} = {}) {
  const workspace = digest(realpathSync.native(cwd));
  // Identical interactive requests have one owner. A Gate always needs its own
  // evidence and queues normally. Never infer a pass from another process.
  const request = args && digest(JSON.stringify(args));
  const db = await openQueue(dir);
  const start = Date.now();
  let id;
  function release() {
    try {
      if (id) db.prepare("DELETE FROM runs WHERE id = ?").run(id);
    } finally {
      db.close();
    }
  }
  try {
    id = update(db, rows => {
      const owner = request && rows.find(row => row.workspace === workspace && row.request === request);
      if (owner) throw Object.assign(new Error(
        `Duplicate Cargo request owned by PID ${owner.pid}. No new verification ran. Check the owning session.`,
      ), { exitCode: 75 });
      return db.prepare("INSERT INTO runs (pid, workspace, request, queued) VALUES (?, ?, ?, ?)")
        .run(process.pid, workspace, request, start).lastInsertRowid;
    });
    // Coalesce near-simultaneous launches before the first job takes all slots.
    let [observed] = await Promise.all([cargoCount(), sleep(Math.min(150, waitMs))]);
    let announced = false;
    let sampled = Date.now();
    while (Date.now() - start < waitMs) {
      if (Date.now() - sampled > 3000) {
        observed = await cargoCount();
        sampled = Date.now();
      }
      const limits = update(db, rows => admit(db, rows, id, env, observed));
      if (limits) {
        report(`running with ${limits.CARGO_BUILD_JOBS} build jobs, ${limits.NEXTEST_TEST_THREADS} nextest threads after ${Date.now() - start}ms`);
        return {
          env: limits, release,
          track(pid) {
            // A failed PID update must never detach a child we already launched.
            try {
              db.prepare("UPDATE runs SET child = ? WHERE id = ?").run(pid, id);
            } catch (error) {
              console.error("[cargo queue] child tracking failed:", error.message);
            }
          },
        };
      }
      if (!announced) report("waiting for local Cargo capacity");
      announced = true;
      await sleep(Math.min(350, waitMs));
    }
    throw new Error("Local Cargo queue wait timed out. Inspect review-gate queue.");
  } catch (error) {
    release();
    throw error;
  }
}

/** @param {string[]} args @returns {Promise<number>} */
export async function runCargo(args, options = {}) {
  if (!args.length) throw new Error("Expected Cargo arguments, e.g. cargo check --tests");
  const lease = await acquireCargo({
    report: message => console.error("[cargo queue]", message), ...options, args,
  });
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn("cargo", args, {
        cwd: options.cwd, stdio: "inherit", windowsHide: true,
        env: { ...process.env, ...options.env, ...lease.env },
      });
      child.once("error", reject);
      child.once("close", code => resolve(code ?? 1));
      if (child.pid) lease.track(child.pid);
    });
  } finally {
    lease.release();
  }
}
