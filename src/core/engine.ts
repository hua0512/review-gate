import crypto from "node:crypto";
import {
  CliBackendExecutor,
  type BackendExecutor,
} from "./backends.ts";
import {
  buildReviewerDiff,
  deleteTaskRefs,
  generateNonce,
  getChangedEntries,
  isDiffEmptyIgnoreCr,
  listAllGateRefTaskIds,
  listTaskRefs,
  pinTaskRef,
  snapshotWorkingTree,
  type ReviewerDiffBundle,
} from "./git.ts";
import {
  appendTaskMetric,
  buildTaskMetricRecord,
  readTaskMetrics,
  summarizeMetrics,
  type MetricsSummary,
  type TaskMetricRecord,
} from "./metrics.ts";
import {
  ADVISOR_RESULT_JSON_SCHEMA,
  AdvisorResultSchema,
  REVIEW_VERDICT_JSON_SCHEMA,
  ReviewVerdictSchema,
  RunnerConfigSchema,
  TaskContractSchema,
  VerificationSchema,
  assertValidTaskId,
  type AdvisorResult,
  type AdvisorTriggerKind,
  type P0Blocker,
  type ReviewVerdict,
  type RunnerConfig,
  type TaskContract,
  type TaskMode,
  type TaskState,
} from "./schema.ts";
import {
  checkChangedEntriesAgainstContract,
  checkPathAgainstContract,
  type ScopeCheckResult,
} from "./scope.ts";
import {
  GateError,
  assertNotRecursiveChild,
  deleteTaskFile,
  listTaskIds,
  listTaskIdsAcrossAllWorktrees,
  readActivePointer,
  readTaskState,
  resolveTaskState,
  writeActivePointer,
  writeTaskState,
  type RepoContext,
} from "./state.ts";
import type { VerifyResult } from "./verify.ts";
import { verifyTree } from "./verification.ts";

export interface EngineDeps {
  backend?: BackendExecutor;
  verifyRunner?: (
    repoRoot: string,
    verifyCmd: string,
    opts?: { timeoutMs?: number },
  ) => Promise<VerifyResult>;
  nocase?: boolean;
}

export interface InitTaskInput {
  task_id: string;
  mode: TaskMode;
  contract: Partial<TaskContract> & {
    spec_summary: string;
    verify_cmd: string;
  };
  runner?: Partial<RunnerConfig>;
  max_advisor_calls?: number;
}

export interface AmendTaskInput {
  task_id?: string;
  contract?: Partial<TaskContract>;
  runner?: Partial<RunnerConfig>;
}

export interface AskAdvisorInput {
  task_id?: string;
  trigger_kind: AdvisorTriggerKind;
  question: string;
  conflict_targets?: string[];
}

export interface AskAdvisorOutcome {
  ok: boolean;
  code:
    | "ADVISOR_COACH"
    | "AMENDMENT_PROPOSED"
    | "TAKEOVER_REQUIRED"
    | "SCOPE_VIOLATION"
    | "PRECHECK_FAILED"
    | "GATE_ONLY_PROMPT"
    | "BACKEND_ERROR";
  state: TaskState;
  fingerprint?: string;
  advisor_result?: AdvisorResult;
  verify?: VerifyResult;
  violations?: ScopeCheckResult["violations"];
  prompt?: string;
  schema?: typeof ADVISOR_RESULT_JSON_SCHEMA;
  message: string;
}

export interface PrepareReviewOutcome {
  ok: boolean;
  code:
    | "READY_FOR_REVIEW"
    | "PRECHECK_FAILED"
    | "SCOPE_VIOLATION"
    | "NO_CHANGES_SINCE_BASE"
    | "NO_CHANGES_SINCE_R1"
    | "MAX_ROUNDS_REACHED"
    | "INVALID_STATUS";
  state: TaskState;
  round?: 1 | 2;
  tree_sha?: string;
  nonce?: string;
  prompt?: string;
  schema?: typeof REVIEW_VERDICT_JSON_SCHEMA;
  diff_meta?: Pick<ReviewerDiffBundle, "stat" | "truncated" | "excludedFiles">;
  verify?: VerifyResult;
  violations?: ScopeCheckResult["violations"];
  message: string;
}

export interface RecordReviewInput {
  task_id?: string;
  round: 1 | 2;
  tree_sha: string;
  nonce: string;
  review: unknown;
}

export interface RecordReviewOutcome {
  ok: boolean;
  code:
    | "APPROVED"
    | "REVISE_P0_ONLY"
    | "TAKEOVER_REQUIRED"
    | "ROLLBACK_ESCALATE"
    | "ESCALATE_HUMAN";
  state: TaskState;
  verdict: ReviewVerdict;
  restore_cmd?: string;
  inspect_cmd?: string;
  message: string;
}

export interface PruneTasksInput {
  older_than_days?: number;
  dry_run?: boolean;
  include_active?: boolean;
  now?: () => number;
}

export interface PruneTasksOutcome {
  ok: boolean;
  dry_run: boolean;
  older_than_days: number;
  pruned_tasks: Array<{
    task_id: string;
    status: TaskState["status"];
    updated_at: string;
    refs: string[];
  }>;
  pruned_orphan_refs: Array<{
    task_id: string;
    refs: string[];
  }>;
  skipped_active_task_id: string | null;
  preserved_metrics: boolean;
}

export interface GetMetricsOutcome {
  ok: boolean;
  summary: MetricsSummary;
  recent: TaskMetricRecord[];
}

export interface ApproveTaskOutcome {
  ok: boolean;
  code: "APPROVED" | "PRECHECK_FAILED" | "SCOPE_VIOLATION";
  state: TaskState;
  verify?: VerifyResult;
  violations?: ScopeCheckResult["violations"];
  message: string;
}

export interface ReviewDiffOutcome {
  ok: boolean;
  code:
    | PrepareReviewOutcome["code"]
    | RecordReviewOutcome["code"]
    | "BACKEND_ERROR";
  state: TaskState;
  verdict?: ReviewVerdict;
  verify?: VerifyResult;
  violations?: ScopeCheckResult["violations"];
  restore_cmd?: string;
  inspect_cmd?: string;
  message: string;
}

