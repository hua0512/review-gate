import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createReviewGateMcpServer } from "../src/mcp.ts";

const tempDirs: string[] = [];

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-mcp-test-"));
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
  fs.writeFileSync(path.join(dir, "README.md"), "# temp\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP server metadata & deferred-discovery support", () => {
  it("exposes static instructions, 15 orchestrator tools, and accurate ToolAnnotations", async () => {
    const { server, registeredTools } = createReviewGateMcpServer({
      role: "orchestrator",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mcp-test-client", version: "0.0.1" });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const instructions = client.getInstructions();
      assert.ok(
        instructions && instructions.includes("gate_*"),
        "expected static MCP instructions referencing gate_* tools",
      );

      const { tools } = await client.listTools();
      assert.equal(tools.length, 15);
      assert.equal(registeredTools.length, 15);

      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.equal(byName.get("gate_status")?.annotations?.readOnlyHint, true);
      assert.equal(
        byName.get("gate_check_scope")?.annotations?.readOnlyHint,
        true,
      );
      assert.equal(
        byName.get("gate_prune")?.annotations?.destructiveHint,
        true,
      );
      assert.equal(
        byName.get("gate_init")?.annotations?.destructiveHint,
        false,
      );
      assert.equal(
        byName.get("gate_metrics")?.annotations?.readOnlyHint,
        false,
      );
      assert.equal(
        byName.get("gate_review_diff")?.annotations?.openWorldHint,
        true,
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("carries verification settings through MCP and verifies without consuming a review round", async () => {
    const repo = createTempGitRepo();
    const timeouts: number[] = [];
    const { server } = createReviewGateMcpServer({
      role: "orchestrator", defaultCwd: repo,
      deps: {
        verifyRunner: async (_cwd, _command, opts) => {
          timeouts.push(opts!.timeoutMs!);
          return { ok: true, timedOut: false, exitCode: 0, stdout: "", stderr: "", durationMs: 12 };
        },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "verification", version: "1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, false);
      const block = Array.isArray(result.content) && result.content[0];
      assert.ok(block && block.type === "text");
      return JSON.parse(block.text);
    };
    try {
      const init = await call("gate_init", {
        mode: "final_review", task_id: "mcp-verify", spec_summary: "Check README",
        verify_cmd: "echo ok", verify_timeout_sec: 900, verify_cache_sec: 300,
      });
      assert.equal(init.state.contract.verify_cache_sec, 300);
      assert.equal((await call("gate_plan", { runner: "shell" })).verify_cmd, "echo ok");
      assert.equal((await call("gate_verify", {})).state.mode2.review_round, 0);
      await call("gate_amend", { verify_timeout_sec: 45, verify_cache_sec: 0 });
      fs.writeFileSync(path.join(repo, "README.md"), "# Change");
      assert.equal((await call("gate_prepare_review", {})).round, 1);
      assert.deepEqual(timeouts, [900000, 45000]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("scopes implementer role to 4 tools with role-specific instructions and executes gate_status", async () => {
    const repo = createTempGitRepo();
    const { server, registeredTools } = createReviewGateMcpServer({
      role: "implementer",
      defaultCwd: repo,
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mcp-test-impl", version: "0.0.1" });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const instructions = client.getInstructions();
      assert.ok(
        instructions && instructions.includes("Implementer-scoped"),
        "expected implementer-scoped MCP instructions",
      );

      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        [
          "gate_status",
          "gate_check_scope",
          "gate_ask_advisor",
          "gate_review_diff",
        ],
      );
      assert.equal(registeredTools.length, 4);

      const result = await client.callTool({
        name: "gate_status",
        arguments: { cwd: repo },
      });
      assert.equal(result.isError, false);
      const firstBlock = Array.isArray(result.content)
        ? result.content[0]
        : undefined;
      assert.ok(firstBlock && firstBlock.type === "text");
      const parsed = JSON.parse(firstBlock.text) as {
        ok: boolean;
        active_task_id: string | null;
        tasks: string[];
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.active_task_id, null);
      assert.deepEqual(parsed.tasks, []);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
