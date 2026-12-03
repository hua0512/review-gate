import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { initTask } from "../src/core/engine.ts";
import type { TaskContract } from "../src/core/schema.ts";
import {
  checkChangedEntriesAgainstContract,
  checkPathAgainstContract,
  normalizeRepoRelativePath,
} from "../src/core/scope.ts";
import { resolveRepoContext } from "../src/core/state.ts";

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-scope-test-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scope guard: path normalization, NTFS nocase, traversal, renames, manifests", () => {
  const baseContract: TaskContract = {
    spec_summary: "Update src module",
    non_goals: [],
    allowed_files: ["src/**"],
    protected_tests: ["tests/**"],
    verify_cmd: "npm test",
  };

  it("handles Windows backslashes and non-existent nested files via nearest existing ancestor realpath", () => {
    const root = createTempWorkspace();
    const rel = normalizeRepoRelativePath(root, "src\\nested\\new-file.ts");
    assert.equal(rel, "src/nested/new-file.ts");

    const ok = checkPathAgainstContract(
      root,
      "src\\nested\\new-file.ts",
      baseContract,
      "advisor_impl",
      { nocase: true },
    );
    assert.equal(ok, null);
  });

  it("blocks case-variant protected tests on NTFS/case-insensitive filesystems", () => {
    const root = createTempWorkspace();
    const v = checkPathAgainstContract(
      root,
      "Tests/foo.test.ts",
      baseContract,
      "advisor_impl",
      { nocase: true },
    );
    assert.ok(v);
    assert.equal(v.reason, "protected_test");
  });

  it("rejects path traversal escaping repo root and direct .git modifications", () => {
    const root = createTempWorkspace();
    const escape = checkPathAgainstContract(
      root,
      "../outside.ts",
      baseContract,
      "advisor_impl",
    );
    assert.ok(escape);
    assert.equal(escape.reason, "outside_repo");

    const gitMod = checkPathAgainstContract(
      root,
      ".git/agent-gate/active.json",
      baseContract,
      "advisor_impl",
    );
    assert.ok(gitMod);
    assert.equal(gitMod.reason, "outside_allowed_files");
  });

  it("enforces implicit build/test manifest protection even under catch-all ** unless explicitly opted in", () => {
    const root = createTempWorkspace();
    const catchAllContract: TaskContract = {
      ...baseContract,
      allowed_files: ["**"],
    };

    for (const manifest of [
      "package.json",
      "tsconfig.json",
      "vitest.config.ts",
      "Cargo.toml",
      ".github/workflows/ci.yml",
    ]) {
      const v = checkPathAgainstContract(
        root,
        manifest,
        catchAllContract,
        "advisor_impl",
        { nocase: true },
      );
      assert.ok(v, `expected ${manifest} to be blocked`);
      assert.equal(v.reason, "protected_manifest");
    }

    const optInContract: TaskContract = {
      ...baseContract,
      allowed_files: ["src/**", "package.json"],
    };
    const allowed = checkPathAgainstContract(
      root,
      "package.json",
      optInContract,
      "advisor_impl",
      { nocase: true },
    );
    assert.equal(allowed, null);
  });

  it("checks both oldPath and newPath on renamed entries", () => {
    const root = createTempWorkspace();
    const res = checkChangedEntriesAgainstContract(
      root,
      [{ status: "R100", oldPath: "tests/app.test.ts", path: "src/moved.ts" }],
      baseContract,
      "advisor_impl",
      { nocase: true },
    );
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 1);
    assert.equal(res.violations[0]!.reason, "protected_test");
    assert.equal(res.violations[0]!.path, "tests/app.test.ts");
  });

  it("supports Claude Code (exit 2 + stderr) and Codex (JSON decision=block) PreToolUse hook CLI adapter", () => {
    const repo = createTempWorkspace();
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], {
      cwd: repo,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "T"], {
      cwd: repo,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repo, "src", "ok.ts"), "export const x = 1;\n");
    fs.writeFileSync(
      path.join(repo, "tests", "a.test.ts"),
      "export const t = 1;\n",
    );
    execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: repo,
      stdio: "ignore",
    });

    const ctx = resolveRepoContext(repo);
    initTask(ctx, {
      task_id: "hook-test",
      mode: "advisor_impl",
      contract: baseContract,
    });

    const cliPath = path.resolve("src", "cli.ts");

    // Claude Code: allowed file -> exit 0
    const claudeOk = spawnSync(
      process.execPath,
      [cliPath, "hook-pre-tool-use", "--client", "claude"],
      {
        input: JSON.stringify({
          cwd: repo,
          tool_name: "Edit",
          tool_input: { file_path: "src/ok.ts" },
        }),
        encoding: "utf8",
      },
    );
    assert.equal(claudeOk.status, 0);

    // Claude Code: protected test -> exit 2 + stderr reason
    const claudeBlocked = spawnSync(
      process.execPath,
      [cliPath, "hook-pre-tool-use", "--client", "claude"],
      {
        input: JSON.stringify({
          cwd: repo,
          tool_name: "Edit",
          tool_input: { file_path: "tests/a.test.ts" },
        }),
        encoding: "utf8",
      },
    );
    assert.equal(claudeBlocked.status, 2);
    assert.match(claudeBlocked.stderr, /protected_tests/);

    // Codex CLI: protected test -> exit 0 + stdout JSON { decision: "block" }
    const codexBlocked = spawnSync(
      process.execPath,
      [cliPath, "hook-pre-tool-use", "--client", "codex"],
      {
        input: JSON.stringify({
          cwd: repo,
          tool_name: "Edit",
          tool_input: { file_path: "tests/a.test.ts" },
        }),
        encoding: "utf8",
      },
    );
    assert.equal(codexBlocked.status, 0);
    const parsed = JSON.parse(codexBlocked.stdout) as {
      decision: string;
      reason: string;
    };
    assert.equal(parsed.decision, "block");
    assert.match(parsed.reason, /protected_tests/);
  });
});
