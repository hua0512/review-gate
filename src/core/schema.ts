import { z } from "zod";

export const TASK_MODES = ["advisor_impl", "final_review"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export const TASK_STATUSES = [
  "draft",
  "in_progress",
  "approved",
  "takeover_required",
  "takeover_active",
  "rollback_escalate",
  "escalate_human",
  "closed",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const BACKEND_KINDS = ["codex", "claude", "gate_only"] as const;
export type BackendKind = (typeof BACKEND_KINDS)[number];

export const BLOCKER_CATEGORIES = [
  "bug",
  "missing_req",
  "security",
  "broken_api",
  "ambiguity",
] as const;
export type BlockerCategory = (typeof BLOCKER_CATEGORIES)[number];

export const REVIEW_VERDICTS = ["approve", "revise", "escalate_human"] as const;
export type ReviewVerdictValue = (typeof REVIEW_VERDICTS)[number];

export const ADVISOR_DECISIONS = [
  "coach",
  "amend_contract",
  "takeover_now",
] as const;
export type AdvisorDecision = (typeof ADVISOR_DECISIONS)[number];

export const ADVISOR_TRIGGERS = [
  "repeated_verify_failure",
  "scope_or_api_conflict",
  "final_spec_check",
] as const;
export type AdvisorTriggerKind = (typeof ADVISOR_TRIGGERS)[number];

export const P0BlockerSchema = z
  .object({
    id: z.string().min(1),
    category: z.enum(BLOCKER_CATEGORIES),
    location: z.string().min(1),
    issue: z.string().min(1),
    fix_hint: z.string().min(1),
  })
  .strict();

export type P0Blocker = z.infer<typeof P0BlockerSchema>;

export const ReviewVerdictSchema = z
  .object({
    verdict: z.enum(REVIEW_VERDICTS),
    p0_blockers: z.array(P0BlockerSchema),
    p1_suggestions: z.array(z.string()),
    resolved_ids: z.array(z.string()),
    regression_ids: z.array(z.string()),
  })
  .strict();

export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const AdvisorResultSchema = z
  .object({
    decision: z.enum(ADVISOR_DECISIONS),
    guidance: z.string().min(1),
    amended_allowed_files: z.array(z.string()),
  })
  .strict();

export type AdvisorResult = z.infer<typeof AdvisorResultSchema>;

export const RunnerConfigSchema = z
  .object({
    backend: z.enum(BACKEND_KINDS),
    model: z.string().min(1).nullable().default(null),
    effort: z.string().min(1).nullable().default(null),
    timeout_sec: z.number().int().positive().max(1800).default(300),
  })
  .strict();

export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;

export const VerifyOptionsSchema = {
  verify_timeout_sec: z.number().int().positive().max(86400).optional(),
  verify_cache_sec: z.number().int().min(0).max(3600).optional(),
};

export const VerificationStatsSchema = z.object({
  runs: z.number().int().nonnegative().default(0),
  hits: z.number().int().nonnegative().default(0),
  failures: z.number().int().nonnegative().default(0),
  timeouts: z.number().int().nonnegative().default(0),
  duration_ms: z.number().nonnegative().default(0),
}).strict();

export const VerificationSchema = z.object({
  stats: VerificationStatsSchema.default({}),
  receipt: z.object({
    key: z.string().regex(/^[0-9a-f]{64}$/),
    finished_ms: z.number().int().nonnegative(),
    duration_ms: z.number().nonnegative(),
  }).strict().nullable().default(null),
}).strict();

export const TaskContractSchema = z
  .object({
    spec_summary: z.string().min(1),
    non_goals: z.array(z.string()).default([]),
    allowed_files: z.array(z.string()).default([]),
    protected_tests: z.array(z.string()).default([]),
    verify_cmd: z.string().trim().min(1),
    ...VerifyOptionsSchema,
  })
  .strict();

export type TaskContract = z.infer<typeof TaskContractSchema>;

export const PendingReviewSchema = z
  .object({
    round: z.union([z.literal(1), z.literal(2)]),
    tree_sha: z.string().regex(/^[0-9a-f]{40}$/i),
    nonce: z.string().min(16),
    issued_at: z.string().min(1),
  })
  .strict();

export type PendingReview = z.infer<typeof PendingReviewSchema>;

export const P0HistoryEntrySchema = z
  .object({
    round: z.union([z.literal(1), z.literal(2)]),
    tree_sha: z.string().regex(/^[0-9a-f]{40}$/i),
    p0_ids: z.array(z.string()),
    p0_items: z.array(P0BlockerSchema),
  })
  .strict();

export type P0HistoryEntry = z.infer<typeof P0HistoryEntrySchema>;

export const TaskStateSchema = z
  .object({
    task_id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
    mode: z.enum(TASK_MODES),
    status: z.enum(TASK_STATUSES),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
    runner: RunnerConfigSchema,
    contract: TaskContractSchema,
    verification: VerificationSchema.default({}),
    git: z
      .object({
        base_tree: z.string().regex(/^[0-9a-f]{40}$/i),
        r1_tree: z.string().regex(/^[0-9a-f]{40}$/i).nullable(),
        r2_tree: z.string().regex(/^[0-9a-f]{40}$/i).nullable(),
      })
      .strict(),
    mode1: z
      .object({
        advisor_calls: z.number().int().min(0),
        max_advisor_calls: z.number().int().min(1).max(3),
        blocker_fingerprints: z.array(z.string()),
        last_advisor_result: AdvisorResultSchema.nullable().default(null),
      })
      .strict(),
    mode2: z
      .object({
        review_round: z.number().int().min(0).max(2),
        max_review_rounds: z.literal(2),
        pending_review: PendingReviewSchema.nullable(),
        p0_history: z.array(P0HistoryEntrySchema),
        last_p1_suggestions: z.array(z.string()).default([]),
      })
      .strict(),
  })
  .strict();

export type TaskState = z.infer<typeof TaskStateSchema>;

export const ActivePointerSchema = z
  .object({
    task_id: z.string().regex(/^[a-zA-Z0-9._-]+$/).nullable(),
    updated_at: z.string().min(1),
  })
  .strict();

export type ActivePointer = z.infer<typeof ActivePointerSchema>;

/**
 * OpenAI-strict JSON Schema (every object has additionalProperties: false and all keys in required).
 * Compatible with both `codex exec --output-schema` and `claude -p --json-schema`.
 */
export const REVIEW_VERDICT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "verdict",
    "p0_blockers",
    "p1_suggestions",
    "resolved_ids",
    "regression_ids",
  ],
  properties: {
    verdict: {
      type: "string",
      enum: ["approve", "revise", "escalate_human"],
    },
    p0_blockers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "category", "location", "issue", "fix_hint"],
        properties: {
          id: { type: "string", minLength: 1 },
          category: {
            type: "string",
            enum: ["bug", "missing_req", "security", "broken_api", "ambiguity"],
          },
          location: { type: "string", minLength: 1 },
          issue: { type: "string", minLength: 1 },
          fix_hint: { type: "string", minLength: 1 },
        },
      },
    },
    p1_suggestions: {
      type: "array",
      items: { type: "string" },
    },
    resolved_ids: {
      type: "array",
      items: { type: "string" },
    },
    regression_ids: {
      type: "array",
      items: { type: "string" },
    },
  },
} as const;

export const ADVISOR_RESULT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["decision", "guidance", "amended_allowed_files"],
  properties: {
    decision: {
      type: "string",
      enum: ["coach", "amend_contract", "takeover_now"],
    },
    guidance: { type: "string", minLength: 1 },
    amended_allowed_files: {
      type: "array",
      items: { type: "string" },
    },
  },
} as const;

export function assertValidTaskId(taskId: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(taskId) || taskId === "." || taskId === "..") {
    throw new Error(
      `Invalid task_id "${taskId}": must match /^[a-zA-Z0-9._-]+$/ and not be '.' or '..'`,
    );
  }
  return taskId;
}
