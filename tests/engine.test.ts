import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { BackendExecutor } from "../src/core/backends.ts";
import {
  amendTask,
  approveTask,
  askAdvisor,
  checkScopeForFile,
  closeTask,
  computeBlockerFingerprint,
  initTask,
  prepareReview,
  recordReview,
  reviewDiff,
  takeoverTask,
  verifyTask,
  getMetrics,
} from "../src/core/engine.ts";
import {
  GateError,
  readActivePointer,
  readTaskState,
  resolveRepoContext,
  writeTaskState,
} from "../src/core/state.ts";
import type { VerifyResult } from "../src/core/verify.ts";

const tempDirs: string[] = [];

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-engine-test-"));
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
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 1;\n");
  fs.writeFileSync(
    path.join(dir, "tests", "app.test.ts"),
    "export const t = 1;\n",
  );
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

const okVerify = async (): Promise<VerifyResult> => ({
  ok: true,
  exitCode: 0,
  timedOut: false,
  stdout: "ok",
  stderr: "",
  durationMs: 10,
});

const failVerify = (stderr: string) => async (): Promise<VerifyResult> => ({
  ok: false,
  exitCode: 1,
  timedOut: false,
  stdout: "",
  stderr,
  durationMs: 10,
});

afterEach(() => {
  delete process.env.REVIEW_GATE_CHILD;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Mode 2: final_review state machine", () => {
  it("approves on Round 1 when 0 P0s and verdict=approve, preserving P1s", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);
    initTask(ctx, {
      task_id: "m2-approve-r1",
      mode: "final_review",
      contract: { spec_summary: "Update v to 2", verify_cmd: "echo ok" },
      runner: { backend: "codex" },
    });

    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\n");

    const mockBackend: BackendExecutor = {
      async runStructured() {
        return {
          verdict: "approve",
          p0_blockers: [],
          p1_suggestions: ["Consider renaming v to version"],
          resolved_ids: [],
          regression_ids: [],
        };
      },
    };

    const res = await reviewDiff(ctx, undefined, {
      backend: mockBackend,
      verifyRunner: okVerify,
    });
    assert.equal(res.ok, true);
    assert.equal(res.code, "APPROVED");
    assert.equal(res.state.status, "approved");
    assert.equal(res.state.mode2.review_round, 1);
    assert.deepEqual(res.state.mode2.last_p1_suggestions, [
      "Consider renaming v to version",
    ]);
  });

  it("rejects Round 1 revise with 0 P0s as BACKEND_ERROR without burning round", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);
    initTask(ctx, {
      task_id: "m2-malformed-r1",
      mode: "final_review",
      contract: { spec_summary: "Update v", verify_cmd: "echo ok" },
      runner: { backend: "claude" },
    });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\n");

    let calls = 0;
    const mockBackend: BackendExecutor = {
      async runStructured() {
        calls++;
        return {
          verdict: "revise",
          p0_blockers: [],
          p1_suggestions: [],
          resolved_ids: [],
          regression_ids: [],
        };
      },
    };

    const res = await reviewDiff(ctx, undefined, {
      backend: mockBackend,
      verifyRunner: okVerify,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "BACKEND_ERROR");
    assert.equal(calls, 2); // initial + 1 retry
    assert.equal(res.state.mode2.review_round, 0);
    assert.equal(res.state.mode2.pending_review, null);
  });

  it("rejects R2 empty diff and CRLF-only diff without burning Round 2, then routes single-P0 unresolved (1 <= 1) to takeover_required (NOT rollback_escalate) and hard-rejects Round 3", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);
    initTask(ctx, {
      task_id: "m2-single-p0",
      mode: "final_review",
      contract: {
        spec_summary: "Must handle edge case",
        non_goals: ["Do not touch tests"],
        verify_cmd: "echo ok",
      },
      runner: { backend: "gate_only" },
    });

    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\n");

    const prep1 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    assert.equal(prep1.ok, true);
    assert.equal(prep1.round, 1);

    const rec1 = recordReview(ctx, {
      round: 1,
      tree_sha: prep1.tree_sha!,
      nonce: prep1.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B1",
            category: "bug",
            location: "src/app.ts:1",
            issue: "Missing edge guard",
            fix_hint: "Add guard",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });
    assert.equal(rec1.code, "REVISE_P0_ONLY");
    assert.equal(rec1.state.mode2.review_round, 1);

    // Unchanged tree -> NO_CHANGES_SINCE_R1 (round not consumed)
    const emptyPrep = await prepareReview(ctx, undefined, {
      verifyRunner: okVerify,
    });
    assert.equal(emptyPrep.ok, false);
    assert.equal(emptyPrep.code, "NO_CHANGES_SINCE_R1");
    assert.equal(emptyPrep.state.mode2.review_round, 1);

    // Pure CRLF churn -> NO_CHANGES_SINCE_R1 (round not consumed)
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\r\n");
    const crlfPrep = await prepareReview(ctx, undefined, {
      verifyRunner: okVerify,
    });
    assert.equal(crlfPrep.ok, false);
    assert.equal(crlfPrep.code, "NO_CHANGES_SINCE_R1");
    assert.equal(crlfPrep.state.mode2.review_round, 1);

    // Real edit for Round 2
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 3;\n");
    const prep2 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    assert.equal(prep2.ok, true);
    assert.equal(prep2.round, 2);
    // R2 prompt MUST preserve Frozen Spec & Non-Goals!
    assert.match(prep2.prompt!, /Must handle edge case/);
    assert.match(prep2.prompt!, /Do not touch tests/);

    // Partition completeness violation (B1 omitted from both resolved_ids and p0_blockers)
    assert.throws(
      () =>
        recordReview(ctx, {
          round: 2,
          tree_sha: prep2.tree_sha!,
          nonce: prep2.nonce!,
          review: {
            verdict: "approve",
            p0_blockers: [],
            p1_suggestions: [],
            resolved_ids: [],
            regression_ids: [],
          },
        }),
      (err: unknown) =>
        err instanceof GateError && err.code === "PARTITION_INCOMPLETE",
    );

    // Valid R2 with 1 remaining P0 and 0 regressions -> takeover_required (NOT rollback_escalate!)
    const rec2 = recordReview(ctx, {
      round: 2,
      tree_sha: prep2.tree_sha!,
      nonce: prep2.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B1",
            category: "bug",
            location: "src/app.ts:1",
            issue: "Still missing guard",
            fix_hint: "Check null",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });
    assert.equal(rec2.code, "TAKEOVER_REQUIRED");
    assert.equal(rec2.state.status, "takeover_required");
    assert.equal(rec2.state.mode2.review_round, 2);

    // Round 3 is hard-rejected!
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 4;\n");
    const prep3 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    assert.equal(prep3.ok, false);
    assert.equal(prep3.code, "MAX_ROUNDS_REACHED");
  });

  it("triggers non-destructive rollback_escalate on Round 2 regression and detects tree tamper after prepare_review", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);
    initTask(ctx, {
      task_id: "m2-rollback",
      mode: "final_review",
      contract: { spec_summary: "Fix bug", verify_cmd: "echo ok" },
      runner: { backend: "gate_only" },
    });

    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\n");
    const prep1 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    recordReview(ctx, {
      round: 1,
      tree_sha: prep1.tree_sha!,
      nonce: prep1.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B1",
            category: "bug",
            location: "src/app.ts:1",
            issue: "Bug 1",
            fix_hint: "Fix 1",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });

    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 3;\n");
    const prep2 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });

    // Tamper tree after prepare_review -> rejected!
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 999;\n");
    assert.throws(
      () =>
        recordReview(ctx, {
          round: 2,
          tree_sha: prep2.tree_sha!,
          nonce: prep2.nonce!,
          review: {
            verdict: "approve",
            p0_blockers: [],
            p1_suggestions: [],
            resolved_ids: ["B1"],
            regression_ids: [],
          },
        }),
      (err: unknown) =>
        err instanceof GateError && err.code === "TREE_CHANGED_SINCE_PREPARE",
    );

    // Restore exact prepared content and submit regression verdict
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 3;\n");
    const rec2 = recordReview(ctx, {
      round: 2,
      tree_sha: prep2.tree_sha!,
      nonce: prep2.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "R1",
            category: "bug",
            location: "src/app.ts:1",
            issue: "Broke export",
            fix_hint: "Restore export",
          },
        ],
        p1_suggestions: [],
        resolved_ids: ["B1"],
        regression_ids: ["R1"],
      },
    });

    assert.equal(rec2.code, "ROLLBACK_ESCALATE");
    assert.equal(rec2.state.status, "rollback_escalate");
    assert.ok(rec2.restore_cmd?.includes(rec2.state.git.r1_tree!));
    // Non-destructive: working tree still has v = 3
    assert.equal(
      fs.readFileSync(path.join(dir, "src", "app.ts"), "utf8"),
      "export const v = 3;\n",
    );
  });

  it("routes Round 2 ambiguity to escalate_human and R2 full resolution to approved", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);

    // Case A: R2 ambiguity -> escalate_human
    initTask(ctx, {
      task_id: "m2-ambiguity",
      mode: "final_review",
      contract: { spec_summary: "Spec", verify_cmd: "echo ok" },
      runner: { backend: "gate_only" },
    });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\n");
    const p1 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    recordReview(ctx, {
      round: 1,
      tree_sha: p1.tree_sha!,
      nonce: p1.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B1",
            category: "bug",
            location: "src/app.ts",
            issue: "Needs fix",
            fix_hint: "Fix it",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 3;\n");
    const p2 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    const r2 = recordReview(ctx, {
      round: 2,
      tree_sha: p2.tree_sha!,
      nonce: p2.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B1",
            category: "ambiguity",
            location: "src/app.ts",
            issue: "Unclear product rule",
            fix_hint: "Ask user",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });
    assert.equal(r2.code, "ESCALATE_HUMAN");
    assert.equal(r2.state.status, "escalate_human");

    // Case B: R2 all resolved -> approved
    initTask(ctx, {
      task_id: "m2-r2-pass",
      mode: "final_review",
      contract: { spec_summary: "Spec", verify_cmd: "echo ok" },
      runner: { backend: "gate_only" },
    });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 4;\n");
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
            location: "src/app.ts",
            issue: "Off by one",
            fix_hint: "Use 5",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 5;\n");
    const q2 = await prepareReview(ctx, undefined, { verifyRunner: okVerify });
    const s2 = recordReview(ctx, {
      round: 2,
      tree_sha: q2.tree_sha!,
      nonce: q2.nonce!,
      review: {
        verdict: "approve",
        p0_blockers: [],
        p1_suggestions: [],
        resolved_ids: ["B1"],
        regression_ids: [],
      },
    });
    assert.equal(s2.code, "APPROVED");
    assert.equal(s2.state.status, "approved");
  });
});

