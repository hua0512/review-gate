import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  askAdvisor,
  closeTask,
  getMetrics,
  initTask,
  prepareReview,
  pruneTasks,
  recordReview,
} from "../src/core/engine.ts";
import { listTaskRefs, pinTaskRef } from "../src/core/git.ts";
import { getMetricsPath, summarizeMetrics, type TaskMetricRecord } from "../src/core/metrics.ts";
import { buildBrowserOpenCommand } from "../src/core/open-browser.ts";
import { renderMetricsHtml, renderMetricsMarkdown } from "../src/core/report-html.ts";
import {
  getTaskPath,
  listTaskIds,
  readActivePointer,
  resolveRepoContext,
} from "../src/core/state.ts";
import type { VerifyResult } from "../src/core/verify.ts";

const tempDirs: string[] = [];

function createGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-mp-test-"));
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
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

const okVerify = async (): Promise<VerifyResult> => ({
  ok: true,
  exitCode: 0,
  timedOut: false,
  stdout: "ok",
  stderr: "",
  durationMs: 12,
});

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("RCO metrics.jsonl telemetry & worktree-safe prune", () => {
  it("appends telemetry once on closeTask, computes R1->R2 resolution rate, and aggregates by backend/model", async () => {
    const dir = createGitRepo();
    const ctx = resolveRepoContext(dir);

    // Task 1: Mode 2 R1 first-pass approved (codex:gpt-5.4)
    initTask(ctx, {
      task_id: "t1-r1-pass",
      mode: "final_review",
      contract: { spec_summary: "Change x to 2", verify_cmd: "echo ok" },
      runner: { backend: "codex", model: "gpt-5.4", effort: "high" },
    });
    fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 2;\n");
    const p1 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    recordReview(ctx, {
      round: 1,
      tree_sha: p1.tree_sha!,
      nonce: p1.nonce!,
      review: {
        verdict: "approve",
        p0_blockers: [],
        p1_suggestions: ["minor nit"],
        resolved_ids: [],
        regression_ids: [],
      },
    });
    const c1 = closeTask(ctx);
    assert.ok(c1.metricRecorded);
    assert.equal(c1.metricRecorded!.r1_first_pass_approved, true);
    assert.equal(c1.metricRecorded!.final_outcome, "approved");

    // Re-closing already-closed task MUST NOT append duplicate telemetry
    const c1Dup = closeTask(ctx, "t1-r1-pass");
    assert.equal(c1Dup.metricRecorded, null);

    // Task 2: Mode 2 with 2 R1 P0s -> 1 resolved in R2 (resolution_rate = 0.5, takeover_required)
    initTask(ctx, {
      task_id: "t2-half-resolved",
      mode: "final_review",
      contract: { spec_summary: "Change x to 4", verify_cmd: "echo ok" },
      runner: { backend: "claude", model: "claude-opus-4-6" },
    });
    fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 3;\n");
    const q1 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    recordReview(ctx, {
      round: 1,
      tree_sha: q1.tree_sha!,
      nonce: q1.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B1",
            category: "bug",
            location: "app.ts:1",
            issue: "Bug 1",
            fix_hint: "Fix 1",
          },
          {
            id: "B2",
            category: "security",
            location: "app.ts:1",
            issue: "Bug 2",
            fix_hint: "Fix 2",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });
    fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 4;\n");
    const q2 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    recordReview(ctx, {
      round: 2,
      tree_sha: q2.tree_sha!,
      nonce: q2.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B2",
            category: "security",
            location: "app.ts:1",
            issue: "Bug 2 still present",
            fix_hint: "Sanitize",
          },
        ],
        p1_suggestions: [],
        resolved_ids: ["B1"],
        regression_ids: [],
      },
    });
    const c2 = closeTask(ctx);
    assert.equal(c2.metricRecorded!.r1_p0_count, 2);
    assert.equal(c2.metricRecorded!.r2_p0_count, 1);
    assert.equal(c2.metricRecorded!.r1_to_r2_resolution_rate, 0.5);
    assert.equal(c2.metricRecorded!.final_outcome, "takeover_required");

    // Task 3: Mode 1 immediate takeover_now
    initTask(ctx, {
      task_id: "t3-m1-takeover",
      mode: "advisor_impl",
      contract: {
        spec_summary: "Hard change",
        allowed_files: ["app.ts"],
        verify_cmd: "echo ok",
      },
      runner: { backend: "codex", model: "gpt-5.4" },
    });
    await askAdvisor(
      ctx,
      { trigger_kind: "repeated_verify_failure", question: "Cannot fix" },
      {
        verifyRunner: async () => ({
          ok: false,
          exitCode: 1,
          timedOut: false,
          stdout: "",
          stderr: "TS2345",
          durationMs: 5,
        }),
        backend: {
          async runStructured() {
            return {
              decision: "takeover_now",
              guidance: "Strong model takes over.",
              amended_allowed_files: [],
            };
          },
        },
      },
    );
    closeTask(ctx);

    const metrics = getMetrics(ctx);
    assert.equal(metrics.summary.total_tasks, 3);
    assert.equal(metrics.summary.mode1.tasks, 1);
    assert.equal(metrics.summary.mode1.immediate_takeover_now, 1);
    assert.equal(metrics.summary.mode2.tasks, 2);
    assert.equal(metrics.summary.mode2.r1_first_pass_rate, 0.5);
    assert.equal(metrics.summary.mode2.avg_r1_to_r2_resolution_rate, 0.5);
    assert.equal(metrics.summary.by_backend_model.length, 2);
    assert.equal(fs.existsSync(getMetricsPath(ctx)), true);
  });

  it("prunes stale tasks & true orphan refs safely while protecting active tasks, sibling worktree refs, and metrics.jsonl", () => {
    const mainDir = createGitRepo();
    const wtDir = path.join(os.tmpdir(), `rg-prune-wt-${Date.now()}`);
    tempDirs.push(wtDir);
    execFileSync("git", ["worktree", "add", "-b", "wt-live", wtDir], {
      cwd: mainDir,
      stdio: "ignore",
    });

    const mainCtx = resolveRepoContext(mainDir);
    const wtCtx = resolveRepoContext(wtDir);

    // Sibling worktree has a live task whose git refs MUST NOT be pruned from mainDir!
    initTask(wtCtx, {
      task_id: "sibling-live",
      mode: "final_review",
      contract: { spec_summary: "Sibling", verify_cmd: "echo ok" },
    });

    // Old forgotten task in mainDir (backdated 10 days)
    const oldState = initTask(mainCtx, {
      task_id: "old-stale",
      mode: "final_review",
      contract: { spec_summary: "Old", verify_cmd: "echo ok" },
    });
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const oldPath = getTaskPath(mainCtx, "old-stale");
    fs.writeFileSync(
      oldPath,
      JSON.stringify({ ...oldState, updated_at: tenDaysAgo }, null, 2),
      "utf8",
    );

    // Closed old task (backdated 10 days) to verify metrics.jsonl survives prune
    const closedOld = initTask(mainCtx, {
      task_id: "old-closed",
      mode: "final_review",
      contract: { spec_summary: "Old closed", verify_cmd: "echo ok" },
    });
    closeTask(mainCtx, "old-closed");
    const closedOldPath = getTaskPath(mainCtx, "old-closed");
    fs.writeFileSync(
      closedOldPath,
      JSON.stringify(
        { ...closedOld, status: "closed", updated_at: tenDaysAgo },
        null,
        2,
      ),
      "utf8",
    );

    // Current active task (also backdated 10 days to prove active protection works!)
    const activeState = initTask(mainCtx, {
      task_id: "active-protected",
      mode: "advisor_impl",
      contract: { spec_summary: "Active", verify_cmd: "echo ok" },
    });
    const activePath = getTaskPath(mainCtx, "active-protected");
    fs.writeFileSync(
      activePath,
      JSON.stringify({ ...activeState, updated_at: tenDaysAgo }, null, 2),
      "utf8",
    );

    // True orphan ref (no task JSON in any worktree)
    pinTaskRef(mainCtx, "orphan-ghost", "base", activeState.git.base_tree);

    // 1. Dry-run previews without deleting
    const dry = pruneTasks(mainCtx, { older_than_days: 7, dry_run: true });
    assert.deepEqual(
      dry.pruned_tasks.map((t) => t.task_id).sort(),
      ["old-closed", "old-stale"],
    );
    assert.deepEqual(
      dry.pruned_orphan_refs.map((r) => r.task_id),
      ["orphan-ghost"],
    );
    assert.equal(dry.skipped_active_task_id, "active-protected");
    assert.equal(fs.existsSync(oldPath), true);

    // 2. Real prune executes cleanly
    const real = pruneTasks(mainCtx, { older_than_days: 7, dry_run: false });
    assert.deepEqual(
      real.pruned_tasks.map((t) => t.task_id).sort(),
      ["old-closed", "old-stale"],
    );
    assert.deepEqual(
      real.pruned_orphan_refs.map((r) => r.task_id),
      ["orphan-ghost"],
    );
    assert.equal(real.preserved_metrics, true);

    // Old task files & orphan refs deleted
    assert.deepEqual(listTaskIds(mainCtx), ["active-protected"]);
    assert.deepEqual(listTaskRefs(mainCtx, "old-stale"), []);
    assert.deepEqual(listTaskRefs(mainCtx, "orphan-ghost"), []);

    // Active task, sibling worktree refs, and metrics.jsonl ALL preserved!
    assert.equal(readActivePointer(mainCtx)?.task_id, "active-protected");
    assert.ok(listTaskRefs(wtCtx, "sibling-live").length > 0);
    assert.equal(getMetrics(mainCtx).summary.total_tasks, 1);

    execFileSync("git", ["worktree", "remove", "--force", wtDir], {
      cwd: mainDir,
      stdio: "ignore",
    });
  });

  it("renders XSS-safe T3-native HTML and Markdown reports (including empty state)", () => {
    const emptySummary = summarizeMetrics([]);
    const emptyHtml = renderMetricsHtml(emptySummary, []);
    assert.match(emptyHtml, /No closed review-gate tasks recorded yet/);
    const emptyMd = renderMetricsMarkdown(emptySummary, []);
    assert.match(emptyMd, /No closed tasks recorded yet/);

    const sampleRecords: TaskMetricRecord[] = [
      {
        task_id: "<script>alert(1)</script>",
        created_at: "2026-12-01T10:00:00Z",
        closed_at: "2026-12-01T10:03:00Z",
        duration_sec: 180,
        verification: { runs: 2, hits: 1, duration_ms: 4200, failures: 1, timeouts: 1 },
        mode: "final_review",
        final_outcome: "approved",
        backend: "codex",
        model: "gpt-5.4",
        effort: "high",
        advisor_calls: 0,
        last_advisor_decision: null,
        review_rounds: 2,
        r1_p0_count: 2,
        r2_p0_count: 0,
        p1_count: 1,
        r1_first_pass_approved: false,
        r1_to_r2_resolution_rate: 1,
      },
    ];
    const summary = summarizeMetrics(sampleRecords);
    const html = renderMetricsHtml(summary, sampleRecords);
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.match(html, /var\(--card/);
    assert.match(html, /Model Comparison/);
    assert.match(html, /Outcome Mix/);
    assert.match(html, /4200 ms/);
    assert.equal(summary.verification.hit_rate, 0.3333);
    assert.match(html, /P0 Convergence Trajectory/);

    const md = renderMetricsMarkdown(summary, sampleRecords);
    assert.match(md, /codex:gpt-5\.4/);
    assert.match(md, /100%/);

    // Inline (T3 Code) mode omits body background; standalone browser mode includes centered layout & dark-mode query
    assert.doesNotMatch(html, /prefers-color-scheme: dark/);
    const standaloneHtml = renderMetricsHtml(summary, sampleRecords, {
      standalone: true,
    });
    assert.match(standaloneHtml, /max-width: 820px/);
    assert.match(standaloneHtml, /prefers-color-scheme: dark/);

    // Cross-platform browser launcher command construction
    const winCmd = buildBrowserOpenCommand("C:\\tmp\\report.html", {
      platform: "win32",
    });
    assert.equal(winCmd.command, "pwsh");
    assert.ok(winCmd.args.includes("C:\\tmp\\report.html"));

    const macCmd = buildBrowserOpenCommand("/tmp/report.html", {
      platform: "darwin",
    });
    assert.equal(macCmd.command, "open");

    const wslCmd = buildBrowserOpenCommand("/tmp/report.html", {
      platform: "linux",
      isWsl: true,
      wslToWinPath: () => "\\\\wsl.localhost\\Ubuntu\\tmp\\report.html",
    });
    assert.equal(wslCmd.command, "explorer.exe");
    assert.deepEqual(wslCmd.args, ["\\\\wsl.localhost\\Ubuntu\\tmp\\report.html"]);

    const linuxCmd = buildBrowserOpenCommand("/tmp/report.html", {
      platform: "linux",
      isWsl: false,
    });
    assert.equal(linuxCmd.command, "xdg-open");
  });
});
