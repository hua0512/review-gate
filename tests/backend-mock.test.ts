import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  buildClaudeInvocation,
  buildCodexInvocation,
  clearBackendCaches,
  discoverCodexMcpNames,
  parseCodexMcpNames,
  resolveCliExecutable,
  unwrapClaudeJsonEnvelope,
} from "../src/core/backends.ts";
import { initTask } from "../src/core/engine.ts";
import {
  ADVISOR_RESULT_JSON_SCHEMA,
  REVIEW_VERDICT_JSON_SCHEMA,
} from "../src/core/schema.ts";
import { resolveRepoContext } from "../src/core/state.ts";
import { createReviewGateMcpServer } from "../src/mcp.ts";

const tempDirs: string[] = [];

afterEach(() => {
  clearBackendCaches();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function assertOpenAiStrictSchema(schema: Record<string, unknown>, loc = "$"): void {
  if (schema.type === "object") {
    assert.equal(
      schema.additionalProperties,
      false,
      `${loc} must set additionalProperties: false`,
    );
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const required = new Set((schema.required ?? []) as string[]);
    for (const key of Object.keys(props)) {
      assert.ok(required.has(key), `${loc}.required must include "${key}"`);
      assertOpenAiStrictSchema(props[key]!, `${loc}.${key}`);
    }
  }
  if (schema.type === "array" && schema.items && typeof schema.items === "object") {
    assertOpenAiStrictSchema(
      schema.items as Record<string, unknown>,
      `${loc}[]`,
    );
  }
}

describe("backends, OpenAI-strict schemas, stdin piping & MCP role filtering", () => {
  it("enforces OpenAI-strict JSON Schemas for ReviewVerdict and AdvisorResult", () => {
    assertOpenAiStrictSchema(
      REVIEW_VERDICT_JSON_SCHEMA as unknown as Record<string, unknown>,
    );
    assertOpenAiStrictSchema(
      ADVISOR_RESULT_JSON_SCHEMA as unknown as Record<string, unknown>,
    );
  });

  it("resolves Windows .exe directly and wraps .ps1 in pwsh.exe -File with shell:false safety", () => {
    const exe = resolveCliExecutable("claude", {
      platform: "win32",
      whereOutput: "C:\\Users\\me\\.local\\bin\\claude.exe\r\n",
    });
    assert.equal(exe.command, "C:\\Users\\me\\.local\\bin\\claude.exe");
    assert.deepEqual(exe.prefixArgs, []);

    const ps1 = resolveCliExecutable("codex", {
      platform: "win32",
      whereOutput:
        "C:\\Users\\me\\pnpm\\codex\r\nC:\\Users\\me\\pnpm\\codex.cmd\r\nC:\\Users\\me\\pnpm\\codex.ps1\r\n",
    });
    assert.equal(ps1.command, "pwsh.exe");
    assert.deepEqual(ps1.prefixArgs, [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      "C:\\Users\\me\\pnpm\\codex.ps1",
    ]);
  });

  it("builds codex exec flags with per-server mcp_servers.<name>.enabled=false (never no-op mcp_servers={})", () => {
    const names = parseCodexMcpNames(
      JSON.stringify([
        { name: "review-gate", enabled: true },
        { name: "my.custom-mcp", enabled: true },
      ]),
    );
    assert.deepEqual(names, ["my.custom-mcp", "review-gate"]);

    const inv = buildCodexInvocation({
      resolved: {
        command: "pwsh.exe",
        prefixArgs: ["-NoProfile", "-NonInteractive", "-File", "C:\\codex.ps1"],
      },
      mcpServerNames: names,
      schemaPath: "C:\\tmp\\schema.json",
      outPath: "C:\\tmp\\out.json",
      model: "gpt-5.4",
      effort: "high",
    });

    assert.equal(inv.command, "pwsh.exe");
    assert.ok(inv.args.includes("--sandbox"));
    assert.ok(inv.args.includes("read-only"));
    assert.ok(inv.args.includes("--ephemeral"));
    assert.ok(inv.args.includes("features.hooks=false"));
    assert.ok(inv.args.includes('mcp_servers."my.custom-mcp".enabled=false'));
    assert.ok(inv.args.includes("mcp_servers.review-gate.enabled=false"));
    assert.ok(!inv.args.includes("mcp_servers={}"));
    assert.equal(inv.args[inv.args.length - 1], "-");
  });

  it("builds claude -p flags with --safe-mode (never --bare) and unwraps .structured_output", () => {
    const inv = buildClaudeInvocation({
      resolved: { command: "claude.exe", prefixArgs: [] },
      compactSchemaJson: JSON.stringify(REVIEW_VERDICT_JSON_SCHEMA),
      model: "claude-opus-4-6",
      effort: "high",
    });

    assert.ok(inv.args.includes("--safe-mode"));
    assert.ok(inv.args.includes("--strict-mcp-config"));
    assert.ok(inv.args.includes("Read,Glob,Grep"));
    assert.ok(inv.args.includes("--no-session-persistence"));
    assert.ok(!inv.args.includes("--bare"));

    const unwrapped = unwrapClaudeJsonEnvelope(
      JSON.stringify({
        is_error: false,
        structured_output: {
          verdict: "approve",
          p0_blockers: [],
          p1_suggestions: [],
          resolved_ids: [],
          regression_ids: [],
        },
      }),
    );
    assert.equal((unwrapped as { verdict: string }).verdict, "approve");

    assert.throws(() =>
      unwrapClaudeJsonEnvelope(
        JSON.stringify({ is_error: true, result: "auth failed" }),
      ),
    );
  });

  it("pipes >64KB prompts cleanly over stdin with shell:false and REVIEW_GATE_CHILD=1", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rg-stdin-"));
    tempDirs.push(tmp);
    const script = path.join(tmp, "echo-len.mjs");
    fs.writeFileSync(
      script,
      `
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", c => buf += c);
      process.stdin.on("end", () => {
        process.stdout.write(JSON.stringify({ len: buf.length, childEnv: process.env.REVIEW_GATE_CHILD }));
      });
      `,
    );

    const largePayload = "x".repeat(80 * 1024);
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, REVIEW_GATE_CHILD: "1" },
      });
      let stdout = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.on("error", reject);
      child.on("close", () => resolve(stdout));
      child.stdin.end(largePayload, "utf8");
    });

    const parsed = JSON.parse(out) as { len: number; childEnv: string };
    assert.equal(parsed.len, 80 * 1024);
    assert.equal(parsed.childEnv, "1");
  });

  it("hides privileged lifecycle and record_review tools in MCP --role implementer", () => {
    const impl = createReviewGateMcpServer({ role: "implementer" });
    const orch = createReviewGateMcpServer({ role: "orchestrator" });

    assert.deepEqual(impl.registeredTools.sort(), [
      "gate_ask_advisor",
      "gate_check_scope",
      "gate_review_diff",
      "gate_status",
    ]);

    for (const hidden of [
      "gate_init",
      "gate_amend",
      "gate_plan",
      "gate_verify",
      "gate_takeover",
      "gate_approve",
      "gate_close",
      "gate_prepare_review",
      "gate_record_review",
      "gate_metrics",
      "gate_prune",
    ]) {
      assert.ok(!impl.registeredTools.includes(hidden));
      assert.ok(orch.registeredTools.includes(hidden));
    }
  });

  it("expires codexMcpNamesCache after TTL so long-lived MCP processes pick up newly added Codex MCPs", () => {
    let fakeNow = 1_000;
    let calls = 0;
    const dummyResolved = { command: "codex", prefixArgs: [] };

    const first = discoverCodexMcpNames(dummyResolved, process.cwd(), {
      ttlMs: 60_000,
      now: () => fakeNow,
      runner: () => {
        calls++;
        return JSON.stringify([{ name: "alpha" }]);
      },
    });
    assert.deepEqual(first, ["alpha"]);
    assert.equal(calls, 1);

    // Within TTL -> cached
    fakeNow = 30_000;
    const second = discoverCodexMcpNames(dummyResolved, process.cwd(), {
      ttlMs: 60_000,
      now: () => fakeNow,
      runner: () => {
        calls++;
        return JSON.stringify([{ name: "alpha" }, { name: "beta" }]);
      },
    });
    assert.deepEqual(second, ["alpha"]);
    assert.equal(calls, 1);

    // Past TTL -> refreshed
    fakeNow = 65_000;
    const third = discoverCodexMcpNames(dummyResolved, process.cwd(), {
      ttlMs: 60_000,
      now: () => fakeNow,
      runner: () => {
        calls++;
        return JSON.stringify([{ name: "alpha" }, { name: "beta" }]);
      },
    });
    assert.deepEqual(third, ["alpha", "beta"]);
    assert.equal(calls, 2);
  });

  it("emits MCP notifications/progress heartbeats during long-running gate_review_diff calls", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-mcp-hb-"));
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
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

    const ctx = resolveRepoContext(dir);
    initTask(ctx, {
      task_id: "hb-1",
      mode: "final_review",
      contract: { spec_summary: "Update a", verify_cmd: "echo ok" },
      runner: { backend: "codex" },
    });
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 2;\n");

    const { server } = createReviewGateMcpServer({
      role: "orchestrator",
      defaultCwd: dir,
      progressIntervalMs: 30,
      deps: {
        verifyRunner: async () => ({
          ok: true,
          exitCode: 0,
          timedOut: false,
          stdout: "ok",
          stderr: "",
          durationMs: 5,
        }),
        backend: {
          async runStructured() {
            await new Promise((r) => setTimeout(r, 140));
            return {
              verdict: "approve",
              p0_blockers: [],
              p1_suggestions: [],
              resolved_ids: [],
              regression_ids: [],
            };
          },
        },
      },
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const progressEvents: Array<{ progress: number; message?: string }> = [];
    const res = await client.callTool(
      { name: "gate_review_diff", arguments: { cwd: dir } },
      undefined,
      {
        onprogress: (p) => {
          progressEvents.push({ progress: p.progress, message: p.message });
        },
        resetTimeoutOnProgress: true,
      },
    );

    await client.close();
    await server.close();

    assert.equal(res.isError, false);
    assert.ok(
      progressEvents.length >= 2,
      `Expected >=2 MCP progress heartbeats, got ${progressEvents.length}`,
    );
    assert.match(progressEvents[0]!.message ?? "", /gate_review_diff running/);
  });
});