describe("Mode 1: advisor_impl state machine, fingerprinting & lifecycle", () => {
  it("normalizes blocker_fingerprint across changing paths, line numbers, and timestamps", () => {
    const fp1 = computeBlockerFingerprint(
      "repeated_verify_failure",
      1,
      "2026-12-03T10:00:01Z C:\\repo\\src\\app.ts:12:4 - error TS2345: Argument of type 'string' at 0x7ff1a2 in 120ms",
    );
    const fp2 = computeBlockerFingerprint(
      "repeated_verify_failure",
      1,
      "2026-12-03T10:05:99Z /mnt/c/repo/src/app.ts:88:19 - error TS2345: Argument of type 'string' at 0x99cc00 in 450ms",
    );
    assert.equal(fp1, fp2);
  });

  it("enforces repeat-blocker takeover, takeover_now on Call 1, amend, takeover scope unlock, close cleanup, and REVIEW_GATE_CHILD guard", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);

    initTask(ctx, {
      task_id: "m1-task",
      mode: "advisor_impl",
      contract: {
        spec_summary: "Implement helper in src/",
        allowed_files: ["src/**"],
        protected_tests: ["tests/**"],
        verify_cmd: "echo ok",
      },
      runner: { backend: "codex" },
      max_advisor_calls: 2,
    });

    // While in_progress, tests/app.test.ts is blocked
    const blocked = checkScopeForFile(ctx, "tests/app.test.ts");
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.enforced, true);

    // final_spec_check rejects without burning budget if verify fails
    const preFail = await askAdvisor(
      ctx,
      { trigger_kind: "final_spec_check", question: "Ready?" },
      { verifyRunner: failVerify("FAIL tests/app.test.ts") },
    );
    assert.equal(preFail.code, "PRECHECK_FAILED");
    assert.equal(preFail.state.mode1.advisor_calls, 0);

    // Call 1 returns coach
    let backendCalls = 0;
    const coachBackend: BackendExecutor = {
      async runStructured() {
        backendCalls++;
        return {
          decision: "coach",
          guidance: "Fix TS2345 by widening union type",
          amended_allowed_files: [],
        };
      },
    };
    const c1 = await askAdvisor(
      ctx,
      { trigger_kind: "repeated_verify_failure", question: "Still failing" },
      {
        backend: coachBackend,
        verifyRunner: failVerify("C:\\work\\src\\app.ts:10:2 error TS2345"),
      },
    );
    assert.equal(c1.code, "ADVISOR_COACH");
    assert.equal(c1.state.mode1.advisor_calls, 1);

    // Same normalized error (different line/path) -> immediate TAKEOVER_REQUIRED without calling backend!
    const c2 = await askAdvisor(
      ctx,
      { trigger_kind: "repeated_verify_failure", question: "Still failing" },
      {
        backend: coachBackend,
        verifyRunner: failVerify("/mnt/c/work/src/app.ts:99:8 error TS2345"),
      },
    );
    assert.equal(c2.code, "TAKEOVER_REQUIRED");
    assert.equal(backendCalls, 1);
    assert.equal(c2.state.status, "takeover_required");

    // takeover transitions to takeover_active and unlocks checkScopeForFile
    const taken = takeoverTask(ctx);
    assert.equal(taken.status, "takeover_active");
    const unlocked = checkScopeForFile(ctx, "tests/app.test.ts");
    assert.equal(unlocked.allowed, true);
    assert.equal(unlocked.enforced, false);

    // amend updates contract cleanly
    const amended = amendTask(ctx, {
      contract: { allowed_files: ["src/**", "docs/**"] },
    });
    assert.deepEqual(amended.contract.allowed_files, ["src/**", "docs/**"]);

    // close clears active pointer and deletes pinned refs
    const closed = closeTask(ctx);
    assert.equal(closed.state.status, "closed");
    assert.ok(closed.deletedRefs.some((r) => r.endsWith("/m1-task/base")));
    assert.equal(readActivePointer(ctx)?.task_id, null);

    // Call 1 immediate takeover_now
    initTask(ctx, {
      task_id: "m1-takeover-now",
      mode: "advisor_impl",
      contract: {
        spec_summary: "Hard task",
        allowed_files: ["src/**"],
        verify_cmd: "echo ok",
      },
      runner: { backend: "claude" },
    });
    const takeoverNowRes = await askAdvisor(
      ctx,
      { trigger_kind: "repeated_verify_failure", question: "Stuck" },
      {
        backend: {
          async runStructured() {
            return {
              decision: "takeover_now",
              guidance: "Requires deep refactor; Strong model will take over.",
              amended_allowed_files: [],
            };
          },
        },
        verifyRunner: failVerify("E0382 borrow error"),
      },
    );
    assert.equal(takeoverNowRes.code, "TAKEOVER_REQUIRED");
    assert.equal(
      readTaskState(ctx, "m1-takeover-now").status,
      "takeover_required",
    );

    // REVIEW_GATE_CHILD=1 hard-rejects recursive gate invocation
    process.env.REVIEW_GATE_CHILD = "1";
    assert.throws(
      () => takeoverTask(ctx, "m1-takeover-now"),
      (err: unknown) =>
        err instanceof GateError && err.code === "RECURSION_BLOCKED",
    );
  });

  it("keeps R1 and R2 static prompt prefix byte-identical (no dynamic round/durationMs leak) and coalesces duplicate in-flight reviewDiff retries", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);

    initTask(ctx, {
      task_id: "cache-prefix-test",
      mode: "final_review",
      contract: {
        spec_summary: "Exact frozen specification text",
        non_goals: ["Never change public types"],
        verify_cmd: "pnpm test",
      },
      runner: { backend: "gate_only" },
    });

    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\n");
    const p1 = await prepareReview(ctx, undefined, {
      verifyRunner: async () => ({
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: "ok",
        stderr: "",
        durationMs: 123,
      }),
    });
    assert.equal(p1.ok, true);
    recordReview(ctx, {
      round: 1,
      tree_sha: p1.tree_sha!,
      nonce: p1.nonce!,
      review: {
        verdict: "revise",
        p0_blockers: [
          {
            id: "B1",
            category: "bug",
            location: "src/app.ts:1",
            issue: "Needs fix",
            fix_hint: "Set v=3",
          },
        ],
        p1_suggestions: [],
        resolved_ids: [],
        regression_ids: [],
      },
    });

    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 3;\n");
    const p2 = await prepareReview(ctx, undefined, {
      verifyRunner: async () => ({
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: "ok",
        stderr: "",
        durationMs: 9876,
      }),
    });
    assert.equal(p2.ok, true);

    const r1Prefix = p1.prompt!.split("## Round 1:")[0]!;
    const r2Prefix = p2.prompt!.split("## Round 2:")[0]!;
    assert.equal(r1Prefix, r2Prefix);
    assert.match(r1Prefix, /Exact frozen specification text/);
    assert.match(r1Prefix, /Never change public types/);
    assert.doesNotMatch(r1Prefix, /123ms|9876ms|Round 1|Round 2/);

    // Idempotent coalescing for concurrent reviewDiff retries
    initTask(ctx, {
      task_id: "dedup-review",
      mode: "final_review",
      contract: { spec_summary: "Dedup", verify_cmd: "echo ok" },
      runner: { backend: "codex" },
    });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 4;\n");

    let backendRuns = 0;
    const slowBackend: BackendExecutor = {
      async runStructured() {
        backendRuns++;
        await new Promise((r) => setTimeout(r, 80));
        return {
          verdict: "approve",
          p0_blockers: [],
          p1_suggestions: [],
          resolved_ids: [],
          regression_ids: [],
        };
      },
    };

    const [resA, resB] = await Promise.all([
      reviewDiff(ctx, undefined, { backend: slowBackend, verifyRunner: okVerify }),
      reviewDiff(ctx, undefined, { backend: slowBackend, verifyRunner: okVerify }),
    ]);
    assert.equal(backendRuns, 1);
    assert.equal(resA.code, "APPROVED");
    assert.equal(resB.code, "APPROVED");

    // Concurrent askAdvisor guard
    initTask(ctx, {
      task_id: "dedup-advisor",
      mode: "advisor_impl",
      contract: {
        spec_summary: "Advisor lock",
        allowed_files: ["src/**"],
        verify_cmd: "echo ok",
      },
      runner: { backend: "claude" },
    });
    const slowAdvisor: BackendExecutor = {
      async runStructured() {
        await new Promise((r) => setTimeout(r, 80));
        return {
          decision: "coach",
          guidance: "Try X",
          amended_allowed_files: [],
        };
      },
    };
    const firstAdv = askAdvisor(
      ctx,
      { trigger_kind: "repeated_verify_failure", question: "Q1" },
      { backend: slowAdvisor, verifyRunner: failVerify("TS2345") },
    );
    await assert.rejects(
      () =>
        askAdvisor(
          ctx,
          { trigger_kind: "repeated_verify_failure", question: "Q2" },
          { backend: slowAdvisor, verifyRunner: failVerify("TS2345") },
        ),
      (err: unknown) =>
        err instanceof GateError && err.code === "CONCURRENT_RUN_IN_PROGRESS",
    );
    const firstDone = await firstAdv;
    assert.equal(firstDone.code, "ADVISOR_COACH");
  });

  it("enforces deterministic verify_cmd + Git-tree scope checks in Mode 1 approveTask and records final_outcome=approved on close", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);

    // Rejects Mode 2 tasks (must use review_diff / record_review)
    initTask(ctx, {
      task_id: "m2-no-manual-approve",
      mode: "final_review",
      contract: { spec_summary: "M2", verify_cmd: "echo ok" },
    });
    await assert.rejects(
      () => approveTask(ctx, undefined, { verifyRunner: okVerify }),
      (err: unknown) => err instanceof GateError && err.code === "INVALID_MODE",
    );
    closeTask(ctx);

    // Mode 1 task
    initTask(ctx, {
      task_id: "m1-approve-flow",
      mode: "advisor_impl",
      contract: {
        spec_summary: "Update src/app.ts only",
        allowed_files: ["src/**"],
        protected_tests: ["tests/**"],
        verify_cmd: "echo ok",
      },
      runner: { backend: "gate_only", model: "gemini-4-carbon" },
    });

    // Failing verify_cmd blocks approve
    const preFail = await approveTask(ctx, undefined, {
      verifyRunner: failVerify("test failed"),
    });
    assert.equal(preFail.ok, false);
    assert.equal(preFail.code, "PRECHECK_FAILED");
    assert.equal(preFail.state.status, "in_progress");

    // Unauthorized protected test edit blocks approve while in_progress
    fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "export const t = 2;\n");
    const scopeFail = await approveTask(ctx, undefined, {
      verifyRunner: okVerify,
    });
    assert.equal(scopeFail.ok, false);
    assert.equal(scopeFail.code, "SCOPE_VIOLATION");
    assert.equal(scopeFail.state.status, "in_progress");

    // Clean in-scope edit passes approve -> close records final_outcome = "approved"
    fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "export const t = 1;\n");
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;\n");
    const approved = await approveTask(ctx, undefined, {
      verifyRunner: okVerify,
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.code, "APPROVED");
    assert.equal(approved.state.status, "approved");

    const closed = closeTask(ctx);
    assert.equal(closed.metricRecorded?.final_outcome, "approved");

    // After takeover, Strong model may edit outside allowed_files and still approve once verify_cmd passes
    initTask(ctx, {
      task_id: "m1-takeover-approve",
      mode: "advisor_impl",
      contract: {
        spec_summary: "Takeover edit",
        allowed_files: ["src/**"],
        protected_tests: ["tests/**"],
        verify_cmd: "echo ok",
      },
    });
    takeoverTask(ctx);
    fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "export const t = 3;\n");
    const takeoverApproved = await approveTask(ctx, undefined, {
      verifyRunner: okVerify,
    });
    assert.equal(takeoverApproved.ok, true);
    assert.equal(takeoverApproved.state.status, "approved");
  });
});

