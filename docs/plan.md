# `review-gate`: Cross-Agent Boundary & Review Gate Plan (Final)

## 1. Frozen Spec (Requirements & Context)

### Target Clients (All 4 Actively Used)
- **Claude Code**
- **OpenAI Codex CLI**
- **T3 Code** (multi-provider orchestrator with native `delegate_task` & centralized MCP config)
- **Pi (`pi-coding-agent` / `pi-mono`)** (TS extensions via `ExtensionAPI`, `tool_call` hook, `registerTool`, TUI)
- **OS Environment**: Windows (`pwsh`) + WSL / Linux / macOS.

### Two Core Workflows to Govern
1. **Mode 1 — Strong Planner/Advisor → Weak Implementer**
   - A stronger model writes a contracted plan and acts as Advisor/Takeover.
   - A weaker/faster model executes the implementation.
   - Must prevent: silent scope/test/build-manifest drift by the weak model, excessive advisor polling (cost breakeven ≈ 3 calls), and endless remote-coaching loops when the weak model cannot absorb complex fixes.
2. **Mode 2 — Single Model Plan + Implement → Strong Final Review**
   - One model plans and implements; an independent stronger model performs final review on real code diff + verification evidence.
   - Must prevent: wasting strong-model review on uncompiled/failing code, nitpicking loops, goalpost shifting across rounds, context rot / confirmation bias, and over-refinement regressions.

### Core Engineering Objective
Build a **single-source-of-truth boundary & state-machine system (`review-gate`)** that enforces deterministic loop caps, scope guards, incremental verify-only Round 2 reviews, stagnation/regression circuit breakers, and explicit escalation/takeover — **without maintaining 4 diverging per-client implementations**.

---

## 2. Explicit Non-Goals
- No long-lived background daemon, database, or heavy workflow framework (e.g., LangGraph / Temporal).
- **No `Stop` hooks driving multi-round review loops** (explicitly rejected due to cross-client hook divergence and recursive infinite-loop risk).
- No automatic `git commit`, `git push`, or destructive `git reset --hard` (rollback escalation must be non-destructive).
- No autonomous resolution of product/requirement ambiguities (those must escalate to human).
- No pure text-only plan-vs-plan debate loops without repo/code grounding.
- No fragile `bash`/`pwsh` shell-command regex parsing for scope enforcement (authoritative scope checks use Git tree diffs).

---

## 3. Proposed Architecture: Phased Delivery on 1 TypeScript Core

