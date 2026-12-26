---
name: cargo-fast-feedback
description: Reduce Rust compile and test waits in Cargo packages and workspaces. Use for slow rebuilds, choosing focused tests, coordinating parallel Cargo jobs on constrained machines, or planning verification across Rust projects.
---

# Cargo fast feedback

Preserve the project's runner, toolchain, profiles, feature selection, target settings and required checks. Use this workflow to shorten the first useful feedback cycle. Follow project-specific verification instructions when they exist.

## Plan one focused pass

- Batch related edits before building. For explicit TDD, use the narrowest failing target first. If a focused test must run anyway, go straight to it. Use a separate check first when resolving many type errors or when tests would require an expensive link.
- Identify the behavior at risk and the tests that actually exercise it. For non-Rust changes, check whether build scripts, fixtures or generated inputs consume those files before invoking Cargo.
- Reuse the same package and feature set across retries. Consolidate fixes from one round of errors. Avoid repeating a successful command on unchanged inputs when the next gate already covers it.

The optional helper needs Node 22.23.5 or newer. From the project directory, substitute the absolute path of this skill's scripts/cargo-fast.mjs for HELPER. No Git checkout or dependency installation is needed for the helper.

~~~sh
node HELPER budget --concurrency 2
node HELPER plan -- src/lib.rs tests/api.rs
node HELPER plan --nextest -- crates/engine/tests/flows/main.rs
~~~

Both modes print JSON. Only plan invokes Cargo, using frozen workspace metadata without dependency resolution. Pass actual paths including new and deleted files after the double dash. Use --nextest only for projects using that runner. If Node is unavailable or metadata fails, inspect the manifests and choose targets manually. Keep verification failures visible.

- Treat commands as argument arrays for a first pass. Check review entries and required features before running them. An empty list means the helper could not select tests. No command is executed automatically.
- The planner groups repeated targets and broadens ambiguous changes to package scope. Shared workspace configuration selects the workspace. It cannot infer runtime coverage, cross-package consumers, arbitrary module paths or generated inputs. For a route change, prefer its integration target over unrelated library tests. Check examples, benches, doctests and downstream contracts separately when relevant.
- Select a build target before filtering test names. A name filter alone can still leave expensive binaries to build. Confirm that the intended tests actually ran. Report skipped services, missing features and zero matches.

## When review-gate is active

Use `review-gate plan --runner nextest` (or `--runner cargo`) to plan from the active task diff. To plan before init, supply repo-relative `--file` paths. Check the planned targets against the required behavior. The fixed verification command stays under orchestrator control.

Let review, prepare or approval run the contract. If a separate pass is useful, use `review-gate verify`. Opt into `--verify-cache 300` at init only for deterministic checks without external inputs. Use `verify --fresh` when in doubt. Long builds can use `--verify-timeout 900` independently of reviewer timeout.

## Share a machine

On Node 24+ with built-in SQLite, prefer the project's queued Cargo entrypoint. Otherwise run `review-gate cargo check --tests` or `node HELPER cargo check --tests` from the checkout root, substituting the chosen Cargo arguments. Inspect `review-gate queue` or `node HELPER queue`. Kettu sessions and other clients using the same machine, platform and home directory share reservations. Never nest queue wrappers.

- The queue serializes a checkout and budgets concurrent checkouts automatically. It samples raw Cargo process counts when possible. It cannot enforce limits on external processes. Keep tighter positive environment limits and avoid overriding them with job or thread flags.
- Exit 75 with a duplicate notice means another session owns those arguments in that checkout. Check its evidence. Never claim a pass based on contention. Gate contracts use their own evidence. Simple direct `cargo ...` verification contracts queue automatically. For compound commands wrap each Cargo invocation explicitly.
- When scheduling manually, run `budget --concurrency N` on the build host. Count simultaneous verification runs, ignore idle worktrees, queue runs above batchSize, and apply cargoBuildJobs and testThreads per run. Below 3 GiB available even one large link may fail.

## Diagnose remaining waits

On the next necessary run, record the command, elapsed time, Cargo build completion time, test count and test execution time when available. Compare like-for-like incremental runs with the same cache, toolchain, features and service availability.

- Lock waits suggest overlapping builds. Coordinate one build per shared output directory.
- For compile or link time, inspect Cargo timings on the next relevant build. Look for repeated feature changes, build scripts, expensive macros and many integration binaries.
- For test execution time, inspect slow cases, repeated setup and shared service capacity before raising thread counts.

Keep measurements separate from estimates. Preserve existing caches and project settings. Run the required final checks and state any coverage gaps.
