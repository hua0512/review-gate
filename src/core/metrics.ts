import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ADVISOR_DECISIONS,
  BACKEND_KINDS,
  TASK_MODES,
  TASK_STATUSES,
  VerificationStatsSchema,
  type TaskState,
} from "./schema.ts";
import type { RepoContext } from "./state.ts";

export const TaskMetricRecordSchema = z
  .object({
    task_id: z.string().min(1),
    verification: VerificationStatsSchema.default({}),
    created_at: z.string().min(1),
    closed_at: z.string().min(1),
    duration_sec: z.number().nonnegative(),
    mode: z.enum(TASK_MODES),
    final_outcome: z.enum(TASK_STATUSES),
    backend: z.enum(BACKEND_KINDS),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    advisor_calls: z.number().int().min(0),
    last_advisor_decision: z.enum(ADVISOR_DECISIONS).nullable(),
    review_rounds: z.number().int().min(0).max(2),
    r1_p0_count: z.number().int().min(0),
    r2_p0_count: z.number().int().min(0).nullable(),
    p1_count: z.number().int().min(0),
    r1_first_pass_approved: z.boolean(),
    r1_to_r2_resolution_rate: z.number().min(0).max(1).nullable(),
  })
  .strict();

export type TaskMetricRecord = z.infer<typeof TaskMetricRecordSchema>;

export interface BackendModelBreakdown {
  key: string;
  backend: string;
  model: string;
  tasks: number;
  approved: number;
  takeover: number;
  rollback: number;
  escalate_human: number;
  avg_review_rounds: number | null;
  avg_r1_p0_count: number | null;
  avg_r1_to_r2_resolution_rate: number | null;
}

export interface MetricsSummary {
  total_tasks: number;
  verification: TaskMetricRecord["verification"] & { hit_rate: number | null };
  by_mode: Record<string, number>;
  by_outcome: Record<string, number>;
  mode1: {
    tasks: number;
    avg_advisor_calls: number | null;
    takeover_rate: number | null;
    immediate_takeover_now: number;
  };
  mode2: {
    tasks: number;
    r1_first_pass_rate: number | null;
    approval_rate: number | null;
    rollback_rate: number | null;
    takeover_rate: number | null;
    avg_r1_p0_count: number | null;
    avg_r1_to_r2_resolution_rate: number | null;
  };
  by_backend_model: BackendModelBreakdown[];
}