const defaultBackend = new CliBackendExecutor();
const inFlightReviews = new Map<string, Promise<ReviewDiffOutcome>>();
const inFlightAdvisors = new Set<string>();

/**
 * Deterministic, noise-stripped fingerprint for Mode 1 stagnation detection.
 * Never hashes raw prose; normalizes paths, line numbers, timestamps, and hex addresses.
 */
export function computeBlockerFingerprint(
  triggerKind: AdvisorTriggerKind,
  verifyExitCode: number | null,
  rawOutput: string,
  conflictTargets: readonly string[] = [],
): string {
  const cleaned = rawOutput
    // Windows drive paths
    .replace(/[A-Za-z]:\\[^\s:'")]+/g, "<PATH>")
    // POSIX absolute paths
    .replace(/(?:^|[\s('"])(\/(?:[\w.@+-]+\/)+[\w.@+-]+)/g, " <PATH>")
    // ISO timestamps
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>")
    // Line/col numbers like :42:17 or (42,17)
    .replace(/:\d+(?::\d+)?\b/g, ":<L>")
    .replace(/\(\d+,\s*\d+\)/g, "(<L>)")
    // Hex memory addresses & durations
    .replace(/\b0x[0-9a-fA-F]+\b/g, "<HEX>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, "<DUR>");

  const tokens = new Set<string>();

  // Extract compiler/runtime/test error codes
  const codeMatches = cleaned.match(
    /\b(?:TS\d{4}|E\d{4}|ERR_[A-Z0-9_]+|CS\d{4}|PY\d{4}|TypeError|SyntaxError|ReferenceError|AssertionError|RangeError|ENOENT|EINVAL|EACCES)\b/g,
  );
  if (codeMatches) {
    for (const m of codeMatches) tokens.add(m);
  }

  // Extract failed test markers
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(?:FAIL|FAILED|✖|not ok \d+|error\b)/i.test(trimmed)) {
      tokens.add(trimmed.slice(0, 140).replace(/\s+/g, " "));
    }
  }

  for (const t of conflictTargets) {
    tokens.add(`target:${t.replace(/\\/g, "/").toLowerCase()}`);
  }

  if (tokens.size === 0) {
    const fallbackLines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\s+/g, " "))
      .filter(Boolean)
      .slice(0, 3);
    for (const l of fallbackLines) {
      tokens.add(l.slice(0, 140));
    }
  }

  const payload = JSON.stringify({
    trigger_kind: triggerKind,
    verify_exit_code: verifyExitCode,
    tokens: [...tokens].sort(),
  });

  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function initTask(ctx: RepoContext, input: InitTaskInput): TaskState {
  assertNotRecursiveChild();
  const taskId = assertValidTaskId(input.task_id);
  const contract = TaskContractSchema.parse({
    spec_summary: input.contract.spec_summary,
    non_goals: input.contract.non_goals ?? [],
    allowed_files: input.contract.allowed_files ?? [],
    protected_tests: input.contract.protected_tests ?? [],
    verify_cmd: input.contract.verify_cmd,
    verify_timeout_sec: input.contract.verify_timeout_sec,
    verify_cache_sec: input.contract.verify_cache_sec,
  });

  const runner = RunnerConfigSchema.parse({
    backend: input.runner?.backend ?? "gate_only",
    model: input.runner?.model ?? null,
    effort: input.runner?.effort ?? null,
    timeout_sec: input.runner?.timeout_sec ?? 300,
  });

  const maxAdvisorCalls = input.max_advisor_calls ?? 2;
  if (maxAdvisorCalls < 1 || maxAdvisorCalls > 3) {
    throw new GateError(
      "INVALID_CONFIG",
      "max_advisor_calls must be between 1 and 3.",
    );
  }

  const baseTree = snapshotWorkingTree(ctx, taskId, "base");
  const now = new Date().toISOString();

  const state: TaskState = {
    task_id: taskId,
    mode: input.mode,
    status: "in_progress",
    created_at: now,
    updated_at: now,
    runner,
    contract,
    verification: VerificationSchema.parse({}),
    git: {
      base_tree: baseTree,
      r1_tree: null,
      r2_tree: null,
    },
    mode1: {
      advisor_calls: 0,
      max_advisor_calls: maxAdvisorCalls,
      blocker_fingerprints: [],
      last_advisor_result: null,
    },
    mode2: {
      review_round: 0,
      max_review_rounds: 2,
      pending_review: null,
      p0_history: [],
      last_p1_suggestions: [],
    },
  };

  const saved = writeTaskState(ctx, state);
  writeActivePointer(ctx, taskId);
  return saved;
}

export function amendTask(ctx: RepoContext, input: AmendTaskInput): TaskState {
  assertNotRecursiveChild();
  const state = resolveTaskState(ctx, input.task_id);
  if (state.status === "closed") {
    throw new GateError(
      "TASK_CLOSED",
      `Task "${state.task_id}" is closed and cannot be amended.`,
    );
  }

  const nextContract = input.contract
    ? TaskContractSchema.parse({ ...state.contract, ...input.contract })
    : state.contract;
  const nextRunner = input.runner
    ? RunnerConfigSchema.parse({ ...state.runner, ...input.runner })
    : state.runner;

  return writeTaskState(ctx, {
    ...state,
    contract: nextContract,
    verification: { ...state.verification, receipt: null },
    mode2: { ...state.mode2, pending_review: null },
    runner: nextRunner,
  });
}

export function takeoverTask(
  ctx: RepoContext,
  taskId?: string,
): TaskState {
  assertNotRecursiveChild();
  const state = resolveTaskState(ctx, taskId);
  if (state.status === "closed" || state.status === "approved") {
    throw new GateError(
      "INVALID_STATUS",
      `Cannot takeover task "${state.task_id}" in status "${state.status}".`,
    );
  }
  return writeTaskState(ctx, {
    ...state,
    status: "takeover_active",
    verification: { ...state.verification, receipt: null },
    mode2: {
      ...state.mode2,
      pending_review: null,
    },
  });
}

type VerificationOutcome =
  | { ok: true; code: "VERIFIED"; state: TaskState; verify: VerifyResult; message: string }
  | (ApproveTaskOutcome & { ok: false; code: "PRECHECK_FAILED" | "SCOPE_VIOLATION" });

async function verifyScopedTask(
  ctx: RepoContext, state: TaskState, deps?: EngineDeps, force = false,
): Promise<VerificationOutcome> {
  const tree = snapshotWorkingTree(ctx, state.task_id);
  if (state.status !== "takeover_active") {
    const { scope } = checkAuthoritativeGitScope(ctx, state, { currentTree: tree, nocase: deps?.nocase });
    if (!scope.ok) return {
      ok: false, code: "SCOPE_VIOLATION", state, violations: scope.violations,
      message: "Resolve scope violations before verification.",
    };
  }
  const checked = await verifyTree(ctx, state, tree, deps?.verifyRunner, force);
  if (!checked.verify.ok) return {
    ...checked, ok: false, code: "PRECHECK_FAILED",
    message: `Verification failed (exit=${checked.verify.exitCode}, timedOut=${checked.verify.timedOut}).`,
  };
  return { ...checked, ok: true, code: "VERIFIED", message: "Verification passed." };
}

export async function verifyTask(
  ctx: RepoContext, opts?: { task_id?: string; fresh?: boolean }, deps?: EngineDeps,
): Promise<VerificationOutcome> {
  assertNotRecursiveChild();
  const state = resolveTaskState(ctx, opts?.task_id);
  if (state.status !== "in_progress" && state.status !== "takeover_active") {
    throw new GateError("INVALID_STATUS", "Only active tasks can be verified.");
  }
  return verifyScopedTask(ctx, state, deps, opts?.fresh);
}

export async function approveTask(
  ctx: RepoContext,
  opts?: { task_id?: string },
  deps?: EngineDeps,
): Promise<ApproveTaskOutcome> {
  assertNotRecursiveChild();
  let state = resolveTaskState(ctx, opts?.task_id);

  if (state.mode !== "advisor_impl") {
    throw new GateError(
      "INVALID_MODE",
      `approve is only valid for mode="advisor_impl"; Mode 2 tasks must be approved via review_diff / record_review.`,
    );
  }

  if (state.status !== "in_progress" && state.status !== "takeover_active") {
    throw new GateError(
      "INVALID_STATUS",
      `Cannot approve task "${state.task_id}" in status "${state.status}" (expected "in_progress" or "takeover_active").`,
    );
  }

  const checked = await verifyScopedTask(ctx, state, deps);
  if (!checked.ok) return checked;
  const { verify } = checked;
  state = checked.state;

  const saved = writeTaskState(ctx, {
    ...state,
    status: "approved",
  });

  return {
    ok: true,
    code: "APPROVED",
    state: saved,
    verify,
    message: `Mode 1 task "${saved.task_id}" verified and approved. Run close to record telemetry and clean up refs.`,
  };
}

export function closeTask(
  ctx: RepoContext,
  taskId?: string,
): {
  state: TaskState;
  deletedRefs: string[];
  metricRecorded: TaskMetricRecord | null;
} {
  assertNotRecursiveChild();
  const state = resolveTaskState(ctx, taskId);
  const deletedRefs = deleteTaskRefs(ctx, state.task_id);

  // Record RCO telemetry once per task (guarded against repeated close calls).
  let metricRecorded: TaskMetricRecord | null = null;
  if (state.status !== "closed") {
    metricRecorded = buildTaskMetricRecord(state);
    appendTaskMetric(ctx, metricRecorded);
  }

  const saved = writeTaskState(ctx, {
    ...state,
    status: "closed",
    verification: { ...state.verification, receipt: null },
    mode2: {
      ...state.mode2,
      pending_review: null,
    },
  });

  const active = readActivePointer(ctx);
  if (active?.task_id === state.task_id) {
    writeActivePointer(ctx, null);
  }
  return { state: saved, deletedRefs, metricRecorded };
}

export function getMetrics(
  ctx: RepoContext,
  opts?: { recentLimit?: number },
): GetMetricsOutcome {
  const records = readTaskMetrics(ctx);
  const limit = opts?.recentLimit ?? 10;
  return {
    ok: true,
    summary: summarizeMetrics(records),
    recent: limit > 0 ? records.slice(-limit) : [],
  };
}

export function pruneTasks(
  ctx: RepoContext,
  input?: PruneTasksInput,
): PruneTasksOutcome {
  assertNotRecursiveChild();
  const olderThanDays = input?.older_than_days ?? 7;
  if (!Number.isFinite(olderThanDays) || olderThanDays < 0) {
    throw new GateError(
      "INVALID_CONFIG",
      "older_than_days must be a non-negative number.",
    );
  }

  const dryRun = input?.dry_run ?? false;
  const includeActive = input?.include_active ?? false;
  const nowMs = (input?.now ?? Date.now)();
  const cutoffMs = nowMs - olderThanDays * 24 * 60 * 60 * 1000;

  const active = readActivePointer(ctx);
  const activeTaskId = active?.task_id ?? null;

  const prunedTasks: PruneTasksOutcome["pruned_tasks"] = [];
  let skippedActiveTaskId: string | null = null;

  const localTaskIds = listTaskIds(ctx);
  for (const taskId of localTaskIds) {
    if (taskId === activeTaskId && !includeActive) {
      skippedActiveTaskId = taskId;
      continue;
    }

    let state: TaskState;
    try {
      state = readTaskState(ctx, taskId);
    } catch {
      continue;
    }

    const updatedMs = Date.parse(state.updated_at);
    const isOldEnough =
      olderThanDays === 0 ||
      (Number.isFinite(updatedMs) && updatedMs <= cutoffMs);
    if (!isOldEnough) continue;

    const refs = dryRun
      ? listTaskRefs(ctx, taskId)
      : deleteTaskRefs(ctx, taskId);

    if (!dryRun) {
      deleteTaskFile(ctx, taskId);
      if (taskId === activeTaskId) {
        writeActivePointer(ctx, null);
      }
    }

    prunedTasks.push({
      task_id: taskId,
      status: state.status,
      updated_at: state.updated_at,
      refs,
    });
  }

  // Clean up orphaned `refs/agent-gate/<id>/*` only when <id> does not exist in ANY linked worktree.
  const prunedIdSet = new Set(prunedTasks.map((t) => t.task_id));
  const knownAcrossWorktrees = listTaskIdsAcrossAllWorktrees(ctx);
  const refTaskIds = listAllGateRefTaskIds(ctx);
  const prunedOrphanRefs: PruneTasksOutcome["pruned_orphan_refs"] = [];

  for (const refTaskId of refTaskIds) {
    if (prunedIdSet.has(refTaskId)) continue;
    if (knownAcrossWorktrees.has(refTaskId)) continue;
    const refs = dryRun
      ? listTaskRefs(ctx, refTaskId)
      : deleteTaskRefs(ctx, refTaskId);
    if (refs.length > 0) {
      prunedOrphanRefs.push({ task_id: refTaskId, refs });
    }
  }

  return {
    ok: true,
    dry_run: dryRun,
    older_than_days: olderThanDays,
    pruned_tasks: prunedTasks,
    pruned_orphan_refs: prunedOrphanRefs,
    skipped_active_task_id: skippedActiveTaskId,
    preserved_metrics: true,
  };
}

export function checkScopeForFile(
  ctx: RepoContext,
  filePath: string,
  opts?: { task_id?: string; nocase?: boolean },
): {
  allowed: boolean;
  enforced: boolean;
  task_id: string | null;
  violation: ReturnType<typeof checkPathAgainstContract>;
  reason: string;
} {
  let state: TaskState;
  try {
    state = resolveTaskState(ctx, opts?.task_id);
  } catch (err) {
    if (err instanceof GateError && err.code === "NO_ACTIVE_TASK") {
      return {
        allowed: true,
        enforced: false,
        task_id: null,
        violation: null,
        reason: "No active task in this worktree.",
      };
    }
    throw err;
  }

  // Only enforce fast-fail hook blocks while weak implementer is actively implementing in Mode 1.
  if (state.mode !== "advisor_impl" || state.status !== "in_progress") {
    return {
      allowed: true,
      enforced: false,
      task_id: state.task_id,
      violation: null,
      reason: `Scope guard inactive for mode=${state.mode}, status=${state.status}.`,
    };
  }

  const violation = checkPathAgainstContract(
    ctx.repoRoot,
    filePath,
    state.contract,
    state.mode,
    { nocase: opts?.nocase },
  );
  return {
    allowed: violation === null,
    enforced: true,
    task_id: state.task_id,
    violation,
    reason: violation ? violation.detail : "Within contract scope.",
  };
}

export function checkAuthoritativeGitScope(
  ctx: RepoContext,
  state: TaskState,
  opts?: { currentTree?: string; nocase?: boolean },
): { currentTree: string; scope: ScopeCheckResult } {
  const currentTree =
    opts?.currentTree ?? snapshotWorkingTree(ctx, state.task_id);
  const changed = getChangedEntries(
    ctx.repoRoot,
    state.git.base_tree,
    currentTree,
  );
  const scope = checkChangedEntriesAgainstContract(
    ctx.repoRoot,
    changed,
    state.contract,
    state.mode,
    { nocase: opts?.nocase },
  );
  return { currentTree, scope };
}

function buildAdvisorPrompt(
  state: TaskState,
  input: AskAdvisorInput,
  diffBundle: ReviewerDiffBundle,
  verify?: VerifyResult,
): string {
  // Static, byte-stable prefix first (maximizes Prompt/KV Cache hit rate across Call 1 -> Call 2).
  const sections: string[] = [
    "You are the Strong Advisor for a delegated coding task (Mode 1: Advisor-Executor).",
    "Do NOT edit any files. Return ONLY JSON matching the provided schema.",
    "Choose `takeover_now` immediately if fixing this issue is clearly beyond a weak implementer or requires deep architectural rework.",
    "Choose `amend_contract` ONLY if an out-of-scope file must genuinely be added to `allowed_files`.",
    "",
    "## Frozen Spec",
    state.contract.spec_summary,
    "",
    "## Explicit Non-Goals",
    ...(state.contract.non_goals.length > 0
      ? state.contract.non_goals.map((g) => `- ${g}`)
      : ["- (none)"]),
    "",
    "## Contract",
    `- allowed_files: ${JSON.stringify(state.contract.allowed_files)}`,
    `- protected_tests: ${JSON.stringify(state.contract.protected_tests)}`,
    `- verify_cmd: \`${state.contract.verify_cmd}\``,
    "",
    // Dynamic per-call payload strictly at the tail (never invalidates static prefix).
    "## Implementer Escalation",
    `- advisor_call: ${state.mode1.advisor_calls + 1}/${state.mode1.max_advisor_calls}`,
    `- trigger_kind: ${input.trigger_kind}`,
    `- question: ${input.question}`,
    ...(input.conflict_targets?.length
      ? [`- conflict_targets: ${JSON.stringify(input.conflict_targets)}`]
      : []),
  ];

  if (verify) {
    sections.push(
      "",
      "## Latest Verify Command Result",
      `- ok: ${verify.ok}, exit_code: ${String(verify.exitCode)}, timed_out: ${verify.timedOut}, reused: ${!!verify.cached}`,
      ...(verify.cached
        ? ["Previous verification passed. Output was not retained."]
        : [
            "### stderr",
            "```",
            verify.stderr || "(empty)",
            "```",
            "### stdout",
            "```",
            verify.stdout || "(empty)",
            "```",
          ]),
    );
  }

  sections.push(
    "",
    "## Working-Tree Diff Stat (vs base_tree)",
    "```",
    diffBundle.stat || "(no changes)",
    "```",
    "",
    "## Working-Tree Diff",
    "```diff",
    diffBundle.diff || "(empty or excluded)",
    "```",
  );

  return sections.join("\n");
}

function buildReviewPrompt(
  state: TaskState,
  round: 1 | 2,
  diffBundle: ReviewerDiffBundle,
  verify: VerifyResult,
): string {
  // Static, byte-identical prefix across Round 1 and Round 2 (Don't Break the Cache: arXiv:2601.06007).
  // No round numbers, timestamps, or dynamic durations before the per-round tail!
  const sections: string[] = [
    "You are an independent read-only Senior Code Reviewer.",
    "Do NOT edit or create any files. Return ONLY JSON matching the provided schema.",
    "",
    "## Frozen Spec (Must Remain Satisfied)",
    state.contract.spec_summary,
    "",
    "## Explicit Non-Goals",
    ...(state.contract.non_goals.length > 0
      ? state.contract.non_goals.map((g) => `- ${g}`)
      : ["- (none)"]),
    "",
    "## Verification Contract",
    `- verify_cmd: \`${state.contract.verify_cmd}\` (pre-check passed: exit 0)`,
    "",
  ];

  // Dynamic per-round instructions, P0 checklist, and diff strictly at the tail.
  if (round === 1) {
    sections.push(
      "## Round 1: Full Diff Review",
      "- `p0_blockers`: ONLY real blocking bugs, missing requirements, security/data-loss risks, broken APIs, or product `ambiguity`. Never pad P0 with style/naming nits.",
      "- `p1_suggestions`: Non-blocking suggestions.",
      "- Flag genuine product/preference trade-offs under `category: \"ambiguity\"` and `verdict: \"escalate_human\"`.",
      "- Set `verdict: \"approve\"` iff `p0_blockers` is empty.",
    );
  } else {
    const r1 = state.mode2.p0_history.find((h) => h.round === 1);
    sections.push(
      "## Round 2: Verify-Only Incremental Review",
      "### Round 1 P0 Checklist (MUST Partition Completely)",
      "```json",
      JSON.stringify(r1?.p0_items ?? [], null, 2),
      "```",
      "",
      "### Strict Round 2 Verify-Only Rules",
      "1. Verify ONLY whether each Round 1 P0 item is resolved AND whether the Round 2 fix introduced any regression or violated the Frozen Spec / Non-Goals.",
      "2. FORBIDDEN: Do NOT open brand-new unrelated critique axes or stylistic nitpicks.",
      "3. PARTITION COMPLETENESS: Every Round 1 P0 `id` MUST appear in EITHER `resolved_ids` OR remaining `p0_blockers` (mutually exclusive).",
      "4. Report any newly introduced regression in `regression_ids` (and in `p0_blockers`).",
      "5. Set `verdict: \"approve\"` ONLY if all Round 1 P0 IDs are in `resolved_ids`, `p0_blockers` is empty, and `regression_ids` is empty.",
    );
  }

  sections.push(
    "",
    round === 1
      ? "## Diff Stat (`base_tree` -> `r1_tree`)"
      : "## Incremental Diff Stat (`r1_tree` -> `r2_tree`)",
    "```",
    diffBundle.stat || "(none)",
    "```",
    ...(diffBundle.excludedFiles.length > 0
      ? [
          `*(Excluded lockfiles/generated assets from inline diff: ${diffBundle.excludedFiles.join(", ")})*`,
        ]
      : []),
    "",
    "## Unified Diff",
    "```diff",
    diffBundle.diff ||
      "(All changed files were excluded lockfiles/generated assets; see --stat above.)",
    "```",
    "",
    `*(Verification: ${verify.cached ? "reused" : "executed"}, original duration ${verify.originalDurationMs ?? verify.durationMs}ms)*`,
  );

  return sections.join("\n");
}

async function runWithSingleTransientRetry<T>(
  fn: () => Promise<T>,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const isRetryable =
        err instanceof GateError &&
        (err.code === "BACKEND_ERROR" ||
          err.code === "MALFORMED_VERDICT" ||
          err.code === "PARTITION_INCOMPLETE");
      if (!isRetryable || attempt === 1) {
        throw err;
      }
    }
  }
  throw lastErr;
}

export async function askAdvisor(
  ctx: RepoContext,
  input: AskAdvisorInput,
  deps?: EngineDeps,
): Promise<AskAdvisorOutcome> {
  assertNotRecursiveChild();
  const state = resolveTaskState(ctx, input.task_id);
  const lockKey = `${ctx.gitDir}::${state.task_id}`;
  if (inFlightAdvisors.has(lockKey)) {
    throw new GateError(
      "CONCURRENT_RUN_IN_PROGRESS",
      `An ask_advisor call is already in progress for task "${state.task_id}". Wait for it to finish.`,
    );
  }
  inFlightAdvisors.add(lockKey);
  try {
    return await runAskAdvisorLocked(ctx, state, input, deps);
  } finally {
    inFlightAdvisors.delete(lockKey);
  }
}

async function runAskAdvisorLocked(
  ctx: RepoContext,
  state: TaskState,
  input: AskAdvisorInput,
  deps?: EngineDeps,
): Promise<AskAdvisorOutcome> {

  if (state.mode !== "advisor_impl") {
    throw new GateError(
      "INVALID_MODE",
      `ask_advisor requires mode="advisor_impl", got "${state.mode}".`,
    );
  }
  if (state.status !== "in_progress") {
    throw new GateError(
      "INVALID_STATUS",
      `Task "${state.task_id}" is in status "${state.status}" (expected "in_progress").`,
    );
  }

  const { currentTree, scope } = checkAuthoritativeGitScope(ctx, state, {
    nocase: deps?.nocase,
  });

  if (!scope.ok && input.trigger_kind !== "scope_or_api_conflict") {
    return {
      ok: false,
      code: "SCOPE_VIOLATION",
      state,
      violations: scope.violations,
      message:
        "Authoritative Git-tree scope check failed. Revert unauthorized changes or escalate with trigger_kind='scope_or_api_conflict'.",
    };
  }

  let verify: VerifyResult | undefined;
  let fingerprintSource = input.question;
  let verifyExitCode: number | null = null;

  if (
    input.trigger_kind === "repeated_verify_failure" ||
    input.trigger_kind === "final_spec_check"
  ) {
    ({ state, verify } = await verifyTree(
      ctx, state, currentTree, deps?.verifyRunner, input.trigger_kind === "repeated_verify_failure",
    ));
    verifyExitCode = verify.exitCode;
    fingerprintSource = `${verify.stderr}\n${verify.stdout}`;

    if (input.trigger_kind === "final_spec_check" && !verify.ok) {
      return {
        ok: false,
        code: "PRECHECK_FAILED",
        state,
        verify,
        message:
          "final_spec_check requires verify_cmd to pass first. Advisor NOT invoked and budget NOT consumed.",
      };
    }
  }

  const fingerprint = computeBlockerFingerprint(
    input.trigger_kind,
    verifyExitCode,
    fingerprintSource,
    input.conflict_targets ?? scope.violations.map((v) => v.path),
  );

  // Repeat blocker after prior advisor guidance -> immediate takeover!
  if (
    input.trigger_kind !== "final_spec_check" &&
    state.mode1.blocker_fingerprints.includes(fingerprint)
  ) {
    const updated = writeTaskState(ctx, {
      ...state,
      status: "takeover_required",
    });
    return {
      ok: false,
      code: "TAKEOVER_REQUIRED",
      state: updated,
      fingerprint,
      verify,
      message: `Same normalized blocker (${fingerprint}) persisted after prior advisor coaching. Stopping remote coaching — Strong model takeover required.`,
    };
  }

  // Hard advisor budget cap
  if (state.mode1.advisor_calls >= state.mode1.max_advisor_calls) {
    const updated = writeTaskState(ctx, {
      ...state,
      status: "takeover_required",
    });
    return {
      ok: false,
      code: "TAKEOVER_REQUIRED",
      state: updated,
      fingerprint,
      verify,
      message: `Advisor budget exhausted (${state.mode1.advisor_calls}/${state.mode1.max_advisor_calls}). Strong model takeover required.`,
    };
  }

  const diffBundle = buildReviewerDiff(
    ctx.repoRoot,
    state.git.base_tree,
    currentTree,
  );
  const prompt = buildAdvisorPrompt(state, input, diffBundle, verify);

  if (state.runner.backend === "gate_only") {
    return {
      ok: true,
      code: "GATE_ONLY_PROMPT",
      state,
      fingerprint,
      verify,
      prompt,
      schema: ADVISOR_RESULT_JSON_SCHEMA,
      message:
        "Runner backend is 'gate_only'. Pass this prompt to the Strong Advisor externally.",
    };
  }

  const backend = deps?.backend ?? defaultBackend;
  let parsed: AdvisorResult;
  try {
    parsed = await runWithSingleTransientRetry(async () => {
      const raw = await backend.runStructured({
        repoRoot: ctx.repoRoot,
        runner: state.runner,
        prompt,
        jsonSchema: ADVISOR_RESULT_JSON_SCHEMA as unknown as Record<
          string,
          unknown
        >,
      });
      const validated = AdvisorResultSchema.safeParse(raw);
      if (!validated.success) {
        throw new GateError(
          "BACKEND_ERROR",
          `Advisor output failed schema validation: ${validated.error.message}`,
        );
      }
      return validated.data;
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Transient backend errors MUST NOT burn advisor_calls!
    return {
      ok: false,
      code: "BACKEND_ERROR",
      state,
      fingerprint,
      verify,
      message: `Advisor backend failed (budget NOT consumed): ${msg}`,
    };
  }

  const nextStatus =
    parsed.decision === "takeover_now" ? "takeover_required" : "in_progress";
  const nextFingerprints =
    input.trigger_kind === "final_spec_check"
      ? state.mode1.blocker_fingerprints
      : [...state.mode1.blocker_fingerprints, fingerprint];

  if (JSON.stringify(readTaskState(ctx, state.task_id)) !== JSON.stringify(state)) {
    throw new GateError("TASK_CHANGED", "Task changed during advisor call. Retry with the current state.");
  }
  const saved = writeTaskState(ctx, {
    ...state,
    status: nextStatus,
    mode1: {
      ...state.mode1,
      advisor_calls: state.mode1.advisor_calls + 1,
      blocker_fingerprints: nextFingerprints,
      last_advisor_result: parsed,
    },
  });

  if (parsed.decision === "takeover_now") {
    return {
      ok: false,
      code: "TAKEOVER_REQUIRED",
      state: saved,
      fingerprint,
      advisor_result: parsed,
      verify,
      message:
        "Strong Advisor returned `takeover_now`. Stop weak-implementer retries and hand over directly to the Strong model.",
    };
  }

  if (parsed.decision === "amend_contract") {
    return {
      ok: true,
      code: "AMENDMENT_PROPOSED",
      state: saved,
      fingerprint,
      advisor_result: parsed,
      verify,
      message:
        "Strong Advisor proposed a contract amendment. Orchestrator/human must run `amend` before modifying newly requested files.",
    };
  }

  return {
    ok: true,
    code: "ADVISOR_COACH",
    state: saved,
    fingerprint,
    advisor_result: parsed,
    verify,
    message: `Advisor guidance issued (${saved.mode1.advisor_calls}/${saved.mode1.max_advisor_calls}).`,
  };
}

export async function prepareReview(
  ctx: RepoContext,
  opts?: { task_id?: string },
  deps?: EngineDeps,
): Promise<PrepareReviewOutcome> {
  assertNotRecursiveChild();
  let state = resolveTaskState(ctx, opts?.task_id);

  if (state.mode !== "final_review") {
    throw new GateError(
      "INVALID_MODE",
      `prepare_review requires mode="final_review", got "${state.mode}".`,
    );
  }

  if (state.mode2.review_round >= state.mode2.max_review_rounds) {
    return {
      ok: false,
      code: "MAX_ROUNDS_REACHED",
      state,
      message: `Hard review cap reached (${state.mode2.review_round}/${state.mode2.max_review_rounds}, status=${state.status}). Round 3 is forbidden.`,
    };
  }

  if (state.status !== "in_progress") {
    return {
      ok: false,
      code: "INVALID_STATUS",
      state,
      message: `Task "${state.task_id}" is in status "${state.status}" and cannot enter review.`,
    };
  }

  const currentTree = snapshotWorkingTree(ctx, state.task_id);
  const { scope } = checkAuthoritativeGitScope(ctx, state, {
    currentTree,
    nocase: deps?.nocase,
  });
  if (!scope.ok) {
    return {
      ok: false,
      code: "SCOPE_VIOLATION",
      state,
      violations: scope.violations,
      message:
        "Authoritative Git-tree scope check failed before review. Round NOT consumed.",
    };
  }

  const nextRound = (state.mode2.review_round + 1) as 1 | 2;
  const fromTree =
    nextRound === 1 ? state.git.base_tree : state.git.r1_tree;

  if (!fromTree) {
    throw new GateError(
      "CORRUPT_STATE",
      "Round 2 requested without persisted r1_tree.",
    );
  }

  // Reject empty or CRLF-only diffs without burning a round
  if (isDiffEmptyIgnoreCr(ctx.repoRoot, fromTree, currentTree)) {
    return {
      ok: false,
      code: nextRound === 1 ? "NO_CHANGES_SINCE_BASE" : "NO_CHANGES_SINCE_R1",
      state,
      message:
        nextRound === 1
          ? "No non-CRLF changes found since base_tree. Round 1 NOT consumed."
          : "No non-CRLF changes found since r1_tree. Round 2 NOT consumed.",
    };
  }

  const checked = await verifyTree(ctx, state, currentTree, deps?.verifyRunner);
  const { verify } = checked;
  state = checked.state;
  if (!verify.ok) {
    return {
      ok: false, code: "PRECHECK_FAILED", state, verify,
      message: `verify_cmd failed (exit=${verify.exitCode}, timedOut=${verify.timedOut}). Reviewer NOT invoked and round NOT consumed.`,
    };
  }

  const diffBundle = buildReviewerDiff(ctx.repoRoot, fromTree, currentTree);
  const prompt = buildReviewPrompt(state, nextRound, diffBundle, verify);
  const nonce = generateNonce();

  // Pin pending tree temporarily so GC cannot drop it while review runs
  pinTaskRef(ctx, state.task_id, `pending-r${nextRound}`, currentTree);

  const saved = writeTaskState(ctx, {
    ...state,
    mode2: {
      ...state.mode2,
      pending_review: {
        round: nextRound,
        tree_sha: currentTree,
        nonce,
        issued_at: new Date().toISOString(),
      },
    },
  });

  return {
    ok: true,
    code: "READY_FOR_REVIEW",
    state: saved,
    round: nextRound,
    tree_sha: currentTree,
    nonce,
    prompt,
    schema: REVIEW_VERDICT_JSON_SCHEMA,
    diff_meta: {
      stat: diffBundle.stat,
      truncated: diffBundle.truncated,
      excludedFiles: diffBundle.excludedFiles,
    },
    verify,
    message: `Round ${nextRound} review package prepared for tree ${currentTree.slice(0, 10)}.`,
  };
}

function validateVerdictSemantics(
  state: TaskState,
  round: 1 | 2,
  verdict: ReviewVerdict,
): { r1P0Ids: string[] } {
  if (verdict.verdict === "revise" && verdict.p0_blockers.length === 0) {
    throw new GateError(
      "MALFORMED_VERDICT",
      "Invalid verdict: `verdict: \"revise\"` requires at least one item in `p0_blockers`.",
    );
  }

  if (round === 1) {
    return { r1P0Ids: [] };
  }

  const r1Entry = state.mode2.p0_history.find((h) => h.round === 1);
  if (!r1Entry) {
    throw new GateError(
      "CORRUPT_STATE",
      "Missing Round 1 p0_history entry during Round 2 evaluation.",
    );
  }

  const resolvedSet = new Set(verdict.resolved_ids);
  const remainingSet = new Set(verdict.p0_blockers.map((b: P0Blocker) => b.id));

  for (const r1Id of r1Entry.p0_ids) {
    const inResolved = resolvedSet.has(r1Id);
    const inRemaining = remainingSet.has(r1Id);
    if (inResolved === inRemaining) {
      throw new GateError(
        "PARTITION_INCOMPLETE",
        `Round 2 partition violation for Round 1 blocker "${r1Id}": must appear in EITHER resolved_ids OR p0_blockers (inResolved=${inResolved}, inRemaining=${inRemaining}).`,
      );
    }
  }

  return { r1P0Ids: r1Entry.p0_ids };
}

export function recordReview(
  ctx: RepoContext,
  input: RecordReviewInput,
): RecordReviewOutcome {
  assertNotRecursiveChild();
  const state = resolveTaskState(ctx, input.task_id);

  if (state.mode !== "final_review") {
    throw new GateError(
      "INVALID_MODE",
      `record_review requires mode="final_review", got "${state.mode}".`,
    );
  }

  const pending = state.mode2.pending_review;
  if (!pending) {
    throw new GateError(
      "NO_PENDING_REVIEW",
      "No pending review found. Call prepare_review before record_review.",
    );
  }

  if (
    pending.round !== input.round ||
    pending.tree_sha !== input.tree_sha ||
    pending.nonce !== input.nonce
  ) {
    throw new GateError(
      "REVIEW_BINDING_MISMATCH",
      "record_review {round, tree_sha, nonce} does not match active pending_review token.",
    );
  }

  // Tamper defense: verify working tree has not changed since prepare_review
  const liveTree = snapshotWorkingTree(ctx, state.task_id);
  if (liveTree !== pending.tree_sha) {
    throw new GateError(
      "TREE_CHANGED_SINCE_PREPARE",
      `Working tree mutated since prepare_review (expected ${pending.tree_sha}, got ${liveTree}). Re-run prepare_review.`,
    );
  }

  const parsed = ReviewVerdictSchema.safeParse(input.review);
  if (!parsed.success) {
    throw new GateError(
      "MALFORMED_VERDICT",
      `Review JSON failed schema validation: ${parsed.error.message}`,
    );
  }
  const verdict = parsed.data;
  const { r1P0Ids } = validateVerdictSemantics(state, input.round, verdict);

  // Pin permanent round ref now that verdict is valid
  pinTaskRef(ctx, state.task_id, `r${input.round}`, pending.tree_sha);

  const hasAmbiguity = verdict.p0_blockers.some(
    (b) => b.category === "ambiguity",
  );
  const historyEntry = {
    round: input.round,
    tree_sha: pending.tree_sha,
    p0_ids: verdict.p0_blockers.map((b) => b.id),
    p0_items: verdict.p0_blockers,
  };

  let nextStatus: TaskState["status"];
  let code: RecordReviewOutcome["code"];
  let message: string;
  let restoreCmd: string | undefined;
  let inspectCmd: string | undefined;

  if (input.round === 1) {
    if (verdict.verdict === "escalate_human" || hasAmbiguity) {
      nextStatus = "escalate_human";
      code = "ESCALATE_HUMAN";
      message =
        "Round 1 flagged product/requirement ambiguity or requested human escalation.";
    } else if (
      verdict.verdict === "approve" &&
      verdict.p0_blockers.length === 0 &&
      verdict.regression_ids.length === 0
    ) {
      nextStatus = "approved";
      code = "APPROVED";
      message = "Round 1 passed with 0 P0 blockers. Approved.";
    } else {
      nextStatus = "in_progress";
      code = "REVISE_P0_ONLY";
      message = `Round 1 found ${verdict.p0_blockers.length} P0 blocker(s). Fix ONLY P0 items, then run Round 2 verify-only review.`;
    }
  } else {
    const r1Count = r1P0Ids.length;
    const allR1Resolved = r1P0Ids.every((id) =>
      verdict.resolved_ids.includes(id),
    );

    if (verdict.verdict === "escalate_human" || hasAmbiguity) {
      nextStatus = "escalate_human";
      code = "ESCALATE_HUMAN";
      message =
        "Round 2 flagged ambiguity or requested human escalation. Loop halted.";
    } else if (
      verdict.verdict === "approve" &&
      verdict.p0_blockers.length === 0 &&
      verdict.regression_ids.length === 0 &&
      allR1Resolved
    ) {
      nextStatus = "approved";
      code = "APPROVED";
      message =
        "Round 2 confirmed all Round 1 P0 blockers resolved with 0 regressions. Approved.";
    } else if (
      verdict.regression_ids.length > 0 ||
      verdict.p0_blockers.length > r1Count
    ) {
      nextStatus = "rollback_escalate";
      code = "ROLLBACK_ESCALATE";
      const r1Tree = state.git.r1_tree!;
      const r2Tree = pending.tree_sha;
      restoreCmd = `git checkout ${r1Tree} -- .`;
      inspectCmd = `git diff ${r1Tree} ${r2Tree}`;
      message =
        "Round 2 detected regression or increased P0 count. Non-destructive rollback_escalate triggered — working tree untouched; inspect/restore r1_tree if needed and escalate.";
    } else {
      nextStatus = "takeover_required";
      code = "TAKEOVER_REQUIRED";
      message = `Round 2 still has ${verdict.p0_blockers.length} unresolved non-regressing P0 blocker(s) (r1_p0_count=${r1Count}). Hard cap reached — Strong model direct takeover required (no Round 3).`;
    }
  }

  const saved = writeTaskState(ctx, {
    ...state,
    status: nextStatus,
    git: {
      ...state.git,
      r1_tree: input.round === 1 ? pending.tree_sha : state.git.r1_tree,
      r2_tree: input.round === 2 ? pending.tree_sha : state.git.r2_tree,
    },
    mode2: {
      ...state.mode2,
      review_round: input.round,
      pending_review: null,
      p0_history: [...state.mode2.p0_history, historyEntry],
      last_p1_suggestions: verdict.p1_suggestions,
    },
  });

  return {
    ok: code === "APPROVED" || code === "REVISE_P0_ONLY",
    code,
    state: saved,
    verdict,
    restore_cmd: restoreCmd,
    inspect_cmd: inspectCmd,
    message,
  };
}

export async function reviewDiff(
  ctx: RepoContext,
  opts?: { task_id?: string },
  deps?: EngineDeps,
): Promise<ReviewDiffOutcome> {
  assertNotRecursiveChild();
  const state = resolveTaskState(ctx, opts?.task_id);
  const dedupKey = `${ctx.gitDir}::${state.task_id}`;

  // Idempotent coalescing: if an MCP client times out and retries reviewDiff while
  // the same task's review is still running, attach to the in-flight Promise instead
  // of spawning a duplicate Strong reviewer subprocess or double-charging a round.
  const existing = inFlightReviews.get(dedupKey);
  if (existing) {
    return await existing;
  }

  const runPromise = runReviewDiffInner(ctx, opts, deps);
  inFlightReviews.set(dedupKey, runPromise);
  try {
    return await runPromise;
  } finally {
    if (inFlightReviews.get(dedupKey) === runPromise) {
      inFlightReviews.delete(dedupKey);
    }
  }
}

async function runReviewDiffInner(
  ctx: RepoContext,
  opts?: { task_id?: string },
  deps?: EngineDeps,
): Promise<ReviewDiffOutcome> {
  const prepared = await prepareReview(ctx, opts, deps);
  if (!prepared.ok) {
    return {
      ok: false,
      code: prepared.code,
      state: prepared.state,
      verify: prepared.verify,
      violations: prepared.violations,
      message: prepared.message,
    };
  }

  const state = prepared.state;
  const backend = deps?.backend ?? defaultBackend;

  try {
    const recorded = await runWithSingleTransientRetry(async () => {
      const raw = await backend.runStructured({
        repoRoot: ctx.repoRoot,
        runner: state.runner,
        prompt: prepared.prompt!,
        jsonSchema: REVIEW_VERDICT_JSON_SCHEMA as unknown as Record<
          string,
          unknown
        >,
      });
      return recordReview(ctx, {
        task_id: state.task_id,
        round: prepared.round!,
        tree_sha: prepared.tree_sha!,
        nonce: prepared.nonce!,
        review: raw,
      });
    });

    return {
      ...recorded,
      verify: prepared.verify,
    };
  } catch (err) {
    // A concurrent amendment or another preparation owns its own pending token.
    const live = readTaskState(ctx, state.task_id);
    const cleaned = live.mode2.pending_review?.nonce === prepared.nonce
      ? writeTaskState(ctx, { ...live, mode2: { ...live.mode2, pending_review: null } })
      : live;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "BACKEND_ERROR",
      state: cleaned,
      verify: prepared.verify,
      message: `Reviewer backend failed (review_round NOT consumed): ${msg}`,
    };
  }
}
