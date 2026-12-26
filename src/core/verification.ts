import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getChangedEntries, snapshotWorkingTree } from "./git.ts";
import { getBundledSkillsRoot } from "./install-skills.ts";
import type { TaskState } from "./schema.ts";
import {
  assertNotRecursiveChild, GateError, getTaskPath, readTaskState, resolveTaskState,
  writeTaskState, type RepoContext,
} from "./state.ts";
import { DEFAULT_TIMEOUT_MS, runVerifyCommand, type VerifyResult } from "./verify.ts";

export const PLAN_RUNNERS = ["shell", "cargo", "nextest"] as const;

export function planVerification(ctx: RepoContext, input: {
  runner: typeof PLAN_RUNNERS[number];
  task_id?: string;
  files?: string[];
  concurrency?: number;
}) {
  assertNotRecursiveChild();
  if (input.runner === "shell") {
    const { contract } = resolveTaskState(ctx, input.task_id);
    return { ok: true, runner: input.runner, verify_cmd: contract.verify_cmd };
  }
  let files = input.files;
  if (!files?.length) {
    const state = resolveTaskState(ctx, input.task_id);
    const tree = snapshotWorkingTree(ctx, state.task_id);
    files = getChangedEntries(ctx.repoRoot, state.git.base_tree, tree)
      .flatMap(entry => entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]);
    if (!files.length) throw new GateError("EMPTY_PLAN", "No task changes. Supply planned file paths.");
  }
  // Planner output is advisory. Only the orchestrator can bind a command via init or amend.
  const helper = path.join(getBundledSkillsRoot(), "cargo-fast-feedback", "scripts", "cargo-fast.mjs");
  try {
    const raw = execFileSync(process.execPath, [
      helper, "plan", ...(input.runner === "nextest" ? ["--nextest"] : []),
      "--concurrency", String(input.concurrency ?? 1), "--", ...files,
    ], {
      cwd: ctx.repoRoot, encoding: "utf8", windowsHide: true, timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024,
    });
    const plan = JSON.parse(raw);
    return { ok: plan.commands.length > 0, runner: input.runner, ...plan };
  } catch (error) {
    const detail = error instanceof Error && "stderr" in error && error.stderr
      ? String(error.stderr) : error instanceof Error ? error.message : String(error);
    throw new GateError("PLAN_FAILED", detail.slice(0, 2048));
  }
}

function cacheKey(ctx: RepoContext, state: TaskState, tree: string): string | null {
  if (!state.contract.verify_cache_sec) return null;
  // Common service URLs signal external inputs even when the command looks local.
  if (Object.entries(process.env).some(([name, value]) =>
    value && /(^|_)(DATABASE|POSTGRES|REDIS|VALKEY)(_TEST)?_URL$/i.test(name))) return null;

  const versions = [process.version, process.platform, process.arch];
  const cmd = state.contract.verify_cmd;
  if (/\bcargo\b/i.test(cmd)) {
    // An indirect wrapper or a toolchain override cannot be identified reliably.
    if (!/^cargo\s+[a-z]/.test(cmd) || /[;&|$\r\n]/.test(cmd)) return null;
    const tools = [["cargo", "-V"], ["rustc", "-vV"]];
    if (/\bnextest\b/.test(cmd)) tools.push(["cargo", "nextest", "--version"]);
    try {
      for (const [tool, ...args] of tools) {
        versions.push(execFileSync(tool, args, {
          cwd: ctx.repoRoot, encoding: "utf8", windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
        }));
      }
    } catch {
      return null;
    }
  }
  const env = Object.keys(process.env).sort().map(name => [name, process.env[name]]);
  return crypto.createHash("sha256").update(JSON.stringify([
    ctx.gitDir, state.task_id, state.created_at, state.contract, tree, versions, env,
  ])).digest("hex");
}

function assertUnchanged(ctx: RepoContext, state: TaskState) {
  const live = readTaskState(ctx, state.task_id);
  if (JSON.stringify(live) !== JSON.stringify(state)) {
    throw new GateError("TASK_CHANGED", "Task changed during verification. Retry with the current contract.");
  }
}

// Only the gate writes receipts. A successful result binds the tree on both sides of the run.
// The lock also protects separate CLI processes sharing this task's persisted counters.
export async function verifyTree(
  ctx: RepoContext,
  state: TaskState,
  tree: string,
  run: typeof runVerifyCommand = runVerifyCommand,
  force = false,
): Promise<{ state: TaskState; verify: VerifyResult }> {
  const lock = getTaskPath(ctx, state.task_id) + ".verify.lock";
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw new GateError("CONCURRENT_RUN_IN_PROGRESS", "This task is already verifying. Retry after it finishes.");
  }
  try {
    assertUnchanged(ctx, state);
    const key = cacheKey(ctx, state, tree);
    const { receipt, stats } = state.verification;
    const age = receipt ? Date.now() - receipt.finished_ms : -1;
    const ttl = (state.contract.verify_cache_sec ?? 0) * 1000;
    if (!force && receipt && receipt.key === key && age >= 0 && age < ttl) {
      if (snapshotWorkingTree(ctx, state.task_id) !== tree) {
        throw new GateError("TREE_CHANGED", "Working tree changed during cache lookup. Retry verification.");
      }
      assertUnchanged(ctx, state);
      const saved = writeTaskState(ctx, {
        ...state, verification: { receipt, stats: { ...stats, hits: stats.hits + 1 } },
      });
      return { state: saved, verify: {
        ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "",
        cached: true, originalDurationMs: receipt.duration_ms, durationMs: 0,
      } };
    }

    // Drop prior evidence before running so cancellation cannot revive a previous pass.
    if (receipt || state.mode2.pending_review) {
      assertUnchanged(ctx, state);
      state = writeTaskState(ctx, {
        ...state,
        mode2: { ...state.mode2, pending_review: null },
        verification: { stats, receipt: null },
      });
    }
    const timeoutMs = state.contract.verify_timeout_sec
      ? state.contract.verify_timeout_sec * 1000 : DEFAULT_TIMEOUT_MS;
    const result = await run(ctx.repoRoot, state.contract.verify_cmd, { timeoutMs });
    const stable = snapshotWorkingTree(ctx, state.task_id) === tree;
    assertUnchanged(ctx, state);
    const ok = stable && result.ok && !result.timedOut && result.exitCode === 0;
    const saved = writeTaskState(ctx, {
      ...state,
      verification: {
        receipt: ok && key ? { key, finished_ms: Date.now(), duration_ms: result.durationMs } : null,
        stats: {
          runs: stats.runs + 1, hits: stats.hits,
          failures: stats.failures + Number(!ok),
          timeouts: stats.timeouts + Number(result.timedOut),
          duration_ms: stats.duration_ms + result.durationMs,
        },
      },
    });
    if (!stable) {
      throw new GateError("TREE_CHANGED", "Verification changed or raced a working-tree edit. Recheck the diff and retry.");
    }
    return { state: saved, verify: { ...result, ok, cached: false } };
  } finally {
    fs.unlinkSync(lock);
  }
}
