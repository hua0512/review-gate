#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { queueStatus, runCargo } from "./queue.mjs";
import path from "node:path";
import { parseConcurrency, verificationBudget } from "./budget.mjs";

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

// Only narrow when a target root or a conventional target directory identifies it.
function targetFor(pkg, file) {
  const exact = pkg.targets.find((t) => path.relative(t.src_path, file) === "");
  if (exact) return exact;
  const root = path.dirname(pkg.manifest_path);
  const [dir, child] = path.relative(root, file).split(path.sep);
  if (dir === "tests" || (dir === "src" && child === "bin")) {
    const base = dir === "tests" ? path.join(root, dir) : path.join(root, dir, child);
    const matches = pkg.targets.filter((t) => {
      const parent = path.dirname(t.src_path);
      return inside(base, parent) && path.relative(base, parent) && inside(parent, file);
    });
    if (matches.length === 1) return matches[0];
  } else if (dir === "src" && file.endsWith(".rs")) {
    const roots = pkg.targets.filter(
      (t) => path.relative(path.join(root, "src"), path.dirname(t.src_path)) === "",
    );
    if (roots.length === 1) return roots[0];
  }
  return null;
}

function testSelector(target) {
  if (!target?.test) return null;
  const [kind] = target.kind;
  if (kind === "test" || kind === "bin") return ["--" + kind, target.name];
  if (["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"].includes(kind)) {
    return ["--lib"];
  }
  return null;
}

function plan(files, nextest) {
  const raw = execFileSync(
    "cargo",
    ["metadata", "--format-version", "1", "--no-deps", "--frozen"],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const { workspace_root: root, packages } = JSON.parse(raw);
  // Nested packages take precedence over a workspace's root package.
  packages.sort((a, b) => b.manifest_path.length - a.manifest_path.length);
  const selected = new Map();
  const review = [];
  let workspace = false;
  for (const input of new Set(files)) {
    const file = path.resolve(input);
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (
      ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rust-toolchain"].includes(rel) ||
      rel.startsWith(".cargo/") ||
      rel.startsWith(".config/nextest")
    ) {
      workspace = true;
      continue;
    }
    const pkg = packages.find((p) => inside(path.dirname(p.manifest_path), file));
    if (!pkg) {
      review.push({ file: input, reason: "No owning workspace package. Check shared inputs." });
      continue;
    }
    const target = targetFor(pkg, file);
    const selector = testSelector(target);
    if (!selected.has(pkg.name)) selected.set(pkg.name, new Map());
    if (!selector) {
      selected.set(pkg.name, null);
      review.push({
        file: input,
        reason: "Package scope. Verify special targets and features separately.",
      });
    } else {
      selected.get(pkg.name)?.set(target.src_path, selector);
    }
    if (target?.["required-features"]?.length) {
      review.push({ file: input, requiredFeatures: target["required-features"] });
    }
  }
  const runner = nextest ? ["cargo", "nextest", "run"] : ["cargo", "test"];
  const commands = [];
  if (workspace) {
    commands.push([...runner, "--workspace"]);
  } else {
    // Packages with identical target flags can share one Cargo invocation.
    const groups = new Map();
    for (const [name, targets] of selected) {
      const flags = targets ? [...targets.values()].flat() : [];
      const key = JSON.stringify(flags);
      if (!groups.has(key)) groups.set(key, { packages: [], flags });
      groups.get(key).packages.push("-p", name);
    }
    for (const group of groups.values()) {
      commands.push([...runner, ...group.packages, ...group.flags]);
    }
  }
  return { commands, review };
}

function main([command, ...args]) {
  const split = args.indexOf("--");
  const options = split < 0 ? args : args.slice(0, split);
  const files = split < 0 ? [] : args.slice(split + 1);
  const nextest = options.includes("--nextest");
  if (command === "budget" && split < 0 && !nextest) {
    return { budget: verificationBudget(parseConcurrency(options)) };
  }
  if (command === "plan" && files.length) {
    const concurrency = parseConcurrency(options.filter((arg) => arg !== "--nextest"));
    return { budget: verificationBudget(concurrency), ...plan(files, nextest) };
  }
  throw new Error(
    "Usage: cargo-fast.mjs cargo <args...> | queue | budget [--concurrency N] | plan [--nextest] [--concurrency N] -- FILE...",
  );
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === "cargo") process.exitCode = await runCargo(args);
  else console.log(JSON.stringify(command === "queue" ? await queueStatus() : main([command, ...args]), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = error.exitCode ?? 1;
}
