import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { ChangedEntry } from "./git.ts";
import type { TaskContract, TaskMode } from "./schema.ts";

export interface ScopeViolation {
  path: string;
  reason:
    | "outside_repo"
    | "protected_test"
    | "outside_allowed_files"
    | "protected_manifest";
  detail: string;
}

export interface ScopeCheckResult {
  ok: boolean;
  violations: ScopeViolation[];
}

export const IMPLICIT_PROTECTED_MANIFESTS = [
  "package.json",
  "**/package.json",
  "tsconfig.json",
  "tsconfig.*.json",
  "**/tsconfig.json",
  "**/tsconfig.*.json",
  "Cargo.toml",
  "**/Cargo.toml",
  "pyproject.toml",
  "**/pyproject.toml",
  "vitest.config.*",
  "**/vitest.config.*",
  "jest.config.*",
  "**/jest.config.*",
  "pytest.ini",
  "**/pytest.ini",
  ".github/workflows/**",
] as const;

export function isCaseInsensitiveFilesystem(repoRoot: string): boolean {
  if (process.platform === "win32" || process.platform === "darwin") {
    return true;
  }
  // WSL mounts Windows NTFS drives under /mnt/<drive>/...
  if (/^\/mnt\/[a-z](\/|$)/i.test(repoRoot)) {
    return true;
  }
  return false;
}

function resolveWithNearestExistingAncestor(absPath: string): string {
  const missingSegments: string[] = [];
  let cursor = path.resolve(absPath);

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return missingSegments.length > 0
    ? path.join(realBase, ...missingSegments)
    : realBase;
}

/**
 * Resolve any absolute or relative input path to a normalized repo-relative POSIX path.
 * Returns null if the resolved path escapes repoRoot (including via symlinks/junctions or ..).
 */
export function normalizeRepoRelativePath(
  repoRoot: string,
  inputPath: string,
): string | null {
  const realRoot = fs.realpathSync(repoRoot);
  const candidateAbs = path.isAbsolute(inputPath)
    ? inputPath
    : path.resolve(realRoot, inputPath);
  const resolved = resolveWithNearestExistingAncestor(candidateAbs);

  const rel = path.relative(realRoot, resolved);
  if (!rel) return "";
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join("/").replace(/^\.\//, "");
}

function normalizePattern(pattern: string): string {
  return pattern.replace(/\\/g, "/").replace(/^\.\//, "");
}

function matchesAny(
  relPosix: string,
  patterns: readonly string[],
  nocase: boolean,
): boolean {
  if (patterns.length === 0) return false;
  const matcher = picomatch(
    patterns.map((p) => normalizePattern(p)),
    { dot: true, nocase },
  );
  return matcher(relPosix);
}

/**
 * A catch-all glob like `**` or `*` does NOT implicitly waive build/test manifest protection;
 * only an explicit pattern targeting that manifest (e.g., `package.json`, `apps/web/package.json`,
 * `.github/workflows/**`) opts it in.
 */
function isManifestExplicitlyAllowed(
  relPosix: string,
  allowedPatterns: readonly string[],
  nocase: boolean,
): boolean {
  const nonCatchAll = allowedPatterns
    .map((p) => normalizePattern(p))
    .filter((p) => p !== "*" && p !== "**" && p !== "**/*");
  return matchesAny(relPosix, nonCatchAll, nocase);
}

export function checkPathAgainstContract(
  repoRoot: string,
  inputPath: string,
  contract: TaskContract,
  mode: TaskMode,
  opts?: { nocase?: boolean },
): ScopeViolation | null {
  const nocase = opts?.nocase ?? isCaseInsensitiveFilesystem(repoRoot);
  const relPosix = normalizeRepoRelativePath(repoRoot, inputPath);
  if (relPosix === null) {
    return {
      path: inputPath,
      reason: "outside_repo",
      detail: `Path "${inputPath}" escapes repository root.`,
    };
  }

  // Always allow .git-internal paths? No — agents must NEVER modify .git/**!
  if (relPosix === ".git" || relPosix.startsWith(".git/")) {
    return {
      path: relPosix,
      reason: "outside_allowed_files",
      detail: `Direct modification inside .git/ is forbidden ("${relPosix}").`,
    };
  }

  if (matchesAny(relPosix, contract.protected_tests, nocase)) {
    return {
      path: relPosix,
      reason: "protected_test",
      detail: `Path "${relPosix}" matches contract.protected_tests.`,
    };
  }

  const enforceAllowList =
    mode === "advisor_impl" || contract.allowed_files.length > 0;

  if (
    enforceAllowList &&
    contract.allowed_files.length > 0 &&
    !matchesAny(relPosix, contract.allowed_files, nocase)
  ) {
    return {
      path: relPosix,
      reason: "outside_allowed_files",
      detail: `Path "${relPosix}" is outside contract.allowed_files.`,
    };
  }

  if (
    enforceAllowList &&
    matchesAny(relPosix, IMPLICIT_PROTECTED_MANIFESTS, nocase) &&
    !isManifestExplicitlyAllowed(relPosix, contract.allowed_files, nocase)
  ) {
    return {
      path: relPosix,
      reason: "protected_manifest",
      detail: `Path "${relPosix}" is a protected build/test manifest not explicitly authorized in contract.allowed_files.`,
    };
  }

  return null;
}

export function checkChangedEntriesAgainstContract(
  repoRoot: string,
  entries: readonly ChangedEntry[],
  contract: TaskContract,
  mode: TaskMode,
  opts?: { nocase?: boolean },
): ScopeCheckResult {
  const violations: ScopeViolation[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const pathsToCheck = entry.oldPath
      ? [entry.oldPath, entry.path]
      : [entry.path];
    for (const p of pathsToCheck) {
      const v = checkPathAgainstContract(repoRoot, p, contract, mode, opts);
      if (v) {
        const key = `${v.reason}:${v.path}`;
        if (!seen.has(key)) {
          seen.add(key);
          violations.push(v);
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}
