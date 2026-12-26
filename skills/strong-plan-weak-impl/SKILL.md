---
name: strong-plan-weak-impl
description: Use when the user wants a stronger model to author a contracted plan and act as Advisor/Takeover while delegating implementation to a weaker or faster model under strict file-scope, advisor-budget, and escalation boundaries via review-gate. Do not use for single-model implementation followed by a final review.
---

# Mode 1: Strong Plan & Advisor → Weak Implementer

Use this workflow when a **Strong model** owns the architecture/plan and delegates routine coding to a **weaker/faster model**, keeping deterministic guardrails enforced by `review-gate`.

## 1. Strong Planner Phase (Read-Only Discovery → Contract → `gate_init`)

0. **Handling vague human prompts (never ask the user for file globs)**:
   - Users usually state goals or symptoms, not exact file paths. Perform **read-only repository discovery first** (search/read code and build/test configs) to identify affected modules, existing tests to protect, and the right `verify_cmd`.
   - Ask at most 1–2 concise clarifying questions **only** if product behavior/intent itself is genuinely ambiguous.
   - Run `gate_init` **after** discovery is complete and right before delegating edits (if discovery later misses a file, the implementer escalates via `scope_or_api_conflict` and the orchestrator expands scope explicitly via `gate_amend`).
1. Author a concrete, unambiguous plan with a **Frozen Contract**:
   - `spec_summary`: exact requirements and expected behavior.
   - `non_goals`: explicit out-of-scope items (never expand mid-task).
   - `allowed_files`: narrow glob list of files the implementer may create/edit.
   - `protected_tests`: existing tests that must NOT be altered to make checks pass.
   - `verify_cmd`: single deterministic build/typecheck/test command. Use `gate_plan` for Rust target suggestions. Keep required coverage. Set `verify_timeout_sec` for long builds and opt into `verify_cache_sec` only for self-contained, deterministic checks. The final spec check and approval can reuse the same successful result.
2. Initialize the gate via `gate_init` (MCP) or `review-gate init --mode advisor_impl ...` so `base_tree` is snapshotted into `<git-dir>/agent-gate/` before delegation.
3. Hand the delegated implementer ONLY the contracted plan and explicit stop triggers.

## 2. Weak Implementer Rules (Strict Boundaries)

- **Stay inside `allowed_files`**: Never modify files outside `allowed_files`, never edit `protected_tests`, and never alter build/test manifests (`package.json`, `tsconfig*.json`, `Cargo.toml`, `pyproject.toml`, test configs) unless explicitly listed in `allowed_files`.
- **Never consult the Advisor casually**: Only invoke `gate_ask_advisor` / `review-gate advisor` on one of **3 structural triggers**:
  1. `repeated_verify_failure`: the exact same build/test failure persisted across **2** local repair attempts.
  2. `scope_or_api_conflict`: implementing the spec genuinely requires touching a file/API outside `allowed_files`.
  3. `final_spec_check`: implementation is ready for final spec verification. The gate checks `verify_cmd` before invoking the advisor.
- **Stop immediately on `TAKEOVER_REQUIRED`**:
  - Triggered deterministically when `advisor_calls >= max_advisor_calls` (default `2`), when the same normalized `blocker_fingerprint` persists after prior coaching, or when the Advisor returns `decision: "takeover_now"`.
  - Do NOT keep guessing or re-asking. Report exact state and hand control back to the Strong model.

## 3. Strong Advisor / Takeover Phase

- **If Advisor returns `amend_contract`**: Orchestrator/human reviews proposed `amended_allowed_files` and explicitly runs `gate_amend` (implementers cannot self-amend).
- **If status becomes `takeover_required`**:
  1. Run `gate_takeover` (moves status to `takeover_active`, lifting weak-implementer scope lock).
  2. Strong model directly patches the hard module. Let approval run the contract, or use `gate_verify` for earlier feedback.
- **Completion**: Once spec alignment is confirmed, run `gate_approve` / `review-gate approve` (which deterministically verifies `verify_cmd` and Git-tree scope before marking `status = "approved"`), then run `gate_close` to record `final_outcome: "approved"` in `metrics.jsonl`, clear `active.json`, and prune `refs/agent-gate/<task_id>/*`.

## 4. Prompt Cache & Async Waiting Hygiene
- **Avoid 5-minute KV Cache expiration tax**: If the Strong planner thread accumulated a large exploration context (80k+ tokens) and the delegated worker runs >5 minutes, the parent KV cache expires and triggers full-price prefill rebuilds. Either:
  1. Slice weak-implementer sub-tasks to finish in **3–4 minutes**, OR
  2. Persist the plan/contract to disk and run the Strong Advisor from a **clean lightweight thread** (or configure `1h` prompt cache TTL if available when expecting ≥2 advisor/verification turns across >5-minute pauses).
- **Mask, don't mutate tools mid-session**: Never dynamically add/remove tool schemas mid-thread; keep static prefixes append-only.
- **No LLM polling**: In T3 Code, dispatch `delegate_task` asynchronously and end your turn to let the runtime wake you on completion.