describe("Verification evidence", () => {
  it("reuses deterministic successes, invalidates on change, and records actual runs on close", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);
    const env = process.env;
    process.env = Object.fromEntries(Object.entries(env).filter(([name]) => !name.endsWith("_URL")));
    try {
      initTask(ctx, {
        task_id: "reuse", mode: "advisor_impl",
        contract: {
          spec_summary: "Check a pure transformation", verify_cmd: "echo ok",
          verify_cache_sec: 60, verify_timeout_sec: 901, allowed_files: ["src/**"],
        },
      });
      const calls: number[] = [];
      const deps = {
        verifyRunner: async (_root: string, _cmd: string, opts?: { timeoutMs?: number }) => {
          calls.push(opts!.timeoutMs!);
          return okVerify();
        },
      };
      const first = await verifyTask(ctx, {}, deps);
      assert.equal(first.verify?.cached, false);
      const again = await verifyTask(ctx, {}, deps);
      assert.equal(again.verify?.cached, true);
      assert.equal(again.verify?.stdout, "");
      assert.deepEqual(calls, [901000]);
      writeTaskState(ctx, {
        ...again.state,
        verification: {
          ...again.state.verification,
          receipt: { ...again.state.verification.receipt!, finished_ms: Date.now() - 61000 },
        },
      });
      assert.equal((await verifyTask(ctx, {}, deps)).verify?.cached, false);
      process.env.TEST_BUILD_FEATURE = "new";
      assert.equal((await verifyTask(ctx, {}, deps)).verify?.cached, false);
      fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 2;");
      assert.equal((await verifyTask(ctx, {}, deps)).verify?.cached, false);
      amendTask(ctx, { contract: { verify_cmd: "echo changed" } });
      assert.equal((await verifyTask(ctx, {}, deps)).verify?.cached, false);
      const failed = await verifyTask(ctx, { fresh: true }, { verifyRunner: failVerify("failed") });
      assert.equal(failed.state.verification.receipt, null);
      assert.equal((await verifyTask(ctx, {}, deps)).verify?.cached, false);
      process.env.DATABASE_URL = "external-service";
      assert.equal((await verifyTask(ctx, {}, deps)).state.verification.receipt, null);
      delete process.env.DATABASE_URL;
      await askAdvisor(ctx, { trigger_kind: "final_spec_check", question: "Ready?" }, deps);
      const approved = await approveTask(ctx, {}, deps);
      assert.equal(approved.verify?.cached, true);
      assert.equal(approved.code, "APPROVED");
      closeTask(ctx);
      const summary = getMetrics(ctx).summary.verification;
      assert.equal(summary.hits, 2);
      assert.equal(summary.runs, calls.length + 1);
      assert.equal(summary.failures, 1);
      assert.equal(summary.duration_ms, summary.runs * 10);
    } finally {
      process.env = env;
    }
  });

  it("checks scope and diff before compiling and rejects edits and competing runs during verification", async () => {
    const dir = createTempGitRepo();
    const ctx = resolveRepoContext(dir);
    initTask(ctx, {
      task_id: "race", mode: "final_review",
      contract: { spec_summary: "Only src", verify_cmd: "echo ok", allowed_files: ["src/**"] },
    });
    let calls = 0;
    const deps = { verifyRunner: async () => { calls++; return okVerify(); } };
    assert.equal((await prepareReview(ctx, {}, deps)).code, "NO_CHANGES_SINCE_BASE");
    const extra = path.join(dir, "outside.txt");
    fs.writeFileSync(extra, "out");
    assert.equal((await prepareReview(ctx, {}, deps)).code, "SCOPE_VIOLATION");
    assert.equal(calls, 0);
    fs.unlinkSync(extra);
    const src = path.join(dir, "src", "app.ts");
    fs.writeFileSync(src, "v2");
    await assert.rejects(prepareReview(ctx, {}, { verifyRunner: async () => {
      await assert.rejects(verifyTask(ctx, {}, deps), { code: "CONCURRENT_RUN_IN_PROGRESS" });
      fs.writeFileSync(src, "v3");
      return okVerify();
    } }), { code: "TREE_CHANGED" });
    assert.equal(readTaskState(ctx, "race").mode2.pending_review, null);
    await assert.rejects(prepareReview(ctx, {}, { verifyRunner: async () => {
      amendTask(ctx, { contract: { verify_cmd: "echo updated" } });
      return okVerify();
    } }), { code: "TASK_CHANGED" });
    const pass = await prepareReview(ctx, {}, deps);
    assert.equal(pass.round, 1);
    assert.equal(pass.state.contract.verify_cmd, "echo updated");
    amendTask(ctx, { contract: { verify_timeout_sec: 900 } });
    assert.equal(readTaskState(ctx, "race").mode2.pending_review, null);
    assert.equal(calls, 1);
  });
});
