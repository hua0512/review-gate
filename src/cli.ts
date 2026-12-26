#!/usr/bin/env node
import { queueStatus, runCargo } from "../skills/cargo-fast-feedback/scripts/queue.mjs";
import fs from "node:fs";
import { PLAN_RUNNERS, planVerification } from "./core/verification.ts";
import { parseArgs } from "node:util";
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
} from "./core/engine.ts";
import {
  installPiExtension,
  installSharedSkills,
} from "./core/install-skills.ts";
import {
  defaultMetricsOutPath,
  openInDefaultBrowser,
} from "./core/open-browser.ts";
import {
  renderMetricsHtml,
  renderMetricsMarkdown,
  type MetricsOutputFormat,
} from "./core/report-html.ts";
import {
  ADVISOR_TRIGGERS,
  BACKEND_KINDS,
  TASK_MODES,
  type AdvisorTriggerKind,
  type BackendKind,
  type TaskMode,
} from "./core/schema.ts";
import {
  GateError,
  assertNotRecursiveChild,
  listTaskIds,
  readActivePointer,
  resolveRepoContext,
  resolveTaskState,
} from "./core/state.ts";
import { startMcpStdioServer, type McpRole } from "./mcp.ts";

function printJson(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function printHelp(): void {
  process.stdout.write(`review-gate — Deterministic Cross-Agent Boundary & Review Gate

Usage:
  review-gate <command> [options]

Verification options for init/amend: --verify-timeout SECONDS (default 120), --verify-cache SECONDS (default 0, max 3600)

Commands:
  init            Create task, snapshot base_tree, bind worktree active_task
  cargo           Run Cargo with automatic local scheduling (cargo check -p NAME)
  queue           Show local Cargo reservations and waiters
  plan            Suggest focused checks (--runner cargo|nextest|shell [--file PATH ...] [--concurrency N])
  verify          Check scope and run the fixed command without reviewing (--fresh ignores a receipt)
  amend           Update contract/runner on an active task
  takeover        Transition task to takeover_active (lifts implementer scope lock)
  approve         Mode 1: Verify contract (verify_cmd + Git scope) and mark approved
  close           Close task, clear active_task, prune refs/agent-gate/<id>/*
  status          Show active/specified task state & current Git scope check
  check-scope     Check --file <path> or --git working tree against contract
  hook-pre-tool-use  Optional Claude/Codex PreToolUse hook adapter (reads stdin JSON)
  advisor         Mode 1: Consult Strong Advisor under budget & stagnation cap
  review          Mode 2: Check scope + diff, then verify_cmd + backend Strong Review
  prepare         Mode 2 (gate-only): Prepare locked review prompt + {round, tree_sha, nonce}
  record          Mode 2 (gate-only): Validate & record external reviewer JSON verdict
  metrics         Summarize RCO telemetry (--format json|markdown|html [--out <file>] [--open])
  prune           Clean old task files and orphaned refs/agent-gate/* (preserves metrics.jsonl)
  install-skills  Install shared skills into ~/.agents/skills + link Claude & Pi (--with-pi-extension)
  install-pi      Install Pi extension shim into ~/.pi/agent/extensions/review-gate.ts
  mcp             Run MCP stdio server (--role orchestrator|implementer)
`);
}

function readReviewInput(reviewFile: string): unknown {
  const raw =
    reviewFile === "-"
      ? fs.readFileSync(0, "utf8")
      : fs.readFileSync(reviewFile, "utf8");
  return JSON.parse(raw) as unknown;
}

function assertEnum<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  flag: string,
): T {
  if (!value || !(allowed as readonly string[]).includes(value)) {
    throw new GateError(
      "INVALID_ARGS",
      `Missing or invalid ${flag}: expected one of ${allowed.join(", ")}`,
    );
  }
  return value as T;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "-h" || command === "--help" || command === "help") {
    printHelp();
    process.exit(0);
  }

  if (command === "queue") {
    printJson(await queueStatus());
    return;
  }
  if (command === "cargo") {
    assertNotRecursiveChild();
    try {
      process.exitCode = await runCargo(rest);
    } catch (error) {
      if (!(error instanceof Error && "exitCode" in error && error.exitCode === 75)) throw error;
      console.error(error.message);
      process.exitCode = 75;
    }
    return;
  }
  if (command === "mcp") {
    const parsed = parseArgs({
      args: rest,
      options: {
        role: { type: "string", default: "orchestrator" },
        cwd: { type: "string" },
      },
      strict: true,
    });
    const role = assertEnum<McpRole>(
      parsed.values.role,
      ["orchestrator", "implementer"],
      "--role",
    );
    await startMcpStdioServer({
      role,
      defaultCwd: parsed.values.cwd ?? process.cwd(),
    });
    return;
  }

  assertNotRecursiveChild();

  if (command === "install-skills") {
    const parsed = parseArgs({
      args: rest,
      options: {
        home: { type: "string" },
        force: { type: "boolean", default: false },
        "with-pi-extension": { type: "boolean", default: false },
      },
      strict: true,
    });
    const res = installSharedSkills({
      homeDir: parsed.values.home,
      force: parsed.values.force,
    });
    const piExtension = parsed.values["with-pi-extension"]
      ? installPiExtension({ homeDir: parsed.values.home })
      : undefined;
    printJson({ ok: true, ...res, piExtension });
    return;
  }

  if (command === "install-pi") {
    const parsed = parseArgs({
      args: rest,
      options: {
        home: { type: "string" },
      },
      strict: true,
    });
    const res = installPiExtension({ homeDir: parsed.values.home });
    printJson({ ok: true, ...res });
    return;
  }

  if (command === "plan") {
    const { values } = parseArgs({ args: rest, options: {
      cwd: { type: "string" }, "task-id": { type: "string" },
      runner: { type: "string" }, file: { type: "string", multiple: true },
      concurrency: { type: "string" },
    } });
    const result = planVerification(resolveRepoContext(values.cwd), {
      runner: assertEnum(values.runner, PLAN_RUNNERS, "--runner"),
      task_id: values["task-id"], files: values.file,
      concurrency: values.concurrency === undefined ? 1 : Number(values.concurrency),
    });
    printJson(result);
    if (!result.ok) process.exitCode = 2;
    return;
  }

  if (command === "verify") {
    const { values } = parseArgs({ args: rest, options: {
      cwd: { type: "string" }, "task-id": { type: "string" }, fresh: { type: "boolean" },
    } });
    const result = await verifyTask(resolveRepoContext(values.cwd), {
      task_id: values["task-id"], fresh: values.fresh,
    });
    printJson(result);
    if (!result.ok) process.exitCode = 2;
    return;
  }

  if (command === "init") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
        mode: { type: "string" },
        spec: { type: "string" },
        verify: { type: "string" },
        "verify-timeout": { type: "string" },
        "verify-cache": { type: "string" },
        "non-goal": { type: "string", multiple: true },
        allow: { type: "string", multiple: true },
        "protect-test": { type: "string", multiple: true },
        backend: { type: "string", default: "gate_only" },
        model: { type: "string" },
        effort: { type: "string" },
        timeout: { type: "string" },
        "max-advisor": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const taskId = parsed.values["task-id"];
    const spec = parsed.values.spec;
    const verify = parsed.values.verify;
    if (!taskId || !spec || !verify) {
      throw new GateError(
        "INVALID_ARGS",
        "init requires --task-id, --mode, --spec, and --verify.",
      );
    }
    const mode = assertEnum<TaskMode>(parsed.values.mode, TASK_MODES, "--mode");
    const backend = assertEnum<BackendKind>(
      parsed.values.backend,
      BACKEND_KINDS,
      "--backend",
    );
    const state = initTask(ctx, {
      task_id: taskId,
      mode,
      contract: {
        spec_summary: spec,
        verify_cmd: verify,
        verify_timeout_sec: parsed.values["verify-timeout"] === undefined ? undefined : Number(parsed.values["verify-timeout"]),
        verify_cache_sec: parsed.values["verify-cache"] === undefined ? undefined : Number(parsed.values["verify-cache"]),
        non_goals: parsed.values["non-goal"] ?? [],
        allowed_files: parsed.values.allow ?? [],
        protected_tests: parsed.values["protect-test"] ?? [],
      },
      runner: {
        backend,
        model: parsed.values.model ?? null,
        effort: parsed.values.effort ?? null,
        timeout_sec: parsed.values.timeout
          ? Number.parseInt(parsed.values.timeout, 10)
          : 300,
      },
      max_advisor_calls: parsed.values["max-advisor"]
        ? Number.parseInt(parsed.values["max-advisor"], 10)
        : 2,
    });
    printJson({ ok: true, state });
    return;
  }

  if (command === "amend") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
        spec: { type: "string" },
        verify: { type: "string" },
        "verify-timeout": { type: "string" },
        "verify-cache": { type: "string" },
        "non-goal": { type: "string", multiple: true },
        allow: { type: "string", multiple: true },
        "protect-test": { type: "string", multiple: true },
        backend: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        timeout: { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const contractPatch: Record<string, unknown> = {};
    if (parsed.values.spec !== undefined) contractPatch.spec_summary = parsed.values.spec;
    if (parsed.values["verify-timeout"] !== undefined) contractPatch.verify_timeout_sec = Number(parsed.values["verify-timeout"]);
    if (parsed.values["verify-cache"] !== undefined) contractPatch.verify_cache_sec = Number(parsed.values["verify-cache"]);
    if (parsed.values.verify !== undefined) contractPatch.verify_cmd = parsed.values.verify;
    if (parsed.values["non-goal"] !== undefined) contractPatch.non_goals = parsed.values["non-goal"];
    if (parsed.values.allow !== undefined) contractPatch.allowed_files = parsed.values.allow;
    if (parsed.values["protect-test"] !== undefined) contractPatch.protected_tests = parsed.values["protect-test"];

    const runnerPatch: Record<string, unknown> = {};
    if (parsed.values.backend !== undefined) {
      runnerPatch.backend = assertEnum<BackendKind>(
        parsed.values.backend,
        BACKEND_KINDS,
        "--backend",
      );
    }
    if (parsed.values.model !== undefined) runnerPatch.model = parsed.values.model;
    if (parsed.values.effort !== undefined) runnerPatch.effort = parsed.values.effort;
    if (parsed.values.timeout !== undefined) {
      runnerPatch.timeout_sec = Number.parseInt(parsed.values.timeout, 10);
    }

    const state = amendTask(ctx, {
      task_id: parsed.values["task-id"],
      contract: Object.keys(contractPatch).length > 0 ? contractPatch : undefined,
      runner: Object.keys(runnerPatch).length > 0 ? runnerPatch : undefined,
    });
    printJson({ ok: true, state });
    return;
  }

  if (command === "takeover") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const state = takeoverTask(ctx, parsed.values["task-id"]);
    printJson({ ok: true, state });
    return;
  }

  if (command === "approve") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const res = await approveTask(ctx, { task_id: parsed.values["task-id"] });
    printJson(res);
    process.exitCode = res.ok ? 0 : 2;
    return;
  }

  if (command === "close") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const res = closeTask(ctx, parsed.values["task-id"]);
    printJson({ ok: true, ...res });
    return;
  }

  if (command === "status") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const active = readActivePointer(ctx);
    const tasks = listTaskIds(ctx);
    if (!parsed.values["task-id"] && !active?.task_id) {
      printJson({
        ok: true,
        repo_root: ctx.repoRoot,
        git_dir: ctx.gitDir,
        active_task_id: null,
        tasks,
      });
      return;
    }
    const state = resolveTaskState(ctx, parsed.values["task-id"]);
    const { currentTree, scope } = checkAuthoritativeGitScope(ctx, state);
    printJson({
      ok: true,
      repo_root: ctx.repoRoot,
      git_dir: ctx.gitDir,
      active_task_id: active?.task_id ?? null,
      current_tree: currentTree,
      scope,
      state,
      tasks,
    });
    return;
  }

  if (command === "check-scope") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
        file: { type: "string" },
        git: { type: "boolean", default: false },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    if (parsed.values.file) {
      const res = checkScopeForFile(ctx, parsed.values.file, {
        task_id: parsed.values["task-id"],
      });
      printJson({ ok: res.allowed, ...res });
      process.exitCode = res.allowed ? 0 : 2;
      return;
    }
    const state = resolveTaskState(ctx, parsed.values["task-id"]);
    const { currentTree, scope } = checkAuthoritativeGitScope(ctx, state);
    printJson({
      ok: scope.ok,
      task_id: state.task_id,
      current_tree: currentTree,
      violations: scope.violations,
    });
    process.exitCode = scope.ok ? 0 : 2;
    return;
  }

  if (command === "hook-pre-tool-use") {
    const parsed = parseArgs({
      args: rest,
      options: {
        client: { type: "string", default: "claude" },
      },
      strict: true,
    });
    const client = assertEnum<"claude" | "codex">(
      parsed.values.client,
      ["claude", "codex"],
      "--client",
    );

    let payload: Record<string, unknown> = {};
    try {
      const rawStdin = fs.readFileSync(0, "utf8").trim();
      if (rawStdin) {
        payload = JSON.parse(rawStdin) as Record<string, unknown>;
      }
    } catch {
      // Malformed or empty hook payload — fail open so unrelated commands are not broken
      process.exit(0);
    }

    const toolInput =
      payload.tool_input && typeof payload.tool_input === "object"
        ? (payload.tool_input as Record<string, unknown>)
        : {};
    const targetFile =
      (typeof toolInput.file_path === "string" && toolInput.file_path) ||
      (typeof toolInput.path === "string" && toolInput.path) ||
      (typeof toolInput.filePath === "string" && toolInput.filePath) ||
      null;

    if (!targetFile) {
      process.exit(0);
    }

    const hookCwd =
      typeof payload.cwd === "string" && payload.cwd.trim()
        ? payload.cwd
        : process.cwd();

    let res: ReturnType<typeof checkScopeForFile>;
    try {
      const ctx = resolveRepoContext(hookCwd);
      res = checkScopeForFile(ctx, targetFile);
    } catch {
      // Not inside a git repo — do not interfere
      process.exit(0);
    }

    if (res.allowed) {
      process.exit(0);
    }

    const reason = `review-gate scope block (task=${res.task_id ?? "unknown"}): ${res.reason}`;
    if (client === "codex") {
      printJson({ decision: "block", reason });
      process.exit(0);
    }
    process.stderr.write(`${reason}\n`);
    process.exit(2);
  }

  if (command === "advisor") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
        trigger: { type: "string" },
        question: { type: "string" },
        conflict: { type: "string", multiple: true },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const trigger = assertEnum<AdvisorTriggerKind>(
      parsed.values.trigger,
      ADVISOR_TRIGGERS,
      "--trigger",
    );
    if (!parsed.values.question) {
      throw new GateError("INVALID_ARGS", "advisor requires --question.");
    }
    const res = await askAdvisor(ctx, {
      task_id: parsed.values["task-id"],
      trigger_kind: trigger,
      question: parsed.values.question,
      conflict_targets: parsed.values.conflict,
    });
    printJson(res);
    process.exitCode = res.ok ? 0 : 2;
    return;
  }

  if (command === "review") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const res = await reviewDiff(ctx, { task_id: parsed.values["task-id"] });
    printJson(res);
    process.exitCode = res.ok ? 0 : 2;
    return;
  }

  if (command === "prepare") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const res = await prepareReview(ctx, { task_id: parsed.values["task-id"] });
    printJson(res);
    process.exitCode = res.ok ? 0 : 2;
    return;
  }

  if (command === "record") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "task-id": { type: "string" },
        round: { type: "string" },
        tree: { type: "string" },
        nonce: { type: "string" },
        "review-file": { type: "string" },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const roundNum = Number.parseInt(parsed.values.round ?? "", 10);
    if (roundNum !== 1 && roundNum !== 2) {
      throw new GateError("INVALID_ARGS", "record requires --round 1 or 2.");
    }
    if (!parsed.values.tree || !parsed.values.nonce || !parsed.values["review-file"]) {
      throw new GateError(
        "INVALID_ARGS",
        "record requires --tree, --nonce, and --review-file (<path> or -).",
      );
    }
    const review = readReviewInput(parsed.values["review-file"]);
    const res = recordReview(ctx, {
      task_id: parsed.values["task-id"],
      round: roundNum,
      tree_sha: parsed.values.tree,
      nonce: parsed.values.nonce,
      review,
    });
    printJson(res);
    process.exitCode = res.ok ? 0 : 2;
    return;
  }

  if (command === "metrics") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        recent: { type: "string", default: "10" },
        format: { type: "string", default: "json" },
        out: { type: "string" },
        open: { type: "boolean", default: false },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const limit = Number.parseInt(parsed.values.recent ?? "10", 10);
    const format = assertEnum<MetricsOutputFormat>(
      parsed.values.format,
      ["json", "markdown", "html"],
      "--format",
    );
    const res = getMetrics(ctx, {
      recentLimit: Number.isFinite(limit) && limit >= 0 ? limit : 10,
    });

    if (format === "markdown") {
      const md = renderMetricsMarkdown(res.summary, res.recent);
      if (parsed.values.out) {
        fs.writeFileSync(parsed.values.out, `${md}\n`, "utf8");
        printJson({ ok: true, format, out: parsed.values.out });
      } else {
        process.stdout.write(`${md}\n`);
      }
      return;
    }

    if (format === "html") {
      const wantFile = Boolean(parsed.values.out || parsed.values.open);
      const html = renderMetricsHtml(res.summary, res.recent, {
        standalone: wantFile,
      });
      if (wantFile) {
        const outPath =
          parsed.values.out ?? defaultMetricsOutPath(ctx.repoRoot, "html");
        fs.writeFileSync(outPath, html, "utf8");
        const openRes = parsed.values.open
          ? openInDefaultBrowser(outPath)
          : undefined;
        printJson({
          ok: true,
          format,
          out: outPath,
          opened: openRes?.opened ?? false,
          open_error: openRes?.error,
        });
      } else {
        process.stdout.write(html);
      }
      return;
    }

    if (parsed.values.out) {
      fs.writeFileSync(
        parsed.values.out,
        `${JSON.stringify(res, null, 2)}\n`,
        "utf8",
      );
      printJson({ ok: true, format, out: parsed.values.out });
      return;
    }

    printJson(res);
    return;
  }

  if (command === "prune") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cwd: { type: "string" },
        "older-than-days": { type: "string", default: "7" },
        "dry-run": { type: "boolean", default: false },
        "include-active": { type: "boolean", default: false },
      },
      strict: true,
    });
    const ctx = resolveRepoContext(parsed.values.cwd);
    const days = Number.parseFloat(parsed.values["older-than-days"] ?? "7");
    const res = pruneTasks(ctx, {
      older_than_days: days,
      dry_run: parsed.values["dry-run"],
      include_active: parsed.values["include-active"],
    });
    printJson(res);
    return;
  }

  throw new GateError("UNKNOWN_COMMAND", `Unknown command "${command}". Run with --help.`);
}

main().catch((err) => {
  if (err instanceof GateError) {
    printJson({
      ok: false,
      code: err.code,
      message: err.message,
      details: err.details,
    });
    process.exit(2);
  }
  printJson({
    ok: false,
    code: "INTERNAL_ERROR",
    message: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