export function getMetricsPath(ctx: RepoContext): string {
  return path.join(ctx.gateDir, "metrics.jsonl");
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function buildTaskMetricRecord(
  state: TaskState,
  closedAtIso: string = new Date().toISOString(),
): TaskMetricRecord {
  const createdMs = Date.parse(state.created_at);
  const closedMs = Date.parse(closedAtIso);
  const durationSec =
    Number.isFinite(createdMs) && Number.isFinite(closedMs)
      ? Math.max(0, Math.round((closedMs - createdMs) / 1000))
      : 0;

  const r1 = state.mode2.p0_history.find((h) => h.round === 1);
  const r2 = state.mode2.p0_history.find((h) => h.round === 2);

  const r1P0Count = r1 ? r1.p0_ids.length : 0;
  const r2P0Count = r2 ? r2.p0_ids.length : null;
  const r1FirstPassApproved =
    state.mode === "final_review" &&
    state.status === "approved" &&
    state.mode2.review_round === 1;

  // RCO Critique Utility proxy: fraction of Round 1 P0 blockers eliminated cleanly by Round 2
  let resolutionRate: number | null = null;
  if (r1 && r1.p0_ids.length > 0 && r2) {
    const remainingSet = new Set(r2.p0_ids);
    let resolved = 0;
    for (const id of r1.p0_ids) {
      if (!remainingSet.has(id)) resolved++;
    }
    resolutionRate = round4(resolved / r1.p0_ids.length);
  }

  return TaskMetricRecordSchema.parse({
    task_id: state.task_id,
    verification: state.verification.stats,
    created_at: state.created_at,
    closed_at: closedAtIso,
    duration_sec: durationSec,
    mode: state.mode,
    final_outcome: state.status,
    backend: state.runner.backend,
    model: state.runner.model,
    effort: state.runner.effort,
    advisor_calls: state.mode1.advisor_calls,
    last_advisor_decision: state.mode1.last_advisor_result?.decision ?? null,
    review_rounds: state.mode2.review_round,
    r1_p0_count: r1P0Count,
    r2_p0_count: r2P0Count,
    p1_count: state.mode2.last_p1_suggestions.length,
    r1_first_pass_approved: r1FirstPassApproved,
    r1_to_r2_resolution_rate: resolutionRate,
  });
}

export function appendTaskMetric(
  ctx: RepoContext,
  record: TaskMetricRecord,
): void {
  const validated = TaskMetricRecordSchema.parse(record);
  fs.mkdirSync(ctx.gateDir, { recursive: true });
  fs.appendFileSync(
    getMetricsPath(ctx),
    `${JSON.stringify(validated)}\n`,
    "utf8",
  );
}

export function readTaskMetrics(ctx: RepoContext): TaskMetricRecord[] {
  const metricsPath = getMetricsPath(ctx);
  if (!fs.existsSync(metricsPath)) return [];
  const lines = fs
    .readFileSync(metricsPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const records: TaskMetricRecord[] = [];
  for (const line of lines) {
    const parsed = TaskMetricRecordSchema.safeParse(JSON.parse(line));
    if (parsed.success) {
      records.push(parsed.data);
    }
  }
  return records;
}

function avg(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  return round4(sum / values.length);
}

export function summarizeMetrics(
  records: readonly TaskMetricRecord[],
): MetricsSummary {
  const stats = VerificationStatsSchema.parse({});
  const byMode: Record<string, number> = {};
  const byOutcome: Record<string, number> = {};

  const m1Records: TaskMetricRecord[] = [];
  const m2Records: TaskMetricRecord[] = [];
  const grouped = new Map<string, TaskMetricRecord[]>();

  for (const r of records) {
    for (const key of Object.keys(stats) as (keyof typeof stats)[]) {
      stats[key] += r.verification[key];
    }
    byMode[r.mode] = (byMode[r.mode] ?? 0) + 1;
    byOutcome[r.final_outcome] = (byOutcome[r.final_outcome] ?? 0) + 1;
    if (r.mode === "advisor_impl") m1Records.push(r);
    if (r.mode === "final_review") m2Records.push(r);

    const modelLabel = r.model ?? "(default)";
    const key = `${r.backend}:${modelLabel}`;
    const bucket = grouped.get(key) ?? [];
    bucket.push(r);
    grouped.set(key, bucket);
  }

  const m1Takeovers = m1Records.filter(
    (r) =>
      r.final_outcome === "takeover_required" ||
      r.final_outcome === "takeover_active",
  ).length;
  const m1ImmediateTakeoverNow = m1Records.filter(
    (r) => r.last_advisor_decision === "takeover_now",
  ).length;

  const m2Reviewed = m2Records.filter((r) => r.review_rounds > 0);
  const m2Approved = m2Records.filter((r) => r.final_outcome === "approved").length;
  const m2R1Pass = m2Records.filter((r) => r.r1_first_pass_approved).length;
  const m2Rollbacks = m2Records.filter(
    (r) => r.final_outcome === "rollback_escalate",
  ).length;
  const m2Takeovers = m2Records.filter(
    (r) =>
      r.final_outcome === "takeover_required" ||
      r.final_outcome === "takeover_active",
  ).length;
  const m2ResolutionRates = m2Records
    .map((r) => r.r1_to_r2_resolution_rate)
    .filter((v): v is number => v !== null);

  const byBackendModel: BackendModelBreakdown[] = [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, items]) => {
      const first = items[0]!;
      const revItems = items.filter((r) => r.review_rounds > 0);
      const resRates = items
        .map((r) => r.r1_to_r2_resolution_rate)
        .filter((v): v is number => v !== null);
      return {
        key,
        backend: first.backend,
        model: first.model ?? "(default)",
        tasks: items.length,
        approved: items.filter((r) => r.final_outcome === "approved").length,
        takeover: items.filter(
          (r) =>
            r.final_outcome === "takeover_required" ||
            r.final_outcome === "takeover_active",
        ).length,
        rollback: items.filter((r) => r.final_outcome === "rollback_escalate")
          .length,
        escalate_human: items.filter(
          (r) => r.final_outcome === "escalate_human",
        ).length,
        avg_review_rounds: avg(revItems.map((r) => r.review_rounds)),
        avg_r1_p0_count: avg(revItems.map((r) => r.r1_p0_count)),
        avg_r1_to_r2_resolution_rate: avg(resRates),
      };
    });

  return {
    total_tasks: records.length,
    verification: {
      ...stats,
      hit_rate: stats.hits + stats.runs ? round4(stats.hits / (stats.hits + stats.runs)) : null,
    },
    by_mode: byMode,
    by_outcome: byOutcome,
    mode1: {
      tasks: m1Records.length,
      avg_advisor_calls: avg(m1Records.map((r) => r.advisor_calls)),
      takeover_rate:
        m1Records.length > 0 ? round4(m1Takeovers / m1Records.length) : null,
      immediate_takeover_now: m1ImmediateTakeoverNow,
    },
    mode2: {
      tasks: m2Records.length,
      r1_first_pass_rate:
        m2Records.length > 0 ? round4(m2R1Pass / m2Records.length) : null,
      approval_rate:
        m2Records.length > 0 ? round4(m2Approved / m2Records.length) : null,
      rollback_rate:
        m2Records.length > 0 ? round4(m2Rollbacks / m2Records.length) : null,
      takeover_rate:
        m2Records.length > 0 ? round4(m2Takeovers / m2Records.length) : null,
      avg_r1_p0_count: avg(m2Reviewed.map((r) => r.r1_p0_count)),
      avg_r1_to_r2_resolution_rate: avg(m2ResolutionRates),
    },
    by_backend_model: byBackendModel,
  };
}
