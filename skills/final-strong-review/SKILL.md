---
name: final-strong-review
description: Use when the user wants one model to plan and implement changes and then have an independent stronger model perform a bounded (max 2 rounds) clean-slate diff review with Verify-Only Round 2 via review-gate. Do not use for strong-planner/weak-implementer advisor delegation.
---

# Mode 2: Plan + Implement → Strong Final Review

Use this workflow when one model plans and implements a change, and an **independent Stronger model** reviews the real working-tree diff and test evidence under `review-gate`.

## 1. Setup & Pre-Review Gate

0. **Handling vague human prompts (read-only discovery first)**:
   - Do **not** ask the user to list file paths or test commands when their prompt only states a goal or bug symptom. Inspect the repo read-only first to locate root cause and infer `verify_cmd` from project manifests (`package.json`, `Cargo.toml`, `pyproject.toml`, etc.).
   - Ask at most 1–2 concise questions **only** when product requirements are genuinely ambiguous.
   - In Mode 2, **leave `allowed_files` empty (`[]`)** whenever the exact edit footprint cannot be predicted upfront — `review-gate` will still enforce `verify_cmd`, `protected_tests`, and the 2-round Strong Reviewer diff audit.
1. For Rust, use `gate_plan` with `runner: "nextest"` or `"cargo"` and planned files before init, or inspect the actual task diff after editing. Check feature and coverage warnings. Keep project-required checks in the contract.
2. Right before making edits, initialize the gate with `gate_init` / `review-gate init --mode final_review --spec ... --verify ...` (plus `--non-goal`, optional `--allow`/`--protect-test`, and `--backend codex|claude|gate_only` with explicit `--model`/`--effort`).
3. Go straight to review or prepare once implementation is ready. Both verify the contract. For earlier feedback use `gate_verify` instead of manually repeating the full command. Set `verify_timeout_sec` independently from model timeouts. Enable `verify_cache_sec` only for deterministic checks with known inputs and no service dependencies. `review-gate` will **refuse to invoke the Strong reviewer** if `verify_cmd` fails, scope is violated, or the non-CRLF diff is empty (without consuming a review round).

## 2. Two-Round Review Protocol (Hard Cap = 2)

- **Unified CLI/MCP flow (`backend: "codex" | "claude"`)**:
  Call `gate_review_diff` / `review-gate review`.
- **Gate-Only flow (`backend: "gate_only"`, recommended in T3 Code with `delegate_task`)**:
  1. Call `gate_prepare_review` → receives `{ round, tree_sha, nonce, prompt, schema }`.
  2. Spawn a **brand-new read-only Strong reviewer** (never resume a prior chat or pass dev history) with `prompt` and `schema`.
  3. Submit the reviewer's raw JSON verdict to `gate_record_review` with `{ round, tree_sha, nonce, review }`.

### Round Semantics
- **Round 1 (Full Diff Review)**:
  - Reviews `base_tree..r1_tree` against `spec_summary` + `non_goals`.
  - **Only P0 (`bug | missing_req | security | broken_api | ambiguity`) blocks approval.** P1 suggestions are non-blocking notes and NEVER trigger another round.
  - `verdict == "approve"` with 0 P0s → **`approved`** (done!).
  - Any `ambiguity` / `escalate_human` → **`escalate_human`** (stop immediately and ask the user).
  - Otherwise → fix **ONLY P0 items**, then start Round 2. The gate verifies the updated tree.
- **Round 2 (Verify-Only Incremental Review)**:
  - Reviews **only** `r1_tree..r2_tree` against the Round 1 P0 checklist + `spec_summary` + `non_goals`.
  - Every Round 1 P0 ID must be partitioned into `resolved_ids` XOR remaining `p0_blockers`.
  - All Round 1 P0s resolved + 0 regressions → **`approved`**.
  - Regression detected or P0 count increased (`> r1_p0_count`) → **`rollback_escalate`** (non-destructive: working tree untouched; `r1_tree` & `r2_tree` refs preserved with exact `git checkout <r1_tree> -- .` hint).
  - Remaining non-regressing P0s (`0 < p0 <= r1_p0_count`) → **`takeover_required`** (Strong model patches directly).
- **Round 3 is hard-rejected in code.** Never argue with the gate — escalate or take over.

## 3. Clean Up
Once `approved` or manually resolved after takeover/escalation, run `gate_close` to clear `active.json` and prune pinned `refs/agent-gate/<task_id>/*`.

## 4. Waiting & Prompt Cache Hygiene
- **Zero-polling waiting**:
  - In **T3 Code**, prefer `backend: "gate_only"` + `gate_prepare_review` + native async `delegate_task` (system-level wakeup, immune to 60s MCP client timeouts).
  - In **standalone Claude Code / Codex CLI** with `gate_review_diff`, `review-gate` emits MCP `notifications/progress` heartbeats every 15s and coalesces duplicate in-flight retries idempotently; also raise the client tool timeout to `>= 360s` (`tool_timeout_sec = 360` in Codex, `MCP_TOOL_TIMEOUT=360000` in Claude Code).
- **R1 → R2 prefix reuse**: `review-gate` keeps the static header, `Frozen Spec`, and `Non-Goals` byte-identical at the top of both R1 and R2 prompts (dynamic round rules, duration, and diffs live strictly at the tail) so fast R2 follow-ups maximize KV cache hits.
