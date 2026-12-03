import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ActivePointerSchema,
  TaskStateSchema,
  assertValidTaskId,
  type ActivePointer,
  type TaskState,
} from "./schema.ts";

export interface RepoContext {
  repoRoot: string;
  gitDir: string;
  gateDir: string;
  tasksDir: string;
  activePath: string;
}

export class GateError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "GateError";
    this.code = code;
    this.details = details;
  }
}

export function assertNotRecursiveChild(): void {
  if (process.env.REVIEW_GATE_CHILD === "1") {
    throw new GateError(
      "RECURSION_BLOCKED",
      "Refusing to run review-gate inside a child reviewer/advisor process (REVIEW_GATE_CHILD=1).",
    );
  }
}

function runGitTrimmed(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? "").trim()
        : String(err);
    throw new GateError(
      "GIT_ERROR",
      `git ${args.join(" ")} failed in ${cwd}: ${stderr}`,
    );
  }
}

export function resolveRepoContext(cwd: string = process.cwd()): RepoContext {
  const absCwd = path.resolve(cwd);
  const rawTopLevel = runGitTrimmed(absCwd, ["rev-parse", "--show-toplevel"]);
  const rawGitDir = runGitTrimmed(absCwd, ["rev-parse", "--git-dir"]);

  const repoRoot = fs.realpathSync(rawTopLevel);
  const resolvedGitDir = path.isAbsolute(rawGitDir)
    ? rawGitDir
    : path.resolve(absCwd, rawGitDir);
  const gitDir = fs.realpathSync(resolvedGitDir);
  const gateDir = path.join(gitDir, "agent-gate");
  const tasksDir = path.join(gateDir, "tasks");
  const activePath = path.join(gateDir, "active.json");

  return { repoRoot, gitDir, gateDir, tasksDir, activePath };
}

function ensureGateDirs(ctx: RepoContext): void {
  fs.mkdirSync(ctx.tasksDir, { recursive: true });
}

function atomicWriteJson(targetPath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8" });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function getTaskPath(ctx: RepoContext, taskId: string): string {
  const safeId = assertValidTaskId(taskId);
  return path.join(ctx.tasksDir, `${safeId}.json`);
}

export function readActivePointer(ctx: RepoContext): ActivePointer | null {
  if (!fs.existsSync(ctx.activePath)) return null;
  const raw = JSON.parse(fs.readFileSync(ctx.activePath, "utf8")) as unknown;
  return ActivePointerSchema.parse(raw);
}

export function writeActivePointer(
  ctx: RepoContext,
  taskId: string | null,
): ActivePointer {
  ensureGateDirs(ctx);
  if (taskId !== null) assertValidTaskId(taskId);
  const pointer: ActivePointer = {
    task_id: taskId,
    updated_at: new Date().toISOString(),
  };
  atomicWriteJson(ctx.activePath, pointer);
  return pointer;
}

export function readTaskState(ctx: RepoContext, taskId: string): TaskState {
  const taskPath = getTaskPath(ctx, taskId);
  if (!fs.existsSync(taskPath)) {
    throw new GateError(
      "TASK_NOT_FOUND",
      `Task "${taskId}" does not exist in ${ctx.tasksDir}`,
    );
  }
  const raw = JSON.parse(fs.readFileSync(taskPath, "utf8")) as unknown;
  return TaskStateSchema.parse(raw);
}

export function writeTaskState(ctx: RepoContext, state: TaskState): TaskState {
  ensureGateDirs(ctx);
  const validated = TaskStateSchema.parse({
    ...state,
    updated_at: new Date().toISOString(),
  });
  atomicWriteJson(getTaskPath(ctx, validated.task_id), validated);
  return validated;
}

export function resolveTaskState(
  ctx: RepoContext,
  explicitTaskId?: string,
): TaskState {
  if (explicitTaskId) {
    return readTaskState(ctx, explicitTaskId);
  }
  const pointer = readActivePointer(ctx);
  if (!pointer?.task_id) {
    throw new GateError(
      "NO_ACTIVE_TASK",
      `No active review-gate task in worktree ${ctx.repoRoot}. Pass task_id or run init first.`,
    );
  }
  return readTaskState(ctx, pointer.task_id);
}

export function listTaskIds(ctx: RepoContext): string[] {
  if (!fs.existsSync(ctx.tasksDir)) return [];
  return fs
    .readdirSync(ctx.tasksDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort();
}

export function deleteTaskFile(ctx: RepoContext, taskId: string): boolean {
  const taskPath = getTaskPath(ctx, taskId);
  if (!fs.existsSync(taskPath)) return false;
  fs.unlinkSync(taskPath);
  return true;
}

/**
 * Enumerates task IDs across the main repo and all linked worktrees so pruning
 * orphan `refs/agent-gate/<id>/*` in one worktree never deletes another worktree's live refs.
 */
export function listTaskIdsAcrossAllWorktrees(ctx: RepoContext): Set<string> {
  const known = new Set<string>(listTaskIds(ctx));
  let rawCommonDir: string;
  try {
    rawCommonDir = runGitTrimmed(ctx.repoRoot, [
      "rev-parse",
      "--git-common-dir",
    ]);
  } catch {
    return known;
  }

  const commonDir = fs.realpathSync(
    path.isAbsolute(rawCommonDir)
      ? rawCommonDir
      : path.resolve(ctx.repoRoot, rawCommonDir),
  );

  const scanTasksDir = (tasksDir: string) => {
    if (!fs.existsSync(tasksDir)) return;
    for (const name of fs.readdirSync(tasksDir)) {
      if (name.endsWith(".json")) {
        known.add(name.slice(0, -".json".length));
      }
    }
  };

  scanTasksDir(path.join(commonDir, "agent-gate", "tasks"));
  const worktreesDir = path.join(commonDir, "worktrees");
  if (fs.existsSync(worktreesDir)) {
    for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        scanTasksDir(
          path.join(worktreesDir, entry.name, "agent-gate", "tasks"),
        );
      }
    }
  }
  return known;
}
