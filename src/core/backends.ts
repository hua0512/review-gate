import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunnerConfig } from "./schema.ts";
import { GateError } from "./state.ts";
import { killProcessTree, truncateHeadTail } from "./verify.ts";

export interface ResolvedExecutable {
  command: string;
  prefixArgs: string[];
  resolvedPath?: string;
}

export interface BackendRunRequest {
  repoRoot: string;
  runner: RunnerConfig;
  prompt: string;
  jsonSchema: Record<string, unknown>;
}

export interface BackendExecutor {
  runStructured(req: BackendRunRequest): Promise<unknown>;
}

const DEFAULT_MCP_NAMES_TTL_MS = 60_000;

const executableCache = new Map<string, ResolvedExecutable>();
let codexMcpNamesCache: { names: string[]; fetchedAt: number } | null = null;

export function clearBackendCaches(): void {
  executableCache.clear();
  codexMcpNamesCache = null;
}

/**
 * Resolve CLI executable cleanly across POSIX and Windows.
 * On Windows, pnpm/npm global installs often ship `.ps1`/`.cmd` wrappers with no `.exe`.
 * Node 24+/26+ throws ENOENT on bare `spawn("codex", ..., { shell: false })` and EINVAL on `.cmd`.
 * Prefer `.exe`, then `.ps1` invoked via `pwsh.exe -NoProfile -NonInteractive -File <ps1>`.
 */
export function resolveCliExecutable(
  name: string,
  opts?: { platform?: NodeJS.Platform; whereOutput?: string },
): ResolvedExecutable {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "win32") {
    return { command: name, prefixArgs: [] };
  }

  const cacheKey = `${platform}:${name}`;
  if (!opts?.whereOutput && executableCache.has(cacheKey)) {
    return executableCache.get(cacheKey)!;
  }

  let raw = opts?.whereOutput;
  if (raw === undefined) {
    const res = spawnSync("where.exe", [name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout?.trim()) {
      throw new GateError(
        "BACKEND_ERROR",
        `Executable "${name}" not found on PATH via where.exe.`,
      );
    }
    raw = res.stdout;
  }

  const candidates = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const exeMatch = candidates.find((p) => p.toLowerCase().endsWith(".exe"));
  if (exeMatch) {
    const resolved: ResolvedExecutable = {
      command: exeMatch,
      prefixArgs: [],
      resolvedPath: exeMatch,
    };
    if (!opts?.whereOutput) executableCache.set(cacheKey, resolved);
    return resolved;
  }

  const ps1Match = candidates.find((p) => p.toLowerCase().endsWith(".ps1"));
  if (ps1Match) {
    const resolved: ResolvedExecutable = {
      command: "pwsh.exe",
      prefixArgs: ["-NoProfile", "-NonInteractive", "-File", ps1Match],
      resolvedPath: ps1Match,
    };
    if (!opts?.whereOutput) executableCache.set(cacheKey, resolved);
    return resolved;
  }

  // Some npm shims only list extensionless bash shim + .cmd; check sibling .ps1 on disk
  for (const cand of candidates) {
    const siblingPs1 = cand.toLowerCase().endsWith(".cmd")
      ? `${cand.slice(0, -4)}.ps1`
      : `${cand}.ps1`;
    if (fs.existsSync(siblingPs1)) {
      const resolved: ResolvedExecutable = {
        command: "pwsh.exe",
        prefixArgs: ["-NoProfile", "-NonInteractive", "-File", siblingPs1],
        resolvedPath: siblingPs1,
      };
      if (!opts?.whereOutput) executableCache.set(cacheKey, resolved);
      return resolved;
    }
  }

  throw new GateError(
    "BACKEND_ERROR",
    `No .exe or .ps1 entrypoint found for "${name}" on Windows (candidates: ${candidates.join(", ")}).`,
  );
}

export function formatTomlKeySegment(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

export function parseCodexMcpNames(rawJson: string): string[] {
  const parsed = JSON.parse(rawJson) as unknown;
  const names = new Set<string>();

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        "name" in item &&
        typeof (item as { name: unknown }).name === "string"
      ) {
        names.add((item as { name: string }).name);
      }
    }
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.servers)) {
      for (const item of obj.servers) {
        if (
          item &&
          typeof item === "object" &&
          "name" in item &&
          typeof (item as { name: unknown }).name === "string"
        ) {
          names.add((item as { name: string }).name);
        }
      }
    } else if (obj.mcp_servers && typeof obj.mcp_servers === "object") {
      for (const key of Object.keys(obj.mcp_servers as Record<string, unknown>)) {
        names.add(key);
      }
    } else {
      for (const key of Object.keys(obj)) {
        names.add(key);
      }
    }
  }

  return [...names].sort();
}

