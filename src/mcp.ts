#!/usr/bin/env node
import fs from "node:fs";
import { PLAN_RUNNERS, planVerification } from "./core/verification.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  amendTask,
  approveTask,
  askAdvisor,
  checkAuthoritativeGitScope,
  checkScopeForFile,
  closeTask,
  getMetrics,
  initTask,
  prepareReview,
  pruneTasks,
  recordReview,
  reviewDiff,
  takeoverTask,
  verifyTask,
  type EngineDeps,
} from "./core/engine.ts";
import {
  ADVISOR_TRIGGERS,
  BACKEND_KINDS,
  TASK_MODES,
  VerifyOptionsSchema,
} from "./core/schema.ts";
import {
  defaultMetricsOutPath,
  openInDefaultBrowser,
} from "./core/open-browser.ts";
import {
  renderMetricsHtml,
  renderMetricsMarkdown,
} from "./core/report-html.ts";
import {
  GateError,
  assertNotRecursiveChild,
  listTaskIds,
  readActivePointer,
  resolveRepoContext,
  resolveTaskState,
} from "./core/state.ts";

export type McpRole = "orchestrator" | "implementer";

export interface McpServerOptions {
  role?: McpRole;
  defaultCwd?: string;
  deps?: EngineDeps;
  progressIntervalMs?: number;
}

interface ProgressExtra {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      message?: string;
    };
  }) => Promise<void>;
}

const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;

const SERVER_INSTRUCTIONS: Record<McpRole, string> = {
  orchestrator:
    "Deterministic multi-model plan/review gate (tools: gate_*). Use gate_plan to scope Cargo tests and gate_verify for optional standalone verification. Use for bounded Mode 1 strong-advisor/weak-implementer contracts (gate_init, gate_check_scope, gate_ask_advisor, gate_amend, gate_takeover, gate_approve, gate_close), bounded Mode 2 2-round final code review (gate_init, gate_review_diff, or gate_prepare_review + gate_record_review for gate_only/T3 delegate_task), and telemetry/maintenance (gate_status, gate_metrics, gate_prune).",
  implementer:
    "Implementer-scoped review-gate tools (gate_status, gate_check_scope, gate_ask_advisor, gate_review_diff). Check scope before editing, consult gate_ask_advisor on structural blockers, or trigger gate_review_diff to verify and review.",
};

async function withProgressHeartbeat<T>(
  toolName: string,
  extra: ProgressExtra | undefined,
  intervalMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const progressToken = extra?._meta?.progressToken;
  const sendNotification = extra?.sendNotification;
  if (progressToken === undefined || !sendNotification || intervalMs <= 0) {
    return await fn();
  }

  const startedAt = Date.now();
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    void sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress: tick,
        message: `${toolName} running (${elapsedSec}s elapsed)...`,
      },
    }).catch(() => {
      // Best-effort heartbeat; never fail the tool call if transport ignores notifications
    });
  }, intervalMs);

  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

export interface CreatedMcpServer {
  server: McpServer;
  registeredTools: string[];
}

