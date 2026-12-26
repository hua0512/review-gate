---
name: review-gate-metrics
description: Use when the user wants to evaluate, compare, visualize, or export AI review/advisor effectiveness across models (approval, takeover, rollback, R1-to-R2 P0 resolution) from review-gate history, or clean up stale review-gate tasks and refs. Do not use for application/infrastructure observability metrics (Prometheus, Grafana, APM) or unrelated git cleanup.
---

# Review-Gate Metrics & Maintenance

Use this skill whenever the user wants to inspect **review-gate telemetry** (Mode 1 Advisor stats, Mode 2 Approval / R1 First-Pass / RCO Critique Utility / Rollback & Takeover rates, Backend/Model comparison) or **prune stale tasks**.

## 1. Choosing the Right Output by Client

- **Inside T3 Code (visual inline rendering available)**:
  1. Call `gate_metrics(format="html")` (MCP) to obtain the T3-native self-contained HTML (using `:root` theme variables with no outer background/card).
  2. Call `html_preview` to verify layout and get `contentHeight`, then call `html_render` with that height to show the dashboard inline.
- **Inside Claude Code, Codex CLI, or Pi (terminal environment)**:
  - **Quick inline view (default)**: Call `gate_metrics(format="markdown")` (or run `review-gate metrics --format markdown`) and display the summary & backend/model comparison tables directly.
  - **Visual browser dashboard** (when user asks for charts, visual report, HTML export, or "打开看板/报告"):
    Call `gate_metrics(format="html", open=true)` (or run `review-gate metrics --format html --open`).
    This writes a standalone dark/light-adaptive HTML report to the OS temp directory (never polluting the git working tree) and opens it in the system default browser automatically across Windows, macOS, Linux, and WSL.
  - **Raw data export**: Call `review-gate metrics --format json --out <path>` or inspect `<git-dir>/agent-gate/metrics.jsonl`.

For verification latency, inspect `summary.verification` on closed tasks. Report actual runs and their cumulative duration, reuse count and rate, failures and timeouts. Timeouts are a subset of failures. Never count a hit as a measured duration saving.

## 2. Pruning Stale Tasks & Orphan Refs

When the user asks to clean up old tasks or unused git refs:
1. Run a preview first: `gate_prune(older_than_days=7, dry_run=true)` (or `review-gate prune --older-than-days 7 --dry-run`).
2. Confirm what will be removed, then run `gate_prune(older_than_days=7, dry_run=false)`.
3. Note: `prune` **never** deletes `metrics.jsonl`, **never** deletes sibling worktrees' live refs, and skips the current active task unless `include_active=true` is explicitly requested.
