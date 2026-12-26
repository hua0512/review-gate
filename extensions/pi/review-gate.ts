import fs from "node:fs";
import { PLAN_RUNNERS, planVerification } from "../../src/core/verification.ts";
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
} from "../../src/core/engine.ts";
import {
  ADVISOR_TRIGGERS,
  BACKEND_KINDS,
  TASK_MODES,
  type AdvisorTriggerKind,
  type BackendKind,
  type TaskMode,
} from "../../src/core/schema.ts";
import {
  defaultMetricsOutPath,
  openInDefaultBrowser,
} from "../../src/core/open-browser.ts";
import {
  renderMetricsHtml,
  renderMetricsMarkdown,
} from "../../src/core/report-html.ts";
import {
  GateError,
  assertNotRecursiveChild,
  listTaskIds,
  readActivePointer,
  resolveRepoContext,
  resolveTaskState,
} from "../../src/core/state.ts";

/**
 * Minimal structural typing compatible with Pi's ExtensionAPI
 * (`@earendil-works/pi-coding-agent` / `@mariozechner/pi-coding-agent`)
 * without requiring Pi packages in review-gate's own dependencies.
 */
export interface PiUiContext {
  select?: (
    prompt: string,
    choices: string[],
  ) => Promise<string | undefined>;
  setStatus?: (key: string, text: string | undefined) => void;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

export interface PiEventContext {
  cwd?: string;
  hasUI?: boolean;
  ui?: PiUiContext;
}

export interface PiToolCallEvent {
  toolName: string;
  input: Record<string, unknown>;
}

export interface PiToolCallDecision {
  block?: boolean;
  reason?: string;
}

export interface PiToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    id: string,
    params: Record<string, unknown>,
    ctx?: PiEventContext,
  ) => Promise<PiToolResult>;
}

export interface PiExtensionAPI {
  on: (
    eventName: string,
    handler: (
      event: PiToolCallEvent,
      ctx?: PiEventContext,
    ) => Promise<PiToolCallDecision | undefined> | PiToolCallDecision | undefined,
  ) => void;
  registerTool: (tool: PiToolDefinition) => void;
}

function asTextResult(payload: unknown, isError = false): PiToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function updateUiStatus(cwd: string, ctx?: PiEventContext): void {
  if (!ctx?.ui?.setStatus) return;
  try {
    const repo = resolveRepoContext(cwd);
    const active = readActivePointer(repo);
    if (!active?.task_id) {
      ctx.ui.setStatus("review-gate", undefined);
      return;
    }
    const state = resolveTaskState(repo, active.task_id);
    if (state.mode === "advisor_impl") {
      ctx.ui.setStatus(
        "review-gate",
        `[Gate:M1 ${state.status} | Adv ${state.mode1.advisor_calls}/${state.mode1.max_advisor_calls}]`,
      );
    } else {
      ctx.ui.setStatus(
        "review-gate",
        `[Gate:M2 ${state.status} | R${state.mode2.review_round}/${state.mode2.max_review_rounds}]`,
      );
    }
  } catch {
    // Not in a git repo or no gate active — clear silently
    ctx.ui.setStatus("review-gate", undefined);
  }
}

