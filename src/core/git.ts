import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertValidTaskId } from "./schema.ts";
import { GateError, type RepoContext } from "./state.ts";

export interface ChangedEntry {
  status: string;
  path: string;
  oldPath?: string;
}

export interface ReviewerDiffBundle {
  empty: boolean;
  stat: string;
  diff: string;
  truncated: boolean;
  excludedFiles: string[];
}

export const LOCKFILE_AND_GENERATED_EXCLUDES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "bun.lock",
  "bun.lockb",
  "composer.lock",
  "Gemfile.lock",
  "*.min.js",
  "*.min.css",
  "*.map",
] as const;

const DEFAULT_MAX_DIFF_LINES = 1500;
const DEFAULT_MAX_DIFF_BYTES = 60 * 1024;

function runGit(
  repoRoot: string,
  args: string[],
  envOverrides?: NodeJS.ProcessEnv,
): string {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? "").trim()
        : String(err);
    throw new GateError(
      "GIT_ERROR",
      `git ${args.join(" ")} failed: ${stderr}`,
    );
  }
}

/**
 * Snapshot the working tree (tracked edits, deletions, AND untracked non-ignored files)
 * into an immutable Git tree object without mutating HEAD, branches, or the real .git/index.
 */
export function snapshotWorkingTree(
  ctx: RepoContext,
  taskId: string,
  pinLabel?: string,
): string {
  const safeId = assertValidTaskId(taskId);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-idx-"));
  const tmpIndex = path.join(tmpDir, "index");
  const realIndex = path.join(ctx.gitDir, "index");

  try {
    // Only copy an existing index; never pre-create a 0-byte index file (git rejects 0-byte index).
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tmpIndex);
    }

    const idxEnv = { GIT_INDEX_FILE: tmpIndex };
    runGit(ctx.repoRoot, ["add", "-A"], idxEnv);
    const treeSha = runGit(ctx.repoRoot, ["write-tree"], idxEnv).trim();
    if (!/^[0-9a-f]{40}$/i.test(treeSha)) {
      throw new GateError(
        "GIT_SNAPSHOT_ERROR",
        `Unexpected git write-tree output: "${treeSha}"`,
      );
    }

    if (pinLabel) {
      const safeLabel = assertValidTaskId(pinLabel);
      runGit(ctx.repoRoot, [
        "update-ref",
        `refs/agent-gate/${safeId}/${safeLabel}`,
        treeSha,
      ]);
    }

    return treeSha;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export function pinTaskRef(
  ctx: RepoContext,
  taskId: string,
  label: string,
  treeSha: string,
): void {
  const safeId = assertValidTaskId(taskId);
  const safeLabel = assertValidTaskId(label);
  runGit(ctx.repoRoot, [
    "update-ref",
    `refs/agent-gate/${safeId}/${safeLabel}`,
    treeSha,
  ]);
}

export function deleteTaskRefs(ctx: RepoContext, taskId: string): string[] {
  const safeId = assertValidTaskId(taskId);
  const prefix = `refs/agent-gate/${safeId}`;
  const out = runGit(ctx.repoRoot, [
    "for-each-ref",
    "--format=%(refname)",
    prefix,
  ]);
  const refs = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const ref of refs) {
    runGit(ctx.repoRoot, ["update-ref", "-d", ref]);
  }
  return refs;
}

export function listTaskRefs(ctx: RepoContext, taskId: string): string[] {
  const safeId = assertValidTaskId(taskId);
  const out = runGit(ctx.repoRoot, [
    "for-each-ref",
    "--format=%(refname)",
    `refs/agent-gate/${safeId}`,
  ]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function listAllGateRefTaskIds(ctx: RepoContext): string[] {
  const out = runGit(ctx.repoRoot, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/agent-gate/",
  ]);
  const ids = new Set<string>();
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("refs/agent-gate/")) continue;
    const rest = trimmed.slice("refs/agent-gate/".length);
    const slash = rest.indexOf("/");
    const taskId = slash >= 0 ? rest.slice(0, slash) : rest;
    if (taskId) ids.add(taskId);
  }
  return [...ids].sort();
}

