import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  createPiReviewGateExtension,
  type PiExtensionAPI,
  type PiToolCallDecision,
  type PiToolCallEvent,
  type PiToolDefinition,
} from "../extensions/pi/review-gate.ts";
import { initTask } from "../src/core/engine.ts";
import { installPiExtension } from "../src/core/install-skills.ts";
import { resolveRepoContext } from "../src/core/state.ts";

const tempDirs: string[] = [];

function createGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-pi-test-"));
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
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "export const t = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pi native extension & portable installer shim", () => {
  it("registers all native gate tools and enforces tool_call scope guard (headless block + interactive override + status updates)", async () => {
    const dir = createGitRepo();
    const ctx = resolveRepoContext(dir);
    initTask(ctx, {
      task_id: "pi-m1",
      mode: "advisor_impl",
      contract: {
        spec_summary: "Update src/a.ts",
        allowed_files: ["src/**"],
        protected_tests: ["tests/**"],
        verify_cmd: "echo ok",
      },
    });

    const handlers = new Map<
      string,
      (
        event: PiToolCallEvent,
        c?: { cwd?: string; hasUI?: boolean; ui?: Record<string, unknown> },
      ) => Promise<PiToolCallDecision | undefined> | PiToolCallDecision | undefined
    >();
    const tools = new Map<string, PiToolDefinition>();

    const fakePi: PiExtensionAPI = {
      on(name, handler) {
        handlers.set(name, handler);
      },
      registerTool(def) {
        tools.set(def.name, def);
      },
    };

    const ext = createPiReviewGateExtension();
    ext(fakePi);

    assert.ok(tools.has("gate_plan"));
    assert.ok(tools.has("gate_verify"));
    assert.ok(tools.has("gate_status"));
    assert.ok(tools.has("gate_ask_advisor"));
    assert.ok(tools.has("gate_review_diff"));
    assert.ok(tools.has("gate_takeover"));

    const toolCall = handlers.get("tool_call")!;
    assert.ok(toolCall);

    // Allowed write passes
    const allowed = await toolCall(
      { toolName: "write", input: { path: "src/a.ts" } },
      { cwd: dir, hasUI: false },
    );
    assert.equal(allowed, undefined);

    // Protected test blocked in headless mode
    const blocked = await toolCall(
      { toolName: "edit", input: { path: "tests/a.test.ts" } },
      { cwd: dir, hasUI: false },
    );
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /protected_tests/);

    // Interactive TUI override works + updates status bar
    let lastStatus: string | undefined;
    const overridden = await toolCall(
      { toolName: "edit", input: { path: "tests/a.test.ts" } },
      {
        cwd: dir,
        hasUI: true,
        ui: {
          setStatus: (_k: string, text: string | undefined) => {
            lastStatus = text;
          },
          select: async () => "Allow once",
        },
      },
    );
    assert.equal(overridden, undefined);
    assert.match(lastStatus ?? "", /Gate:M1 in_progress/);

    // Native registered gate_status tool runs cleanly
    const statusRes = await tools.get("gate_status")!.execute("call-1", {}, { cwd: dir });
    assert.equal(statusRes.isError, false);
    const parsed = JSON.parse(statusRes.content[0]!.text) as {
      ok: boolean;
      active_task_id: string;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.active_task_id, "pi-m1");
  });

  it("installs a dynamically importable Pi extension shim into <home>/.pi/agent/extensions/review-gate.ts", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "rg-pi-home-"));
    tempDirs.push(fakeHome);

    const installed = installPiExtension({ homeDir: fakeHome });
    assert.equal(fs.existsSync(installed.extensionPath), true);

    const mod = (await import(pathToFileURL(installed.extensionPath).href)) as {
      default: unknown;
    };
    assert.equal(typeof mod.default, "function");
  });
});