function extractTargetFilePath(input: Record<string, unknown>): string | null {
  for (const key of ["path", "file_path", "filePath", "target", "filename"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return null;
}

export function createPiReviewGateExtension(deps?: EngineDeps) {
  return function reviewGateExtension(pi: PiExtensionAPI): void {
    // 1. Fast-fail Mode 1 file-path scope guard on write/edit tool calls
    pi.on("tool_call", async (event, ctx) => {
      const tool = event.toolName.toLowerCase();
      if (tool !== "write" && tool !== "edit") {
        return undefined;
      }

      const targetPath = extractTargetFilePath(event.input ?? {});
      if (!targetPath) return undefined;

      const cwd = ctx?.cwd ?? process.cwd();
      let check: ReturnType<typeof checkScopeForFile>;
      try {
        const repo = resolveRepoContext(cwd);
        check = checkScopeForFile(repo, targetPath, { nocase: deps?.nocase });
      } catch {
        // Not inside a git repo — do not interfere
        return undefined;
      }

      updateUiStatus(cwd, ctx);

      if (check.allowed) {
        return undefined;
      }

      const violationDetail = `${check.reason} (task=${check.task_id ?? "unknown"})`;

      // Headless / non-interactive: hard-block deterministically
      if (!ctx?.hasUI || !ctx.ui?.select) {
        return {
          block: true,
          reason: `review-gate scope block: ${violationDetail}`,
        };
      }

      const choice = await ctx.ui.select(
        `review-gate scope violation on "${targetPath}": ${violationDetail}`,
        ["Block (Recommended)", "Allow once"],
      );
      if (choice === "Allow once") {
        return undefined;
      }
      return {
        block: true,
        reason: `Blocked by user via review-gate: ${violationDetail}`,
      };
    });

    // 2. Native Pi tool registrations (no external MCP subprocess required)
    const wrap =
      (
        fn: (
          params: Record<string, unknown>,
          cwd: string,
        ) => Promise<unknown> | unknown,
      ) =>
      async (
        _id: string,
        params: Record<string, unknown>,
        ctx?: PiEventContext,
      ): Promise<PiToolResult> => {
        const cwd =
          typeof params.cwd === "string" && params.cwd.trim()
            ? params.cwd
            : (ctx?.cwd ?? process.cwd());
        try {
          assertNotRecursiveChild();
          const result = await fn(params, cwd);
          updateUiStatus(cwd, ctx);
          const okFlag =
            result && typeof result === "object" && "ok" in result
              ? Boolean((result as { ok?: unknown }).ok)
              : true;
          return asTextResult(result, !okFlag);
        } catch (err) {
          if (err instanceof GateError) {
            return asTextResult(
              {
                ok: false,
                code: err.code,
                message: err.message,
                details: err.details,
              },
              true,
            );
          }
          return asTextResult(
            {
              ok: false,
              code: "INTERNAL_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
            true,
          );
        }
      };

    pi.registerTool({
      name: "gate_status",
      label: "Review Gate Status",
      description:
        "Inspect active review-gate task state, worktree pointer, and Git scope status.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        const active = readActivePointer(repo);
        const tasks = listTaskIds(repo);
        const taskId =
          typeof params.task_id === "string" ? params.task_id : undefined;
        if (!taskId && !active?.task_id) {
          return {
            ok: true,
            repo_root: repo.repoRoot,
            active_task_id: null,
            tasks,
          };
        }
        const state = resolveTaskState(repo, taskId);
        const { currentTree, scope } = checkAuthoritativeGitScope(repo, state, {
          nocase: deps?.nocase,
        });
        return {
          ok: true,
          repo_root: repo.repoRoot,
          active_task_id: active?.task_id ?? null,
          current_tree: currentTree,
          scope,
          state,
          tasks,
        };
      }),
    });

    pi.registerTool({
      name: "gate_plan",
      label: "Review Gate Plan",
      description: "Suggest Cargo checks or show the fixed shell verification command.",
      parameters: {
        type: "object", required: ["runner"],
        properties: {
          cwd: { type: "string" }, task_id: { type: "string" },
          runner: { type: "string", enum: [...PLAN_RUNNERS] },
          files: { type: "array", items: { type: "string" } },
          concurrency: { type: "integer", minimum: 1 },
        },
      },
      execute: wrap((params, cwd) => planVerification(resolveRepoContext(cwd), {
        runner: params.runner as typeof PLAN_RUNNERS[number],
        task_id: params.task_id as string | undefined,
        files: params.files as string[] | undefined,
        concurrency: params.concurrency as number | undefined,
      })),
    });

    pi.registerTool({
      name: "gate_verify",
      label: "Review Gate Verify",
      description: "Run the contracted check without approving or consuming a review round.",
      parameters: {
        type: "object", properties: {
          cwd: { type: "string" }, task_id: { type: "string" }, fresh: { type: "boolean" },
        },
      },
      execute: wrap((params, cwd) => verifyTask(resolveRepoContext(cwd), {
        task_id: params.task_id as string | undefined, fresh: params.fresh === true,
      }, deps)),
    });

    pi.registerTool({
      name: "gate_init",
      label: "Review Gate Init",
      description:
        "Initialize a Mode 1 (advisor_impl) or Mode 2 (final_review) task and snapshot base_tree.",
      parameters: {
        type: "object",
        required: ["task_id", "mode", "spec_summary", "verify_cmd"],
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
          mode: { type: "string", enum: [...TASK_MODES] },
          spec_summary: { type: "string" },
          verify_cmd: { type: "string" },
          verify_timeout_sec: { type: "integer", minimum: 1, maximum: 86400 },
          verify_cache_sec: { type: "integer", minimum: 0, maximum: 3600 },
          non_goals: { type: "array", items: { type: "string" } },
          allowed_files: { type: "array", items: { type: "string" } },
          protected_tests: { type: "array", items: { type: "string" } },
          backend: { type: "string", enum: [...BACKEND_KINDS] },
          model: { type: "string" },
          effort: { type: "string" },
          timeout_sec: { type: "number" },
          max_advisor_calls: { type: "number" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        const state = initTask(repo, {
          task_id: String(params.task_id),
          mode: params.mode as TaskMode,
          contract: {
            spec_summary: String(params.spec_summary),
            verify_cmd: String(params.verify_cmd),
            verify_timeout_sec: params.verify_timeout_sec as number | undefined,
            verify_cache_sec: params.verify_cache_sec as number | undefined,
            non_goals: (params.non_goals as string[] | undefined) ?? [],
            allowed_files: (params.allowed_files as string[] | undefined) ?? [],
            protected_tests:
              (params.protected_tests as string[] | undefined) ?? [],
          },
          runner: {
            backend: (params.backend as BackendKind | undefined) ?? "gate_only",
            model: typeof params.model === "string" ? params.model : null,
            effort: typeof params.effort === "string" ? params.effort : null,
            timeout_sec:
              typeof params.timeout_sec === "number" ? params.timeout_sec : 300,
          },
          max_advisor_calls:
            typeof params.max_advisor_calls === "number"
              ? params.max_advisor_calls
              : 2,
        });
        return { ok: true, state };
      }),
    });

    pi.registerTool({
      name: "gate_check_scope",
      label: "Review Gate Scope Check",
      description:
        "Verify a single file path or full working-tree git diff against the active contract.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
          file_path: { type: "string" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        const taskId =
          typeof params.task_id === "string" ? params.task_id : undefined;
        if (typeof params.file_path === "string" && params.file_path) {
          const res = checkScopeForFile(repo, params.file_path, {
            task_id: taskId,
            nocase: deps?.nocase,
          });
          return { ok: res.allowed, ...res };
        }
        const state = resolveTaskState(repo, taskId);
        const { currentTree, scope } = checkAuthoritativeGitScope(repo, state, {
          nocase: deps?.nocase,
        });
        return {
          ok: scope.ok,
          task_id: state.task_id,
          current_tree: currentTree,
          violations: scope.violations,
        };
      }),
    });

    pi.registerTool({
      name: "gate_ask_advisor",
      label: "Review Gate Advisor",
      description:
        "Mode 1: Consult Strong Advisor under hard budget and stagnation detection.",
      parameters: {
        type: "object",
        required: ["trigger_kind", "question"],
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
          trigger_kind: { type: "string", enum: [...ADVISOR_TRIGGERS] },
          question: { type: "string" },
          conflict_targets: { type: "array", items: { type: "string" } },
        },
      },
      execute: wrap(async (params, cwd) => {
        const repo = resolveRepoContext(cwd);
        return await askAdvisor(
          repo,
          {
            task_id:
              typeof params.task_id === "string" ? params.task_id : undefined,
            trigger_kind: params.trigger_kind as AdvisorTriggerKind,
            question: String(params.question),
            conflict_targets: params.conflict_targets as string[] | undefined,
          },
          deps,
        );
      }),
    });

    pi.registerTool({
      name: "gate_review_diff",
      label: "Review Gate Diff Review",
      description:
        "Mode 2: Check scope and diff, verify the same tree, and clean-slate Strong Model review (max 2 rounds).",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
        },
      },
      execute: wrap(async (params, cwd) => {
        const repo = resolveRepoContext(cwd);
        return await reviewDiff(
          repo,
          {
            task_id:
              typeof params.task_id === "string" ? params.task_id : undefined,
          },
          deps,
        );
      }),
    });

    pi.registerTool({
      name: "gate_prepare_review",
      label: "Review Gate Prepare",
      description:
        "Mode 2 (gate-only): Prepare locked review prompt + {round, tree_sha, nonce}.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
        },
      },
      execute: wrap(async (params, cwd) => {
        const repo = resolveRepoContext(cwd);
        return await prepareReview(
          repo,
          {
            task_id:
              typeof params.task_id === "string" ? params.task_id : undefined,
          },
          deps,
        );
      }),
    });

    pi.registerTool({
      name: "gate_record_review",
      label: "Review Gate Record",
      description:
        "Mode 2 (gate-only): Validate tamper-binding token and record external reviewer JSON verdict.",
      parameters: {
        type: "object",
        required: ["round", "tree_sha", "nonce", "review"],
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
          round: { type: "number", enum: [1, 2] },
          tree_sha: { type: "string" },
          nonce: { type: "string" },
          review: { type: "object" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        return recordReview(repo, {
          task_id:
            typeof params.task_id === "string" ? params.task_id : undefined,
          round: params.round as 1 | 2,
          tree_sha: String(params.tree_sha),
          nonce: String(params.nonce),
          review: params.review,
        });
      }),
    });

    pi.registerTool({
      name: "gate_amend",
      label: "Review Gate Amend",
      description: "Amend contract or runner settings on an active task.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
          contract: { type: "object" },
          runner: { type: "object" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        const state = amendTask(repo, {
          task_id:
            typeof params.task_id === "string" ? params.task_id : undefined,
          contract: params.contract as Record<string, unknown> | undefined,
          runner: params.runner as Record<string, unknown> | undefined,
        });
        return { ok: true, state };
      }),
    });

    pi.registerTool({
      name: "gate_takeover",
      label: "Review Gate Takeover",
      description:
        "Transition task to takeover_active so the Strong model can directly patch outside allowed_files.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        const state = takeoverTask(
          repo,
          typeof params.task_id === "string" ? params.task_id : undefined,
        );
        return { ok: true, state };
      }),
    });

    pi.registerTool({
      name: "gate_approve",
      label: "Review Gate Approve",
      description:
        "Mode 1: Run verify_cmd + authoritative Git-tree scope check and mark task approved before gate_close.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
        },
      },
      execute: wrap(async (params, cwd) => {
        const repo = resolveRepoContext(cwd);
        return await approveTask(
          repo,
          {
            task_id:
              typeof params.task_id === "string" ? params.task_id : undefined,
          },
          deps,
        );
      }),
    });

    pi.registerTool({
      name: "gate_close",
      label: "Review Gate Close",
      description:
        "Close task, append telemetry to metrics.jsonl, clear worktree active pointer, and prune pinned refs/agent-gate/<task_id>/*.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          task_id: { type: "string" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        const res = closeTask(
          repo,
          typeof params.task_id === "string" ? params.task_id : undefined,
        );
        return { ok: true, ...res };
      }),
    });

    pi.registerTool({
      name: "gate_metrics",
      label: "Review Gate Metrics",
      description:
        "Summarize RCO critique-utility, approval/takeover/rollback rates, and per-backend/model stats (format: json|markdown|html, optional out_path, open=true to launch default browser).",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          recent_limit: { type: "number" },
          format: { type: "string", enum: ["json", "markdown", "html"] },
          out_path: { type: "string" },
          open: { type: "boolean" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        const limit =
          typeof params.recent_limit === "number" ? params.recent_limit : 10;
        const outPathArg =
          typeof params.out_path === "string" && params.out_path.trim()
            ? params.out_path
            : undefined;
        const shouldOpen = Boolean(params.open);
        const res = getMetrics(repo, { recentLimit: limit });
        if (params.format === "markdown") {
          const markdown = renderMetricsMarkdown(res.summary, res.recent);
          if (outPathArg) {
            fs.writeFileSync(outPathArg, `${markdown}\n`, "utf8");
          }
          return {
            ok: true,
            format: "markdown",
            out_path: outPathArg ?? null,
            markdown,
            summary: res.summary,
          };
        }
        if (params.format === "html") {
          const wantFile = Boolean(outPathArg || shouldOpen);
          const html = renderMetricsHtml(res.summary, res.recent, {
            standalone: wantFile,
          });
          if (wantFile) {
            const outPath =
              outPathArg ?? defaultMetricsOutPath(repo.repoRoot, "html");
            fs.writeFileSync(outPath, html, "utf8");
            const openRes = shouldOpen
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
      }),
    });

    pi.registerTool({
      name: "gate_prune",
      label: "Review Gate Prune",
      description:
        "Prune stale task files and orphaned refs/agent-gate/* while preserving metrics.jsonl.",
      parameters: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          older_than_days: { type: "number" },
          dry_run: { type: "boolean" },
          include_active: { type: "boolean" },
        },
      },
      execute: wrap((params, cwd) => {
        const repo = resolveRepoContext(cwd);
        return pruneTasks(repo, {
          older_than_days:
            typeof params.older_than_days === "number"
              ? params.older_than_days
              : 7,
          dry_run: Boolean(params.dry_run),
          include_active: Boolean(params.include_active),
        });
      }),
    });
  };
}

export default createPiReviewGateExtension();
