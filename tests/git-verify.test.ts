import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { initTask } from "../src/core/engine.ts";
import {
  buildReviewerDiff,
  getChangedEntries,
  isDiffEmptyIgnoreCr,
  snapshotWorkingTree,
} from "../src/core/git.ts";
import { installSharedSkills } from "../src/core/install-skills.ts";
import { readActivePointer, resolveRepoContext } from "../src/core/state.ts";
import { runVerifyCommand } from "../src/core/verify.ts";

const tempDirs: string[] = [];

function createGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-git-test-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test"], {
    cwd: dir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(dir, "keep.txt"), "hello\n");
  fs.writeFileSync(path.join(dir, "dirty-before.txt"), "initial\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("git snapshots, worktree isolation, diff caps, verify runner & skill installer", () => {
  it("captures uncommitted edits + untracked files without mutating HEAD or .git/index and isolates pre-existing dirty edits", () => {
    const dir = createGitRepo();
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();

    // Dirty edit BEFORE init — should be absorbed into base_tree and NOT leak into task diff
    fs.writeFileSync(path.join(dir, "dirty-before.txt"), "dirty-pre-task\n");
    const indexBefore = fs.readFileSync(path.join(dir, ".git", "index"));

    const ctx = resolveRepoContext(dir);
    const state = initTask(ctx, {
      task_id: "snap-test",
      mode: "final_review",
      contract: { spec_summary: "Add feature", verify_cmd: "echo ok" },
    });

    // Now make task edits: modify tracked + create untracked + add lockfile
    fs.writeFileSync(path.join(dir, "keep.txt"), "hello world\n");
    fs.writeFileSync(path.join(dir, "brand-new.ts"), "export const x = 42;\n");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");

    const r1Tree = snapshotWorkingTree(ctx, "snap-test", "r1");
    const changed = getChangedEntries(dir, state.git.base_tree, r1Tree);
    const paths = changed.map((c) => c.path).sort();

    assert.deepEqual(paths, ["brand-new.ts", "keep.txt", "pnpm-lock.yaml"]);
    assert.ok(!paths.includes("dirty-before.txt"));

    // HEAD and real .git/index untouched
    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    assert.equal(headAfter, headBefore);
    assert.equal(
      Buffer.compare(fs.readFileSync(path.join(dir, ".git", "index")), indexBefore),
      0,
    );

    // Lockfile excluded from inline diff but listed in excludedFiles
    const bundle = buildReviewerDiff(dir, state.git.base_tree, r1Tree);
    assert.equal(bundle.empty, false);
    assert.deepEqual(bundle.excludedFiles, ["pnpm-lock.yaml"]);
    assert.match(bundle.diff, /brand-new\.ts/);
    assert.doesNotMatch(bundle.diff, /lockfileVersion/);

    // CRLF-only change ignored by isDiffEmptyIgnoreCr
    fs.writeFileSync(path.join(dir, "keep.txt"), "hello world\r\n");
    const crlfTree = snapshotWorkingTree(ctx, "snap-test");
    assert.equal(isDiffEmptyIgnoreCr(dir, r1Tree, crlfTree), true);
  });

  it("isolates <git-dir>/agent-gate/ state across linked git worktrees", () => {
    const mainDir = createGitRepo();
    const wtDir = path.join(os.tmpdir(), `rg-wt-${Date.now()}`);
    tempDirs.push(wtDir);
    execFileSync("git", ["worktree", "add", "-b", "wt-branch", wtDir], {
      cwd: mainDir,
      stdio: "ignore",
    });

    const mainCtx = resolveRepoContext(mainDir);
    const wtCtx = resolveRepoContext(wtDir);
    assert.notEqual(mainCtx.gateDir, wtCtx.gateDir);

    initTask(mainCtx, {
      task_id: "main-task",
      mode: "final_review",
      contract: { spec_summary: "Main", verify_cmd: "echo ok" },
    });
    initTask(wtCtx, {
      task_id: "wt-task",
      mode: "advisor_impl",
      contract: { spec_summary: "Worktree", verify_cmd: "echo ok" },
    });

    assert.equal(readActivePointer(mainCtx)?.task_id, "main-task");
    assert.equal(readActivePointer(wtCtx)?.task_id, "wt-task");

    // Clean up worktree cleanly before tempDir removal
    execFileSync("git", ["worktree", "remove", "--force", wtDir], {
      cwd: mainDir,
      stdio: "ignore",
    });
  });

  it("injects CI=1 and terminates hung verify_cmd process tree on timeout", async () => {
    const dir = createGitRepo();
    const ciCmd =
      process.platform === "win32"
        ? "Write-Output $env:CI"
        : 'printf "%s" "$CI"';
    const ciRes = await runVerifyCommand(dir, ciCmd, { timeoutMs: 10_000 });
    assert.equal(ciRes.ok, true);
    assert.equal(ciRes.stdout.trim(), "1");

    const hangCmd =
      process.platform === "win32"
        ? "Start-Sleep -Seconds 30"
        : "sleep 30";
    const start = Date.now();
    const hangRes = await runVerifyCommand(dir, hangCmd, { timeoutMs: 600 });
    const elapsed = Date.now() - start;
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.timedOut, true);
    assert.ok(elapsed < 8000, `Expected quick timeout kill, took ${elapsed}ms`);
  });

  it("installs shared skills into ~/.agents/skills and links Claude & Pi via unprivileged NTFS junction / POSIX symlink", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "rg-home-"));
    tempDirs.push(fakeHome);

    const res = installSharedSkills({ homeDir: fakeHome, force: true });
    assert.deepEqual(res.installedSkills.sort(), [
      "final-strong-review",
      "review-gate-metrics",
      "strong-plan-weak-impl",
    ]);
    assert.equal(res.links.length, 6);

    for (const link of res.links) {
      const skillFile = path.join(link.linkPath, "SKILL.md");
      assert.equal(fs.existsSync(skillFile), true);
      const text = fs.readFileSync(skillFile, "utf8");
      assert.match(text, /^---\r?\nname:/);
    }
  });
});
