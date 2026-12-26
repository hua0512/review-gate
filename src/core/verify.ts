import { acquireCargo } from "../../skills/cargo-fast-feedback/scripts/queue.mjs";
import { spawn, spawnSync } from "node:child_process";

export interface VerifyOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface VerifyResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  cached?: boolean;
  originalDurationMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024;
const INTERNAL_CAPTURE_CAP = 256 * 1024;

export function truncateHeadTail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const marker = "\n... [OUTPUT TRUNCATED] ...\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = Math.max(64, maxBytes - markerBytes);
  const headBytes = Math.floor(budget / 2);
  const tailBytes = budget - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = buf.subarray(buf.length - tailBytes).toString("utf8");
  return `${head}${marker}${tail}`;
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // ignore if already exited
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore if already exited
    }
  }
}

function appendCapped(current: string, chunk: Buffer): string {
  if (Buffer.byteLength(current, "utf8") >= INTERNAL_CAPTURE_CAP) {
    // Keep sliding tail while preserving head via periodic trimming
    const combined = current + chunk.toString("utf8");
    return truncateHeadTail(combined, INTERNAL_CAPTURE_CAP);
  }
  return current + chunk.toString("utf8");
}

export async function runVerifyCommand(
  repoRoot: string,
  verifyCmd: string,
  opts?: VerifyOptions,
): Promise<VerifyResult> {
  // Queue direct Cargo contracts for all frontends. A wrapper owns its own
  // lease. Never wrap a compound command that might acquire a second lease.
  if (!/^\s*cargo\s+[^;&|`$<>\r\n]+$/i.test(verifyCmd)) {
    return execute(repoRoot, verifyCmd, opts);
  }
  const lease = await acquireCargo({ cwd: repoRoot, env: { ...process.env, ...opts?.env } });
  try {
    return await execute(repoRoot, verifyCmd, {
      ...opts, env: { ...opts?.env, ...lease.env },
    }, lease.track);
  } finally {
    lease.release();
  }
}

async function execute(
  repoRoot: string,
  verifyCmd: string,
  opts?: VerifyOptions,
  track?: (pid: number) => void,
): Promise<VerifyResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = opts?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const start = Date.now();

  const isWin = process.platform === "win32";
  const command = isWin ? "pwsh" : "bash";
  const args = isWin
    ? ["-NoProfile", "-NonInteractive", "-Command", verifyCmd]
    : ["-lc", verifyCmd];

  return await new Promise<VerifyResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(command, args, {
      cwd: repoRoot,
      shell: false,
      detached: !isWin,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(opts?.env ?? {}),
        CI: "1",
      },
    });

    if (child.pid) track?.(child.pid);

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk);
    });

    const finish = (exitCode: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (errMsg) {
        stderr = stderr ? `${stderr}\n${errMsg}` : errMsg;
      }
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode,
        timedOut,
        stdout: truncateHeadTail(stdout, maxOutputBytes),
        stderr: truncateHeadTail(stderr, maxOutputBytes),
        durationMs: Date.now() - start,
      });
    };

    child.on("error", (err) => {
      finish(null, `Failed to spawn ${command}: ${err.message}`);
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}
