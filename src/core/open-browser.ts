import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function isWslEnvironment(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

export function defaultMetricsOutPath(
  repoRoot: string,
  ext: "html" | "md" | "json",
): string {
  const safeRepo = path
    .basename(repoRoot)
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .slice(0, 48);
  return path.join(os.tmpdir(), `review-gate-metrics-${safeRepo || "repo"}.${ext}`);
}

export interface BrowserOpenSpec {
  command: string;
  args: string[];
}

export function buildBrowserOpenCommand(
  filePath: string,
  opts?: { platform?: NodeJS.Platform; isWsl?: boolean; wslToWinPath?: (p: string) => string },
): BrowserOpenSpec {
  const platform = opts?.platform ?? process.platform;
  const isWsl = opts?.isWsl ?? isWslEnvironment();

  if (platform === "win32") {
    return {
      command: "pwsh",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $args[0]",
        "--",
        filePath,
      ],
    };
  }

  if (platform === "darwin") {
    return { command: "open", args: [filePath] };
  }

  if (isWsl) {
    const convert =
      opts?.wslToWinPath ??
      ((p: string) =>
        execFileSync("wslpath", ["-w", p], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim());
    const winPath = convert(filePath);
    return { command: "explorer.exe", args: [winPath] };
  }

  return { command: "xdg-open", args: [filePath] };
}

export function openInDefaultBrowser(filePath: string): {
  opened: boolean;
  command: string;
  error?: string;
} {
  try {
    const spec = buildBrowserOpenCommand(filePath);
    const child = spawn(spec.command, spec.args, {
      detached: true,
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return { opened: true, command: spec.command };
  } catch (err) {
    return {
      opened: false,
      command: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