export function isDiffEmptyIgnoreCr(
  repoRoot: string,
  fromTree: string,
  toTree: string,
): boolean {
  if (fromTree === toTree) return true;
  const res = spawnSync(
    "git",
    ["diff", "--quiet", "--ignore-cr-at-eol", fromTree, toTree],
    {
      cwd: repoRoot,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw new GateError(
    "GIT_ERROR",
    `git diff --quiet failed with exit status ${String(res.status)}`,
  );
}

/**
 * Parse `git diff --name-status -z -M` cleanly regardless of spaces or Unicode in filenames.
 */
export function getChangedEntries(
  repoRoot: string,
  fromTree: string,
  toTree: string,
): ChangedEntry[] {
  if (fromTree === toTree) return [];
  const raw = runGit(repoRoot, [
    "diff",
    "--name-status",
    "-z",
    "-M",
    fromTree,
    toTree,
  ]);
  if (!raw) return [];

  const tokens = raw.split("\0");
  const entries: ChangedEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({ status, oldPath, path: newPath });
      }
    } else {
      const filePath = tokens[i++];
      if (filePath !== undefined) {
        entries.push({ status, path: filePath });
      }
    }
  }
  return entries;
}

function isExcludedFromInlineDiff(filePath: string): boolean {
  const base = path.posix.basename(filePath);
  for (const pat of LOCKFILE_AND_GENERATED_EXCLUDES) {
    if (pat.startsWith("*.")) {
      if (base.toLowerCase().endsWith(pat.slice(1).toLowerCase())) return true;
    } else if (base.toLowerCase() === pat.toLowerCase()) {
      return true;
    }
  }
  return false;
}

export function buildReviewerDiff(
  repoRoot: string,
  fromTree: string,
  toTree: string,
  opts?: { maxLines?: number; maxBytes?: number },
): ReviewerDiffBundle {
  const maxLines = opts?.maxLines ?? DEFAULT_MAX_DIFF_LINES;
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;

  if (isDiffEmptyIgnoreCr(repoRoot, fromTree, toTree)) {
    return {
      empty: true,
      stat: "",
      diff: "",
      truncated: false,
      excludedFiles: [],
    };
  }

  const stat = runGit(repoRoot, [
    "diff",
    "--stat",
    "--ignore-cr-at-eol",
    fromTree,
    toTree,
  ]).trim();

  const changed = getChangedEntries(repoRoot, fromTree, toTree);
  const excludedFiles = changed
    .map((e) => e.path)
    .filter((p) => isExcludedFromInlineDiff(p));

  const pathspecExcludes = LOCKFILE_AND_GENERATED_EXCLUDES.map(
    (pat) => `:(exclude,glob)**/${pat}`,
  );
  const rootExcludes = LOCKFILE_AND_GENERATED_EXCLUDES.map(
    (pat) => `:(exclude,glob)${pat}`,
  );

  const rawDiff = runGit(repoRoot, [
    "diff",
    "--ignore-cr-at-eol",
    fromTree,
    toTree,
    "--",
    ".",
    ...rootExcludes,
    ...pathspecExcludes,
  ]);

  let diff = rawDiff;
  let truncated = false;

  const lines = diff.split(/\r?\n/);
  if (lines.length > maxLines) {
    diff = lines.slice(0, maxLines).join("\n");
    truncated = true;
  }
  if (Buffer.byteLength(diff, "utf8") > maxBytes) {
    const buf = Buffer.from(diff, "utf8");
    diff = buf.subarray(0, maxBytes).toString("utf8");
    // Avoid splitting mid-line where possible
    const lastNl = diff.lastIndexOf("\n");
    if (lastNl > maxBytes * 0.7) {
      diff = diff.slice(0, lastNl);
    }
    truncated = true;
  }

  if (truncated) {
    diff +=
      "\n\n[DIFF TRUNCATED — inspect omitted large changed files directly on disk using read-only file tools.]";
  }

  return {
    empty: false,
    stat,
    diff,
    truncated,
    excludedFiles,
  };
}

export function generateNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}