TypeScript is selected as the sole core language, configured for **zero-build native Node 24+/26+ `.ts` execution** (`tsconfig.json`: `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, explicit `.ts` import specifiers) — running directly on both Windows and WSL without `tsx` or a compile step, while remaining directly importable by Pi's `jiti` loader in Phase 2.

### 3.1 Two-Phase Scope & Repository Layout
- **Phase 1 (MVP — covers all 4 clients immediately via Skills + CLI/MCP + engine-level Git-tree scope checks)**:
  - `src/core/` + `src/cli.ts` + `src/mcp.ts` + 2 shared `SKILL.md` files.
  - Strictly 3 backend modes: `codex`, `claude`, `gate_only` (no unspecified `pi` subprocess backend).
- **Phase 2 (UX & Fast-Fail Polish — deferred until Phase 1 core is proven)**:
  - `extensions/pi/review-gate.ts` (~40-line Pi Extension for TUI status bar & interactive `ctx.ui.select()` file-path `tool_call` UX prompts).
  - Optional `PreToolUse` file-path fast-fail hook installers for Claude Code (`settings.json`) and Codex (`hooks.json`).

```text
review-gate/
├── tsconfig.json              # erasableSyntaxOnly + verbatimModuleSyntax + allowImportingTsExtensions
├── src/
│   ├── core/
│   │   ├── schema.ts          # OpenAI-strict JSON Schemas + runtime validators (State, Contract, ReviewVerdict, AdvisorResult)
│   │   ├── state.ts           # Atomic read/write under <git-dir>/agent-gate/ + per-worktree active.json pointer
│   │   ├── scope.ts           # Realpath + nocase glob matcher + implicit build/test manifest protection
│   │   ├── git.ts             # Temp GIT_INDEX_FILE write-tree snapshots, pinned refs, diff slicing & payload caps
│   │   ├── verification.ts    # Target planning, task locking, evidence and counters
│   │   ├── verify.ts          # pwsh / bash verify_cmd runner with CI=1, output truncation & process-tree kill
│   │   ├── engine.ts          # Deterministic Mode 1 & Mode 2 state transitions, fingerprinting & lifecycle ops
│   │   └── backends.ts        # Pluggable runners: codex exec | claude -p | gate_only (stdin piping, anti-recursion)
│   ├── cli.ts                 # CLI: plan | init | verify | amend | takeover | close | status | check-scope | advisor | review | prepare | record
│   └── mcp.ts                 # Thin MCP stdio server with --role orchestrator | implementer tool filtering
├── skills/
│   ├── cargo-fast-feedback/            # Rust target and resource planner
│   ├── review-gate-metrics/SKILL.md    # Verification and review statistics
│   ├── strong-plan-weak-impl/SKILL.md   # Mode 1 SOP & plan contract template
│   └── final-strong-review/SKILL.md     # Mode 2 SOP, P0/P1 rubric & verify-only protocol
├── extensions/                # [Phase 2]
│   └── pi/review-gate.ts      # [Phase 2] Pi Extension (file-path tool_call UX + registerTool + TUI status bar)
└── tests/
    ├── engine.test.ts         # All Mode 1/2 transitions, partition completeness, empty diff, error budget, lifecycle
    ├── scope.test.ts          # Realpath, NTFS nocase, Windows+WSL paths, traversal, implicit manifest protection
    ├── git-verify.test.ts     # Temp GIT_INDEX_FILE snapshots, untracked files, CRLF, CI=1 + process-tree timeout kill
    └── backend-mock.test.ts   # stdin piping, Windows .ps1 resolver, CLI flags (--safe-mode / mcp_servers.<name>.enabled=false + REVIEW_GATE_CHILD), strict schema, R1->R2->R3 reject
```

### 3.2 Tamper-Resistant State Location & Schema

#### Storage Layout (`<git-dir>/agent-gate/`)
- Resolved via `git rev-parse --git-dir`:
  - In a normal repo: `.git/agent-gate/`
  - In a linked worktree: `<main>/.git/worktrees/<name>/agent-gate/`
- **Why**: Requires **zero `.gitignore` changes** in target repos, naturally isolates concurrent git worktrees, works across Windows + WSL on the same repo, and inherits native `.git/` write protection from Codex `workspace-write` and Claude Code guards so weak implementers cannot tamper with `verify_cmd`, `allowed_files`, `review_round`, or `status`.
- Per-worktree pointer: `<git-dir>/agent-gate/active.json` (`{ "task_id": "..." | null }`).
- Per-task state: `<git-dir>/agent-gate/tasks/<task_id>.json` (written atomically via temp file + rename).

#### Task State Schema
```json
{
  "task_id": "string",
  "mode": "advisor_impl | final_review",
  "status": "draft | in_progress | approved | takeover_required | takeover_active | rollback_escalate | escalate_human | closed",
  "runner": {
    "backend": "codex | claude | gate_only",
    "model": "string | null",
    "effort": "string | null",
    "timeout_sec": 300
  },
  "contract": {
    "spec_summary": "string",
    "non_goals": ["string"],
    "allowed_files": ["glob patterns"],
    "protected_tests": ["glob patterns"],
    "verify_cmd": "string",
    "verify_timeout_sec": 120,
    "verify_cache_sec": 0
  },
  "git": {
    "base_tree": "40-hex git tree sha",
    "r1_tree": "40-hex git tree sha | null",
    "r2_tree": "40-hex git tree sha | null"
  },
  "mode1": {
    "advisor_calls": 0,
    "max_advisor_calls": 2,
    "blocker_fingerprints": []
  },
  "mode2": {
    "review_round": 0,
    "max_review_rounds": 2,
    "pending_review": {
      "round": 1,
      "tree_sha": "40-hex git tree sha",
      "nonce": "random hex",
      "issued_at": "ISO-8601"
    },
    "p0_history": [
      { "round": 1, "tree_sha": "...", "p0_ids": ["B1", "B2"], "p0_items": [] }
    ]
  }
}
```
*(In live state, `pending_review` is `null` when no Gate-Only review is in flight.)*

### 3.3 Working-Tree Snapshots & Deterministic Scope/Verify Primitives

#### Immutable Working-Tree Snapshots (`src/core/git.ts`)
- Never mutates `HEAD`, branches, or the user's real `.git/index`, and never requires intermediate commits.
- `snapshotWorkingTree(taskId, label)`:
  1. Allocates a temp index path in OS tmpdir; if `<git-dir>/index` exists, copies it to `<tmp>`.
  2. Runs `git add -A` with `GIT_INDEX_FILE=<tmp>` (respects `.gitignore`, captures modified, deleted, AND untracked new files).
  3. Runs `git write-tree` with `GIT_INDEX_FILE=<tmp>` to produce an immutable Git tree SHA.
  4. Pins the tree under `refs/agent-gate/<task_id>/<label>` via `git update-ref` so Git GC cannot prune it (cleaned up on `close`).
  5. Deletes `<tmp>` in `finally`.
- `init` captures `base_tree` immediately at task creation, so pre-existing dirty working-tree edits before the task started do not leak into the task's diff.
- Diffs are computed purely between immutable trees:
  - Round 1 diff: `git diff --ignore-cr-at-eol <base_tree> <r1_tree>`
  - Round 2 incremental diff: `git diff --ignore-cr-at-eol <r1_tree> <r2_tree>`
- **Context/Payload Guardrail**: Inline reviewer diffs exclude lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `uv.lock`, etc.) and generated/minified assets (replaced by `git diff --stat` summary) and cap inline unified diff payload at **1,500 lines / 60 KB**, instructing read-only reviewers to inspect large changed files selectively on disk.

#### Authoritative Scope Enforcement (`src/core/scope.ts`)
- **Single source of truth**: `engine.ts` runs `git diff --name-status <base_tree> <current_tree>` at every gate transition (`ask_advisor`, `review_diff`, `prepare_review`, `record_review`, `check-scope --git`), checking every added/modified/deleted/renamed path (both old & new paths on renames).
- **Path & Filesystem Normalization (Windows + WSL)**:
  - Walk up to the nearest existing ancestor, resolve `fs.realpathSync`, re-append non-existent relative segments, convert to repo-relative POSIX forward-slash path, and reject any path escaping repo root (`..` traversal).
  - Enable `nocase: true` glob matching on case-insensitive filesystems (Windows native NTFS and WSL `/mnt/<drive>` NTFS mounts).
- **Protected Targets**:
  - Any path outside `contract.allowed_files`;
  - Any path matching `contract.protected_tests`;
  - **Implicit build/test manifest protection** (`package.json`, `tsconfig*.json`, `Cargo.toml`, `pyproject.toml`, `vitest.config.*`, `jest.config.*`, `pytest.ini`, `.github/workflows/**`) unless explicitly listed in `contract.allowed_files` (prevents weak implementers from neutering `verify_cmd`).
- **Role of Phase 2 Client Hooks**: `PreToolUse` (Claude Code `settings.json`, Codex `hooks.json` — noting Codex does not fire `PreToolUse` on `apply_patch` and T3 `delegate_task` has no `PreToolUse`) and Pi `tool_call` are strictly **file-path-only (`Write`/`Edit`) fast-fail UX hints**, active ONLY when `active_task` exists AND `mode === "advisor_impl"` AND `status === "in_progress"`.

#### Verification Runner (`src/core/verification.ts` and `src/core/verify.ts`)

- The Cargo planner suggests targets from the task diff or explicit file paths. It never rewrites the command contract.
- Verification runs under an exclusive task lock. Optional successful receipts and counters live in the task state. Compare snapshots before and after executing. Discard receipts on errors, amendment or takeover.
- `verify_timeout_sec` controls command execution independently of the reviewer. `verify_cache_sec` defaults to zero. See the [verification guide](verification.zh-CN.md) for reuse constraints.
- Executes `contract.verify_cmd` with `shell: false`:
  - Windows: `pwsh -NoProfile -NonInteractive -Command <verify_cmd>` (never `cmd.exe`).
  - POSIX / WSL: `bash -lc <verify_cmd>`.
- Injects `CI=1` (prevents watch-mode hangs), caps captured stdout/stderr (head + tail max 32 KB), and enforces hard timeout with **full process-tree termination** (`taskkill /PID <pid> /T /F` on Windows; `detached: true` + `process.kill(-pid, "SIGKILL")` on POSIX/WSL).

### 3.4 Hard Boundary Rules Enforced in `src/core/engine.ts`

#### Lifecycle & Role Separation
- **Lifecycle CLI/MCP commands**:
  - `init`: creates task, captures `base_tree`, sets `<git-dir>/agent-gate/active.json`.
  - `amend`: updates contract fields (`allowed_files`, `protected_tests`, `verify_cmd`, `non_goals`).
  - `takeover`: transitions `takeover_required` / `rollback_escalate` / `in_progress` → `takeover_active`, lifting weak-implementer scope locks so the Strong model can freely edit outside `allowed_files` without bricking itself.
  - `close`: transitions → `closed`, clears `active.json`, deletes `refs/agent-gate/<task_id>/*`.
- **MCP Tool Role Filtering (`--role orchestrator | implementer`)**:
  - `--role implementer` exposes ONLY read-only status + `check_scope` + `ask_advisor` + `review_diff` (for unified backend) — **hiding `init`, `amend`, `takeover`, `close`, and `record_review`** so an implementer cannot self-approve or rewrite its own contract.

#### Transient Backend Error Budget Rule (Applies to Both Modes)
- CLI timeout, crash, auth failure, or malformed/incomplete JSON returns `BACKEND_ERROR` (allowing at most 1 automatic retry) and **MUST NOT increment `advisor_calls`, increment `review_round`, or mutate `r1_tree` / `r2_tree`**. State advances atomically only after schema-valid & contract-valid output is produced.

#### Mode 1 (`ask_advisor` + Authoritative Scope Check)
1. **Pre-flight**: Verifies authoritative Git-tree scope (`base_tree..current_tree`). Scope violation returns `SCOPE_VIOLATION` immediately (unless the trigger explicitly requests a contract amendment).
2. **Engine-Computed `blocker_fingerprint`**: Computed deterministically inside `engine.ts` from `(trigger_kind, verify_exit_code, sorted_error_codes_and_failed_test_names)` with absolute paths, line/column numbers, timestamps, and memory addresses stripped — never raw agent prose.
3. **Structured `AdvisorResult` Schema (OpenAI-strict)**:
   ```json
   {
     "decision": "coach | amend_contract | takeover_now",
     "guidance": "string",
     "amended_allowed_files": ["string"]
   }
   ```
4. **Hard Budget & Takeover Transitions**:
   - Hard cap: `max_advisor_calls = 2` (configurable up to 3 max).
   - If `blocker_fingerprint` already exists in `mode1.blocker_fingerprints` (same normalized blocker persisted after prior coaching) → immediately set `status = "takeover_required"` and reject further coaching calls.
   - If `advisor_calls >= max_advisor_calls` → immediately reject with `TAKEOVER_REQUIRED`.
   - If Advisor returns `decision === "takeover_now"` (even on Call 1) → immediately set `status = "takeover_required"` (saves a doomed retry + Call 2).
   - If Advisor returns `decision === "amend_contract"` → surface proposed `amended_allowed_files` for orchestrator/human `amend` (implementer cannot apply it directly).

#### Mode 2 (`review_diff` OR Gate-Only `prepare_review` + `record_review`)
1. **Mandatory Pre-Review Gate**:
   - Runs authoritative Git-tree scope check (if `allowed_files` / `protected_tests` configured).
   - Snapshots `current_tree`:
     - On Round 1: if `current_tree === base_tree` OR `git diff --ignore-cr-at-eol <base_tree> <current_tree>` is empty → reject with `NO_CHANGES_SINCE_BASE` (do not burn Round 1; prevents pure CRLF churn from wasting a round).
     - On Round 2: if `current_tree === r1_tree` OR `git diff --ignore-cr-at-eol <r1_tree> <current_tree>` is empty → reject with `NO_CHANGES_SINCE_R1` (do not burn Round 2).
   - If `review_round >= max_review_rounds` (=2) → **hard-reject** with terminal error pointing to current escalation status.
   - After scope and diff checks, verify the same tree. A non-zero exit returns `PRECHECK_FAILED` without invoking the reviewer or burning a round.
2. **OpenAI-Strict `ReviewVerdict` JSON Schema** (every object sets `"additionalProperties": false` and lists all keys in `"required"`):
   ```json
   {
     "verdict": "approve | revise | escalate_human",
     "p0_blockers": [
       {
         "id": "B1",
         "category": "bug | missing_req | security | broken_api | ambiguity",
         "location": "string",
         "issue": "string",
         "fix_hint": "string"
       }
     ],
     "p1_suggestions": ["string"],
     "resolved_ids": ["string"],
     "regression_ids": ["string"]
   }
   ```
3. **Round 1 (Full Diff Review)**:
   - Sends `spec_summary`, `non_goals`, `verify_cmd` summary, and capped `git diff --ignore-cr-at-eol <base_tree> <r1_tree>` (+ `--stat`).
   - Schema consistency check: `verdict === "revise"` with `p0_blockers.length === 0` is rejected as malformed (`BACKEND_ERROR`).
   - Transitions:
     1. `verdict === "escalate_human"` OR any P0 has `category === "ambiguity"` → `status = "escalate_human"`.
     2. `verdict === "approve"` AND `p0_blockers.length === 0` AND `regression_ids.length === 0` → `status = "approved"`.
     3. Otherwise (`p0_blockers.length > 0`) → `status = "in_progress"`, persist `r1_tree`, `review_round = 1`, `p0_history[0]`.
4. **Round 2 (Verify-Only Incremental Review)**:
   - Sends `spec_summary`, `non_goals`, `r1.p0_items`, `verify_cmd` summary, and **only** capped `git diff --ignore-cr-at-eol <r1_tree> <r2_tree>` (+ `--stat`).
   - **Partition completeness validation**: Every ID in `r1.p0_ids` MUST appear in either `resolved_ids` or remaining `p0_blockers` (mutually exclusive). Violations fail validation (`BACKEND_ERROR`, up to 1 retry without burning Round 2).
   - Transitions (evaluated strictly in order):
     1. `verdict === "escalate_human"` OR any P0 has `category === "ambiguity"` → `status = "escalate_human"`.
     2. `verdict === "approve"` AND `p0_blockers.length === 0` AND `regression_ids.length === 0` AND every `r1.p0_ids` ∈ `resolved_ids` → `status = "approved"`.
     3. `regression_ids.length > 0` OR `p0_blockers.length > r1_p0_count` → `status = "rollback_escalate"` (**non-destructive**: preserve both `r1_tree` and `r2_tree` refs, never overwrite working tree, return exact restore hint `git checkout <r1_tree> -- .` and inspection command `git diff <r1_tree> <r2_tree>`).
     4. Otherwise (`0 < p0_blockers.length <= r1_p0_count` with zero regressions, or non-approve verdict) → `status = "takeover_required"` (strong model patches directly; no Round 3).
5. **Gate-Only Tamper Binding (`prepare_review` ↔ `record_review`)**:
   - `prepare_review` snapshots `tree_sha`, generates cryptographic `nonce`, stores `pending_review = { round, tree_sha, nonce, issued_at }`, and returns `{ round, tree_sha, nonce, prompt, schema }`.
   - `record_review` validates `nonce` + `round`, re-snapshots `current_tree` and rejects with `TREE_CHANGED_SINCE_PREPARE` if `current_tree !== tree_sha`, validates schema & partition completeness, applies transitions, and clears `pending_review`.

### 3.5 Cross-Client Integration & Empirically Verified CLI Backends

#### Backend Invocations (`src/core/backends.ts`)
- **All prompts (including diffs) are piped via `stdin` with `shell: false`** — never passed in CLI `argv` (eliminates Windows 8 KB–32 KB `CreateProcess` / `.ps1` overflow).
- **Cross-Backend Recursion Guard**: All spawned backend processes receive `REVIEW_GATE_CHILD=1` in `env`; `cli.ts` and `mcp.ts` immediately hard-reject recursive gate invocations whenever `process.env.REVIEW_GATE_CHILD === "1"`.
- **Windows (`win32`) Executable Resolution (`.exe` vs `.ps1`/`.cmd`)**:
  - On Windows (`npm`/`pnpm` global installs such as `codex.ps1`/`codex.cmd` with no `codex.exe` on `PATH`), `spawn("codex", args, { shell: false })` throws `ENOENT` and spawning `.cmd` with `shell: false` throws `EINVAL` on Node 24+/26+.
  - Resolve the executable first via `where.exe` (preferring `.exe`, then `.ps1`):
    - `.exe` (e.g. `claude.exe` or standalone `codex.exe`) → `spawn(<resolved.exe>, args, { shell: false })`.
    - `.ps1` (e.g. `codex.ps1`) → `spawn("pwsh.exe", ["-NoProfile", "-NonInteractive", "-File", <resolved.ps1>, ...args], { shell: false })` with piped `stdin`.
- **Codex CLI (`backend: "codex"`)**:
  - Query `codex mcp list --json` once (cached per process) and pass `-c "mcp_servers.<name>.enabled=false"` for every configured server (Codex `-c` deep-merges TOML tables, so `-c "mcp_servers={}"` is a silent no-op and does NOT disable configured MCP servers).
  ```text
  codex exec --sandbox read-only \
    -c "mcp_servers.<name1>.enabled=false" ... \
    -c "features.hooks=false" \
    --ephemeral \
    [--model <runner.model>] \
    [-c model_reasoning_effort=<runner.effort>] \
    --output-schema <temp_strict_schema.json> \
    -o <temp_out.json> \
    -
  ```
  - Disables every configured MCP server and hook (blocking recursive `review-gate` calls outside `--sandbox read-only`), leaves no session residue, reuses Codex CLI login, writes the raw schema-matched JSON object to `<temp_out.json>`, and enforces OpenAI-strict JSON Schema.
- **Claude CLI (`backend: "claude"`)**:
  ```text
  claude -p \
    --safe-mode \
    --strict-mcp-config \
    --tools "Read,Glob,Grep" \
    --permission-mode dontAsk \
    --no-session-persistence \
    --max-turns 5 \
    [--model <runner.model>] \
    [--effort <runner.effort>] \
    --output-format json \
    --json-schema <compact_schema_json>
  ```
  - Uses `--safe-mode --strict-mcp-config` instead of `--bare` (since `--bare` disables Keychain/OAuth and breaks Claude Pro/Max/Team subscriptions), disables hooks/MCP/plugins/skills, restricts tools strictly to read-only, and **unwraps `.structured_output` from the returned JSON envelope** before schema validation.
- **Gate-Only (`backend: "gate_only"`, ideal for T3 Code native `delegate_task`)**:
  - Orchestrator calls `prepare_review`, spawns a fresh read-only `delegate_task` on any configured provider/model (full thread visibility in T3 Code UI), and submits the child's JSON to `record_review`.

#### Skill Installation Across Windows + WSL
- Canonical directory:
  - Windows native: `%USERPROFILE%\.agents\skills\<name>\SKILL.md`, linked to `%USERPROFILE%\.claude\skills\` and `%USERPROFILE%\.pi\agent\skills\` via **unprivileged NTFS directory junctions** (`fs.symlink(target, link, "junction")`).
  - WSL / Linux / macOS: separate POSIX symlinks under `$HOME/.agents/skills/` → `$HOME/.claude/skills/` and `$HOME/.pi/agent/skills/` (kept independent from Windows `%USERPROFILE%` paths when using WSL).

---

## 4. Verification & Acceptance Criteria
1. **Engine State-Machine Tests (`tests/engine.test.ts`)**:
   - Mode 2: R1 `P0 == 0` approve; R1 `verdict: "revise"` with 0 P0 rejected as `BACKEND_ERROR`; R2 empty diff (`r2_tree === r1_tree`) rejected without burning Round 2; R2 single-P0 (`1 <= 1`, 0 regressions) routes to `takeover_required` (NOT `rollback_escalate`); R2 regression or `p0 > r1_p0` routes to non-destructive `rollback_escalate`; R2 missing `r1.p0_ids` partition coverage fails validation; R2 `ambiguity` routes to `escalate_human`; Round 3 hard-rejected; `prepare_review` → tree mutation → `record_review` rejected (`TREE_CHANGED_SINCE_PREPARE`).
   - Mode 1: `max_advisor_calls` cap; normalized `blocker_fingerprint` collision triggers `takeover_required`; `AdvisorResult.decision === "takeover_now"` triggers immediate takeover on Call 1; `takeover` lifts scope enforcement; transient `BACKEND_ERROR` does not burn budget.
2. **Scope & Cross-Platform Tests (`tests/scope.test.ts`)**:
   - Windows backslash & NTFS case-insensitive matching (`Tests/foo.test.ts` caught by `tests/**`), nearest-existing-ancestor `realpath`, `../` traversal rejection, rename source+dest checking, implicit build/test manifest protection.
3. **Git Snapshot & Verify Runner Tests (`tests/git-verify.test.ts`)**:
   - Real temporary Git repo verifying `base_tree` / `r1_tree` / `r2_tree` with uncommitted edits + untracked new files + pre-existing dirty files + zero mutations to `HEAD` or `.git/index`; `--ignore-cr-at-eol`; `CI=1` injection and full process-tree kill on hung child process; `<git-dir>/agent-gate/` isolation across linked git worktrees.
4. **Backend Runner Tests (`tests/backend-mock.test.ts`)**:
   - Verifies `stdin` piping (large >64 KB payload without argv overflow), Windows `.exe` vs `.ps1` (`pwsh.exe -File`) resolution, `codex mcp list --json` → `-c "mcp_servers.<name>.enabled=false"` + `REVIEW_GATE_CHILD=1` recursion guard + OpenAI-strict schema compliance, `claude -p --safe-mode` flags + `.structured_output` envelope unwrapping, timeout non-budget-burning behavior, and `--role implementer` tool hiding.
5. **Phase 1 Manual Smoke Test**: Run end-to-end on T3 Code + at least one standalone CLI (`claude` / `codex` / `pi`) on Windows (`pwsh`) and verify WSL path/symlink compatibility.