function asToolText(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function wrapTool<TArgs>(
  toolName: string,
  progressIntervalMs: number,
  emitHeartbeat: boolean,
  handler: (args: TArgs) => Promise<unknown> | unknown,
): (
  args: TArgs,
  extra?: ProgressExtra,
) => Promise<{ content: Array<{ type: "text"; text: string }>; isError: boolean }> {
  return async (args: TArgs, extra?: ProgressExtra) => {
    try {
      assertNotRecursiveChild();
      const run = async () => await handler(args);
      const result = emitHeartbeat
        ? await withProgressHeartbeat(toolName, extra, progressIntervalMs, run)
        : await run();
      const okFlag =
        result && typeof result === "object" && "ok" in result
          ? Boolean((result as { ok?: unknown }).ok)
          : true;
      return asToolText(result, !okFlag);
    } catch (err) {
      if (err instanceof GateError) {
        return asToolText(
          {
            ok: false,
            code: err.code,
            message: err.message,
            details: err.details,
          },
          true,
        );
      }
      return asToolText(
        {
          ok: false,
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
        true,
      );
    }
  };
}

export function createReviewGateMcpServer(
  opts?: McpServerOptions,
): CreatedMcpServer {
  const role: McpRole = opts?.role ?? "orchestrator";
  const defaultCwd = opts?.defaultCwd ?? process.cwd();
  const deps = opts?.deps;
  const progressIntervalMs =
    opts?.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;

  const server = new McpServer(
    {
      name: "review-gate",
      version: "0.1.0",
    },
    {
      instructions: SERVER_INSTRUCTIONS[role],
    },
  );
  const registeredTools: string[] = [];

  const register = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: T,
    fn: (args: z.infer<z.ZodObject<T>>) => Promise<unknown> | unknown,
    toolOpts?: { emitHeartbeat?: boolean; annotations?: ToolAnnotations },
  ) => {
    registeredTools.push(name);
    const inputSchema = z.object(shape);
    server.registerTool(
      name,
      { description, inputSchema, annotations: toolOpts?.annotations },
      async (rawArgs: unknown, extra: unknown) => {
        const parsed = inputSchema.parse(rawArgs);
        return await wrapTool(
          name,
          progressIntervalMs,
          toolOpts?.emitHeartbeat ?? false,
          fn,
        )(parsed, extra as ProgressExtra | undefined);
      },
    );
  };

  // --- Shared tools (available to both orchestrator & implementer) ---

  register(
    "gate_status",
    "Read active or specified review-gate task state, worktree pointer, and current Git scope summary.",
    {
      cwd: z.string().optional(),
      task_id: z.string().optional(),
    },
    (args) => {
      const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
      const active = readActivePointer(ctx);
      const allTasks = listTaskIds(ctx);
      if (!args.task_id && !active?.task_id) {
        return {
          ok: true,
          repo_root: ctx.repoRoot,
          git_dir: ctx.gitDir,
          active_task_id: null,
          tasks: allTasks,
        };
      }
      const state = resolveTaskState(ctx, args.task_id);
      const { currentTree, scope } = checkAuthoritativeGitScope(ctx, state, {
        nocase: deps?.nocase,
      });
      return {
        ok: true,
        repo_root: ctx.repoRoot,
        git_dir: ctx.gitDir,
        active_task_id: active?.task_id ?? null,
        current_tree: currentTree,
        scope,
        state,
        tasks: allTasks,
      };
    },
    {
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  );

  register(
    "gate_check_scope",
    "Check either a single target file path or the full working tree (git diff vs base_tree) against contract scope.",
    {
      cwd: z.string().optional(),
      task_id: z.string().optional(),
      file_path: z
        .string()
        .optional()
        .describe("If provided, checks this single file; otherwise checks all working-tree changes."),
    },
    (args) => {
      const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
      if (args.file_path) {
        const res = checkScopeForFile(ctx, args.file_path, {
          task_id: args.task_id,
          nocase: deps?.nocase,
        });
        return { ok: res.allowed, ...res };
      }
      const state = resolveTaskState(ctx, args.task_id);
      const { currentTree, scope } = checkAuthoritativeGitScope(ctx, state, {
        nocase: deps?.nocase,
      });
      return {
        ok: scope.ok,
        task_id: state.task_id,
        current_tree: currentTree,
        violations: scope.violations,
      };
    },
    {
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  );

  register(
    "gate_ask_advisor",
    "Mode 1: Consult the Strong Advisor under hard budget (max_advisor_calls) and normalized blocker stagnation detection.",
    {
      cwd: z.string().optional(),
      task_id: z.string().optional(),
      trigger_kind: z.enum(ADVISOR_TRIGGERS),
      question: z.string().min(1),
      conflict_targets: z.array(z.string()).optional(),
    },
    async (args) => {
      const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
      return await askAdvisor(
        ctx,
        {
          task_id: args.task_id,
          trigger_kind: args.trigger_kind,
          question: args.question,
          conflict_targets: args.conflict_targets,
        },
        deps,
      );
    },
    {
      emitHeartbeat: true,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
  );

  register(
    "gate_review_diff",
    "Mode 2 (unified backend): Check scope and diff, verify the same tree, and clean-slate Strong Model review (max 2 rounds).",
    {
      cwd: z.string().optional(),
      task_id: z.string().optional(),
    },
    async (args) => {
      const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
      return await reviewDiff(ctx, { task_id: args.task_id }, deps);
    },
    {
      emitHeartbeat: true,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
  );

  // --- Orchestrator-only tools (hidden from --role implementer to prevent self-approval or contract tampering) ---
  if (role === "orchestrator") {
    register(
      "gate_plan",
      "Suggest Rust checks from repository-relative files or the active task diff, or show the fixed shell contract.",
      {
        cwd: z.string().optional(), task_id: z.string().optional(),
        runner: z.enum(PLAN_RUNNERS), files: z.array(z.string().min(1)).optional(),
        concurrency: z.number().int().positive().optional(),
      },
      args => planVerification(resolveRepoContext(args.cwd ?? defaultCwd), args),
      { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
    );

    register(
      "gate_verify",
      "Verify an active task without approval or a review round. Set fresh to bypass successful result reuse.",
      { cwd: z.string().optional(), task_id: z.string().optional(), fresh: z.boolean().optional() },
      args => verifyTask(resolveRepoContext(args.cwd ?? defaultCwd), args, deps),
      { emitHeartbeat: true, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
    );

    register(
      "gate_init",
      "Initialize a review-gate task in <git-dir>/agent-gate/, snapshot base_tree, and bind worktree active_task.",
      {
        cwd: z.string().optional(),
        task_id: z.string().min(1),
        mode: z.enum(TASK_MODES),
        spec_summary: z.string().min(1),
        verify_cmd: z.string().min(1),
        ...VerifyOptionsSchema,
        non_goals: z.array(z.string()).optional(),
        allowed_files: z.array(z.string()).optional(),
        protected_tests: z.array(z.string()).optional(),
        backend: z.enum(BACKEND_KINDS).optional(),
        model: z.string().nullable().optional(),
        effort: z.string().nullable().optional(),
        timeout_sec: z.number().int().positive().max(1800).optional(),
        max_advisor_calls: z.number().int().min(1).max(3).optional(),
      },
      (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        const state = initTask(ctx, {
          task_id: args.task_id,
          mode: args.mode,
          contract: {
            spec_summary: args.spec_summary,
            verify_cmd: args.verify_cmd,
            verify_timeout_sec: args.verify_timeout_sec,
            verify_cache_sec: args.verify_cache_sec,
            non_goals: args.non_goals,
            allowed_files: args.allowed_files,
            protected_tests: args.protected_tests,
          },
          runner: {
            backend: args.backend,
            model: args.model,
            effort: args.effort,
            timeout_sec: args.timeout_sec,
          },
          max_advisor_calls: args.max_advisor_calls,
        });
        return { ok: true, state };
      },
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
    );

    register(
      "gate_amend",
      "Amend contract or runner config on an existing non-closed task without resetting round/advisor history.",
      {
        cwd: z.string().optional(),
        task_id: z.string().optional(),
        spec_summary: z.string().min(1).optional(),
        verify_cmd: z.string().min(1).optional(),
        ...VerifyOptionsSchema,
        non_goals: z.array(z.string()).optional(),
        allowed_files: z.array(z.string()).optional(),
        protected_tests: z.array(z.string()).optional(),
        backend: z.enum(BACKEND_KINDS).optional(),
        model: z.string().nullable().optional(),
        effort: z.string().nullable().optional(),
        timeout_sec: z.number().int().positive().max(1800).optional(),
      },
      (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        const contractPatch: Record<string, unknown> = {};
        if (args.spec_summary !== undefined) contractPatch.spec_summary = args.spec_summary;
        if (args.verify_timeout_sec !== undefined) contractPatch.verify_timeout_sec = args.verify_timeout_sec;
        if (args.verify_cache_sec !== undefined) contractPatch.verify_cache_sec = args.verify_cache_sec;
        if (args.verify_cmd !== undefined) contractPatch.verify_cmd = args.verify_cmd;
        if (args.non_goals !== undefined) contractPatch.non_goals = args.non_goals;
        if (args.allowed_files !== undefined) contractPatch.allowed_files = args.allowed_files;
        if (args.protected_tests !== undefined) contractPatch.protected_tests = args.protected_tests;

        const runnerPatch: Record<string, unknown> = {};
        if (args.backend !== undefined) runnerPatch.backend = args.backend;
        if (args.model !== undefined) runnerPatch.model = args.model;
        if (args.effort !== undefined) runnerPatch.effort = args.effort;
        if (args.timeout_sec !== undefined) runnerPatch.timeout_sec = args.timeout_sec;

        const state = amendTask(ctx, {
          task_id: args.task_id,
          contract: Object.keys(contractPatch).length > 0 ? contractPatch : undefined,
          runner: Object.keys(runnerPatch).length > 0 ? runnerPatch : undefined,
        });
        return { ok: true, state };
      },
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    );

    register(
      "gate_takeover",
      "Transition task to takeover_active so the Strong model can directly patch outside allowed_files.",
      {
        cwd: z.string().optional(),
        task_id: z.string().optional(),
      },
      (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        const state = takeoverTask(ctx, args.task_id);
        return { ok: true, state };
      },
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    );

    register(
      "gate_approve",
      "Mode 1: Deterministically verify verify_cmd and authoritative Git-tree scope, then mark the task approved before gate_close.",
      {
        cwd: z.string().optional(),
        task_id: z.string().optional(),
      },
      async (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        return await approveTask(ctx, { task_id: args.task_id }, deps);
      },
      {
        emitHeartbeat: true,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
    );

    register(
      "gate_close",
      "Close task, clear worktree active_task pointer, and clean up pinned refs/agent-gate/<task_id>/* refs.",
      {
        cwd: z.string().optional(),
        task_id: z.string().optional(),
      },
      (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        const res = closeTask(ctx, args.task_id);
        return { ok: true, ...res };
      },
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
    );

    register(
      "gate_prepare_review",
      "Mode 2 (gate-only / T3 delegate_task): Check scope and diff, verify the same tree, issue {round, tree_sha, nonce, prompt, schema}.",
      {
        cwd: z.string().optional(),
        task_id: z.string().optional(),
      },
      async (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        return await prepareReview(ctx, { task_id: args.task_id }, deps);
      },
      {
        emitHeartbeat: true,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
    );

    register(
      "gate_record_review",
      "Mode 2 (gate-only / T3 delegate_task): Verify tamper-binding {round, tree_sha, nonce}, validate schema + R2 partition completeness, and advance state.",
      {
        cwd: z.string().optional(),
        task_id: z.string().optional(),
        round: z.union([z.literal(1), z.literal(2)]),
        tree_sha: z.string().regex(/^[0-9a-f]{40}$/i),
        nonce: z.string().min(16),
        review: z.unknown(),
      },
      (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        return recordReview(ctx, {
          task_id: args.task_id,
          round: args.round,
          tree_sha: args.tree_sha,
          nonce: args.nonce,
          review: args.review,
        });
      },
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
    );

    register(
      "gate_metrics",
      "Summarize RCO critique-utility, approval/takeover/rollback rates, and per-backend/model metrics from metrics.jsonl. Supports format='json'|'markdown'|'html', optional out_path, and open=true to write standalone HTML to temp dir and open in default browser.",
      {
        cwd: z.string().optional(),
        recent_limit: z.number().int().min(0).max(100).optional(),
        format: z.enum(["json", "markdown", "html"]).optional(),
        out_path: z.string().optional(),
        open: z.boolean().optional(),
      },
      (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        const res = getMetrics(ctx, { recentLimit: args.recent_limit ?? 10 });
        if (args.format === "markdown") {
          const markdown = renderMetricsMarkdown(res.summary, res.recent);
          if (args.out_path) {
            fs.writeFileSync(args.out_path, `${markdown}\n`, "utf8");
          }
          return {
            ok: true,
            format: "markdown",
            out_path: args.out_path ?? null,
            markdown,
            summary: res.summary,
          };
        }
        if (args.format === "html") {
          const wantFile = Boolean(args.out_path || args.open);
          const html = renderMetricsHtml(res.summary, res.recent, {
            standalone: wantFile,
          });
          if (wantFile) {
            const outPath =
              args.out_path ?? defaultMetricsOutPath(ctx.repoRoot, "html");
            fs.writeFileSync(outPath, html, "utf8");
            const openRes = args.open
              ? openInDefaultBrowser(outPath)
              : undefined;
            return {
              ok: true,
              format: "html",
              out_path: outPath,
              opened: openRes?.opened ?? false,
              open_error: openRes?.error,
              summary: res.summary,
            };
          }
          return {
            ok: true,
            format: "html",
            html,
            summary: res.summary,
          };
        }
        return res;
      },
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    );

    register(
      "gate_prune",
      "Prune stale task files older than N days and orphaned refs/agent-gate/* across worktrees (never deletes metrics.jsonl or active task unless include_active=true).",
      {
        cwd: z.string().optional(),
        older_than_days: z.number().min(0).optional(),
        dry_run: z.boolean().optional(),
        include_active: z.boolean().optional(),
      },
      (args) => {
        const ctx = resolveRepoContext(args.cwd ?? defaultCwd);
        return pruneTasks(ctx, {
          older_than_days: args.older_than_days,
          dry_run: args.dry_run,
          include_active: args.include_active,
        });
      },
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    );
  }

  return { server, registeredTools };
}

export async function startMcpStdioServer(
  opts?: McpServerOptions,
): Promise<void> {
  assertNotRecursiveChild();
  const { server } = createReviewGateMcpServer(opts);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function parseRoleArg(argv: string[]): McpServerOptions {
  let role: McpRole = "orchestrator";
  let defaultCwd = process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--role" && argv[i + 1]) {
      const next = argv[++i];
      if (next !== "orchestrator" && next !== "implementer") {
        throw new Error(`Invalid --role "${next}": expected orchestrator|implementer`);
      }
      role = next;
    } else if (arg === "--cwd" && argv[i + 1]) {
      defaultCwd = argv[++i]!;
    }
  }
  return { role, defaultCwd };
}

const isDirectEntry =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  startMcpStdioServer(parseRoleArg(process.argv.slice(2))).catch((err) => {
    process.stderr.write(
      `review-gate MCP fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