export function discoverCodexMcpNames(
  resolvedCodex: ResolvedExecutable,
  cwd: string,
  opts?: { ttlMs?: number; now?: () => number; runner?: () => string },
): string[] {
  const ttlMs = opts?.ttlMs ?? DEFAULT_MCP_NAMES_TTL_MS;
  const now = (opts?.now ?? Date.now)();

  if (codexMcpNamesCache !== null && now - codexMcpNamesCache.fetchedAt < ttlMs) {
    return codexMcpNamesCache.names;
  }

  let rawStdout: string;
  if (opts?.runner) {
    rawStdout = opts.runner();
  } else {
    const res = spawnSync(
      resolvedCodex.command,
      [...resolvedCodex.prefixArgs, "mcp", "list", "--json"],
      {
        cwd,
        shell: false,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, REVIEW_GATE_CHILD: "1" },
      },
    );

    if (res.status !== 0 || !res.stdout?.trim()) {
      throw new GateError(
        "BACKEND_ERROR",
        `Failed to enumerate Codex MCP servers via 'codex mcp list --json' (status=${String(res.status)}): ${(res.stderr ?? "").trim()}`,
      );
    }
    rawStdout = res.stdout;
  }

  const names = parseCodexMcpNames(rawStdout);
  codexMcpNamesCache = { names, fetchedAt: now };
  return names;
}

export function buildCodexInvocation(opts: {
  resolved: ResolvedExecutable;
  mcpServerNames: readonly string[];
  schemaPath: string;
  outPath: string;
  model?: string | null;
  effort?: string | null;
}): { command: string; args: string[] } {
  const args: string[] = [
    ...opts.resolved.prefixArgs,
    "exec",
    "--sandbox",
    "read-only",
  ];

  for (const name of opts.mcpServerNames) {
    args.push("-c", `mcp_servers.${formatTomlKeySegment(name)}.enabled=false`);
  }

  args.push("-c", "features.hooks=false", "--ephemeral");

  if (opts.model) {
    args.push("--model", opts.model);
  }
  if (opts.effort) {
    args.push("-c", `model_reasoning_effort=${opts.effort}`);
  }

  args.push(
    "--output-schema",
    opts.schemaPath,
    "-o",
    opts.outPath,
    "-",
  );

  return { command: opts.resolved.command, args };
}

export function buildClaudeInvocation(opts: {
  resolved: ResolvedExecutable;
  compactSchemaJson: string;
  model?: string | null;
  effort?: string | null;
  maxTurns?: number;
}): { command: string; args: string[] } {
  const args: string[] = [
    ...opts.resolved.prefixArgs,
    "-p",
    "--safe-mode",
    "--strict-mcp-config",
    "--tools",
    "Read,Glob,Grep",
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--max-turns",
    String(opts.maxTurns ?? 5),
  ];

  if (opts.model) {
    args.push("--model", opts.model);
  }
  if (opts.effort) {
    args.push("--effort", opts.effort);
  }

  args.push(
    "--output-format",
    "json",
    "--json-schema",
    opts.compactSchemaJson,
  );

  return { command: opts.resolved.command, args };
}

export function unwrapClaudeJsonEnvelope(rawStdout: string): unknown {
  let envelope: unknown;
  try {
    envelope = JSON.parse(rawStdout);
  } catch (err) {
    throw new GateError(
      "BACKEND_ERROR",
      `Claude CLI did not return valid JSON envelope: ${(err as Error).message}`,
      { stdout_preview: truncateHeadTail(rawStdout, 2048) },
    );
  }

  if (!envelope || typeof envelope !== "object") {
    throw new GateError(
      "BACKEND_ERROR",
      "Claude CLI JSON envelope is not an object.",
    );
  }

  const obj = envelope as Record<string, unknown>;
  if (obj.is_error === true) {
    throw new GateError(
      "BACKEND_ERROR",
      `Claude CLI reported error: ${String(obj.result ?? "unknown error")}`,
    );
  }

  if (obj.structured_output !== undefined && obj.structured_output !== null) {
    return obj.structured_output;
  }

  if (typeof obj.result === "string" && obj.result.trim().startsWith("{")) {
    try {
      return JSON.parse(obj.result);
    } catch {
      // fall through
    }
  }

  throw new GateError(
    "BACKEND_ERROR",
    "Claude CLI JSON envelope missing `structured_output` field.",
    { keys: Object.keys(obj) },
  );
}

async function spawnWithStdin(
  command: string,
  args: string[],
  opts: { cwd: string; stdinData: string; timeoutMs: number },
): Promise<{ exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }> {
  const isWin = process.platform === "win32";

  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(command, args, {
      cwd: opts.cwd,
      shell: false,
      detached: !isWin,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        REVIEW_GATE_CHILD: "1",
      },
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, opts.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.stdin?.on("error", () => {
      // ignore EPIPE if child exits early; close handler reports exit code
    });
    child.stdin?.end(opts.stdinData, "utf8");

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new GateError(
          "BACKEND_ERROR",
          `Failed to spawn backend "${command}": ${err.message}`,
        ),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut, stdout, stderr });
    });
  });
}

export class CliBackendExecutor implements BackendExecutor {
  async runStructured(req: BackendRunRequest): Promise<unknown> {
    const timeoutMs = req.runner.timeout_sec * 1000;

    if (req.runner.backend === "gate_only") {
      throw new GateError(
        "BACKEND_GATE_ONLY",
        "Task runner backend is 'gate_only'. Use prepare_review + external reviewer + record_review.",
      );
    }

    if (req.runner.backend === "claude") {
      const resolved = resolveCliExecutable("claude");
      const compactSchema = JSON.stringify(req.jsonSchema);
      const { command, args } = buildClaudeInvocation({
        resolved,
        compactSchemaJson: compactSchema,
        model: req.runner.model,
        effort: req.runner.effort,
      });

      const res = await spawnWithStdin(command, args, {
        cwd: req.repoRoot,
        stdinData: req.prompt,
        timeoutMs,
      });

      if (res.timedOut) {
        throw new GateError(
          "BACKEND_ERROR",
          `Claude backend timed out after ${req.runner.timeout_sec}s.`,
        );
      }
      if (res.exitCode !== 0) {
        throw new GateError(
          "BACKEND_ERROR",
          `Claude backend exited with code ${String(res.exitCode)}: ${truncateHeadTail(res.stderr || res.stdout, 2048)}`,
        );
      }

      return unwrapClaudeJsonEnvelope(res.stdout);
    }

    if (req.runner.backend === "codex") {
      const resolved = resolveCliExecutable("codex");
      const mcpNames = discoverCodexMcpNames(resolved, req.repoRoot);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "review-gate-codex-"));
      const schemaPath = path.join(tmpDir, "schema.json");
      const outPath = path.join(tmpDir, "out.json");

      try {
        fs.writeFileSync(schemaPath, JSON.stringify(req.jsonSchema, null, 2), "utf8");
        const { command, args } = buildCodexInvocation({
          resolved,
          mcpServerNames: mcpNames,
          schemaPath,
          outPath,
          model: req.runner.model,
          effort: req.runner.effort,
        });

        const res = await spawnWithStdin(command, args, {
          cwd: req.repoRoot,
          stdinData: req.prompt,
          timeoutMs,
        });

        if (res.timedOut) {
          throw new GateError(
            "BACKEND_ERROR",
            `Codex backend timed out after ${req.runner.timeout_sec}s.`,
          );
        }
        if (res.exitCode !== 0) {
          throw new GateError(
            "BACKEND_ERROR",
            `Codex backend exited with code ${String(res.exitCode)}: ${truncateHeadTail(res.stderr || res.stdout, 2048)}`,
          );
        }
        if (!fs.existsSync(outPath)) {
          throw new GateError(
            "BACKEND_ERROR",
            "Codex backend succeeded but did not write output file.",
          );
        }

        const rawOut = fs.readFileSync(outPath, "utf8");
        try {
          return JSON.parse(rawOut);
        } catch (err) {
          throw new GateError(
            "BACKEND_ERROR",
            `Codex output file is not valid JSON: ${(err as Error).message}`,
            { output_preview: truncateHeadTail(rawOut, 2048) },
          );
        }
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }

    throw new GateError(
      "BACKEND_ERROR",
      `Unsupported backend: ${String(req.runner.backend)}`,
    );
  }
}
