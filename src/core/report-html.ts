import type {
  BackendModelBreakdown,
  MetricsSummary,
  TaskMetricRecord,
} from "./metrics.ts";

export type MetricsOutputFormat = "json" | "markdown" | "html";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtPct(v: number | null): string {
  if (v === null) return "—";
  return `${Math.round(v * 100)}%`;
}

function fmtNum(v: number | null, digits = 2): string {
  if (v === null) return "—";
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

function fmtDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

function truncateLabel(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function outcomeTone(outcome: string): {
  label: string;
  cssClass: string;
  isIssue: boolean;
} {
  switch (outcome) {
    case "approved":
      return { label: "Approved", cssClass: "pill-success", isIssue: false };
    case "takeover_required":
    case "takeover_active":
      return { label: "Takeover", cssClass: "pill-warning", isIssue: true };
    case "rollback_escalate":
      return { label: "Rollback", cssClass: "pill-destructive", isIssue: true };
    case "escalate_human":
      return { label: "Human", cssClass: "pill-info", isIssue: true };
    default:
      return { label: outcome, cssClass: "pill-muted", isIssue: true };
  }
}

export function renderMetricsMarkdown(
  summary: MetricsSummary,
  recent: readonly TaskMetricRecord[],
): string {
  if (summary.total_tasks === 0) {
    return [
      "### Review-Gate Metrics",
      "",
      "No closed tasks recorded yet (`<git-dir>/agent-gate/metrics.jsonl` is empty).",
      "Complete a task and run `review-gate close` to record telemetry.",
    ].join("\n");
  }

  const lines: string[] = [
    "### Review-Gate Metrics Summary",
    "",
    "| Metric | Value |",
    "| :--- | :--- |",
    `| Total Closed Tasks | ${summary.total_tasks} (Mode 1: ${summary.mode1.tasks}, Mode 2: ${summary.mode2.tasks}) |`,
    `| Verification | ${summary.verification.runs} runs · ${summary.verification.duration_ms} ms · ${summary.verification.hits} reused (${fmtPct(summary.verification.hit_rate)}) · ${summary.verification.failures} failed · ${summary.verification.timeouts} timed out |`,
    `| Mode 2 Approval Rate | ${fmtPct(summary.mode2.approval_rate)} (R1 First-Pass: ${fmtPct(summary.mode2.r1_first_pass_rate)}) |`,
    `| RCO Critique Utility (R1→R2 P0 Resolved) | ${fmtPct(summary.mode2.avg_r1_to_r2_resolution_rate)} |`,
    `| Mode 2 Rollback / Takeover Rate | ${fmtPct(summary.mode2.rollback_rate)} / ${fmtPct(summary.mode2.takeover_rate)} |`,
    `| Mode 1 Avg Advisor Calls | ${fmtNum(summary.mode1.avg_advisor_calls)} (Takeover Rate: ${fmtPct(summary.mode1.takeover_rate)}, Immediate \`takeover_now\`: ${summary.mode1.immediate_takeover_now}) |`,
    "",
    "#### Backend / Model Comparison",
    "",
    "| Backend:Model | Tasks | Approved | Takeover | Rollback | Escalate | Avg Rounds | Avg R1 P0 | R1→R2 Resolution |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const row of summary.by_backend_model) {
    lines.push(
      `| \`${row.key}\` | ${row.tasks} | ${row.approved} | ${row.takeover} | ${row.rollback} | ${row.escalate_human} | ${fmtNum(row.avg_review_rounds)} | ${fmtNum(row.avg_r1_p0_count)} | ${fmtPct(row.avg_r1_to_r2_resolution_rate)} |`,
    );
  }

  if (recent.length > 0) {
    lines.push(
      "",
      "#### Recent Tasks",
      "",
      "| Task | Mode | Runner | Rounds/Adv | P0 Δ | Outcome | Duration |",
      "| :--- | :--- | :--- | :--- | :--- | :--- | ---: |",
    );
    for (const r of [...recent].reverse()) {
      const modeShort = r.mode === "advisor_impl" ? "Mode 1" : "Mode 2";
      const runnerLabel = `${r.backend}:${r.model ?? "(default)"}`;
      const effortCol =
        r.mode === "advisor_impl"
          ? `${r.advisor_calls} adv`
          : `R${r.review_rounds}`;
      const p0Delta =
        r.mode === "advisor_impl"
          ? "—"
          : r.r2_p0_count !== null
            ? `${r.r1_p0_count} → ${r.r2_p0_count}`
            : `${r.r1_p0_count}`;
      lines.push(
        `| \`${r.task_id}\` | ${modeShort} | \`${runnerLabel}\` | ${effortCol} | ${p0Delta} | ${r.final_outcome} | ${fmtDuration(r.duration_sec)} |`,
      );
    }
  }

  return lines.join("\n");
}

function renderMiniRingSvg(
  rate: number | null,
  strokeColor: string,
  ariaLabel: string,
): string {
  const r = 15;
  const circ = 2 * Math.PI * r;
  const clamped = rate === null ? 0 : Math.max(0, Math.min(1, rate));
  const dash = clamped * circ;

  return `<svg class="mini-ring" width="38" height="38" viewBox="0 0 38 38" role="img" aria-label="${escapeHtml(ariaLabel)}">
    <circle cx="19" cy="19" r="${r}" fill="none" stroke="var(--secondary, rgba(148,163,184,0.22))" stroke-width="3.5" />
    ${
      clamped > 0
        ? `<circle cx="19" cy="19" r="${r}" fill="none" stroke="${strokeColor}" stroke-width="3.5" stroke-linecap="round"
            stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}"
            transform="rotate(-90 19 19)" />`
        : ""
    }
  </svg>`;
}

function renderModeSplitBarSvg(m1: number, m2: number): string {
  const total = Math.max(1, m1 + m2);
  const w1 = (m1 / total) * 100;
  const w2 = (m2 / total) * 100;
  return `<svg class="bar-svg" width="100%" height="5" role="img" aria-label="Mode 1 vs Mode 2 split">
    <defs><clipPath id="clip-mode-split"><rect x="0" y="0" width="100%" height="5" rx="2.5" ry="2.5" /></clipPath></defs>
    <g clip-path="url(#clip-mode-split)">
      <rect x="0" y="0" width="100%" height="5" fill="var(--secondary, rgba(148,163,184,0.2))" />
      ${m1 > 0 ? `<rect x="0" y="0" width="${w1.toFixed(2)}%" height="5" fill="var(--chart-3, #8b5cf6)" />` : ""}
      ${m2 > 0 ? `<rect x="${w1.toFixed(2)}%" y="0" width="${w2.toFixed(2)}%" height="5" fill="var(--chart-1, #2563eb)" />` : ""}
    </g>
  </svg>`;
}

function renderOutcomeDonut(summary: MetricsSummary): string {
  const total = Math.max(1, summary.total_tasks);
  const approved = summary.by_outcome.approved ?? 0;
  const takeover =
    (summary.by_outcome.takeover_required ?? 0) +
    (summary.by_outcome.takeover_active ?? 0);
  const rollback = summary.by_outcome.rollback_escalate ?? 0;
  const human = summary.by_outcome.escalate_human ?? 0;
  const other = Math.max(0, summary.total_tasks - approved - takeover - rollback - human);

  const items = [
    { label: "Approved", count: approved, color: "var(--success, #16a34a)", sw: "sw-success" },
    { label: "Takeover", count: takeover, color: "var(--warning, #d97706)", sw: "sw-warning" },
    { label: "Rollback", count: rollback, color: "var(--destructive, #dc2626)", sw: "sw-destructive" },
    { label: "Human", count: human, color: "var(--info, #2563eb)", sw: "sw-info" },
    ...(other > 0
      ? [{ label: "Other", count: other, color: "var(--muted-foreground, #64748b)", sw: "sw-muted" }]
      : []),
  ];

  const nonZero = items.filter((i) => i.count > 0);
  const r = 46;
  const circ = 2 * Math.PI * r;
  const gap = nonZero.length > 1 ? 3 : 0;

  let offset = 0;
  const arcs = nonZero
    .map((seg) => {
      const segLen = (seg.count / total) * circ;
      const drawLen = Math.max(1.5, segLen - gap);
      const circle = `<circle cx="62" cy="62" r="${r}" fill="none" stroke="${seg.color}" stroke-width="13"
        stroke-dasharray="${drawLen.toFixed(2)} ${(circ - drawLen).toFixed(2)}"
        stroke-dashoffset="${(-offset).toFixed(2)}"
        transform="rotate(-90 62 62)">
        <title>${escapeHtml(seg.label)}: ${seg.count} (${Math.round((seg.count / total) * 100)}%)</title>
      </circle>`;
      offset += segLen;
      return circle;
    })
    .join("");

  const approvePct = Math.round((approved / total) * 100);

  const legendRows = items
    .map((seg) => {
      const pct = Math.round((seg.count / total) * 100);
      return `<div class="donut-row">
        <span class="c-item"><i class="sw ${seg.sw}"></i>${escapeHtml(seg.label)}</span>
        <span class="donut-nums"><strong>${seg.count}</strong> <span class="muted">${pct}%</span></span>
      </div>`;
    })
    .join("");

  return `<div class="donut-layout">
    <svg class="donut-svg" width="124" height="124" viewBox="0 0 124 124" role="img" aria-label="Overall task outcome distribution">
      <circle cx="62" cy="62" r="${r}" fill="none" stroke="var(--secondary, rgba(148,163,184,0.18))" stroke-width="13" />
      ${arcs}
      <text x="62" y="59" text-anchor="middle" class="donut-big">${approvePct}%</text>
      <text x="62" y="74" text-anchor="middle" class="donut-sub">APPROVED</text>
    </svg>
    <div class="donut-legend">
      ${legendRows}
    </div>
  </div>`;
}

function renderP0ConvergenceSvg(recent: readonly TaskMetricRecord[]): string {
  const mode2 = recent.filter((r) => r.mode === "final_review").slice(-8);
  if (mode2.length === 0) return "";

  const maxObserved = Math.max(
    3,
    ...mode2.map((r) => Math.max(r.r1_p0_count, r.r2_p0_count ?? 0)),
  );
  const yMax = Math.ceil(maxObserved / 2) * 2;

  const W = 680;
  const H = 166;
  const padL = 30;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const yPos = (val: number) => padT + plotH - (val / yMax) * plotH;

  // Horizontal integer gridlines (0, 2, 4, ...)
  const gridStep = yMax <= 6 ? 2 : Math.ceil(yMax / 4);
  const gridLines: string[] = [];
  for (let v = 0; v <= yMax; v += gridStep) {
    const y = yPos(v);
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border, rgba(148,163,184,0.22))" stroke-width="1" ${v > 0 ? 'stroke-dasharray="3 3"' : ""} />`,
      `<text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="axis-lbl">${v}</text>`,
    );
  }

  const colW = plotW / Math.max(1, mode2.length);
  const itemsSvg = mode2
    .map((r, i) => {
      const cx = padL + colW * (i + 0.5);
      const y1 = yPos(r.r1_p0_count);
      const label = escapeHtml(truncateLabel(r.task_id, 11));

      let glyph = "";
      if (r.r2_p0_count === null) {
        if (r.r1_p0_count === 0 && r.final_outcome === "approved") {
          // R1 first-pass clean approval
          glyph = `
            <circle cx="${cx.toFixed(1)}" cy="${y1.toFixed(1)}" r="8" fill="color-mix(in srgb, var(--success, #16a34a) 18%, transparent)" />
            <circle cx="${cx.toFixed(1)}" cy="${y1.toFixed(1)}" r="4.5" fill="var(--success, #16a34a)">
              <title>${escapeHtml(r.task_id)}: R1 First-Pass Approved (0 P0)</title>
            </circle>`;
        } else {
          // Stopped at R1 (e.g., escalate_human)
          const col =
            r.final_outcome === "escalate_human"
              ? "var(--info, #2563eb)"
              : "var(--warning, #d97706)";
          glyph = `
            <circle cx="${cx.toFixed(1)}" cy="${y1.toFixed(1)}" r="5" fill="${col}">
              <title>${escapeHtml(r.task_id)}: Stopped at R1 (${r.r1_p0_count} P0, ${r.final_outcome})</title>
            </circle>`;
        }
      } else {
        const y2 = yPos(r.r2_p0_count);
        const regressed =
          r.r2_p0_count > r.r1_p0_count ||
          r.final_outcome === "rollback_escalate";
        const resolved = r.r2_p0_count === 0 && !regressed;
        const strokeCol = regressed
          ? "var(--destructive, #dc2626)"
          : resolved
            ? "var(--success, #16a34a)"
            : "var(--warning, #d97706)";

        // Vertical connector from R1 to R2 + crisp chevron arrowhead
        const dir = y2 > y1 ? 1 : -1;
        const dist = Math.abs(y2 - y1);
        const arrowLine =
          dist > 6
            ? `<line x1="${cx.toFixed(1)}" y1="${(y1 + dir * 4.5).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${(y2 - dir * 6).toFixed(1)}" stroke="${strokeCol}" stroke-width="2" stroke-linecap="round" />`
            : "";

        glyph = `
          ${arrowLine}
          <circle cx="${cx.toFixed(1)}" cy="${y1.toFixed(1)}" r="4" fill="var(--card, #111827)" stroke="var(--muted-foreground, #94a3b8)" stroke-width="1.8">
            <title>${escapeHtml(r.task_id)}: R1 had ${r.r1_p0_count} P0</title>
          </circle>
          ${regressed ? `<circle cx="${cx.toFixed(1)}" cy="${y2.toFixed(1)}" r="8.5" fill="color-mix(in srgb, var(--destructive, #dc2626) 20%, transparent)" />` : ""}
          <circle cx="${cx.toFixed(1)}" cy="${y2.toFixed(1)}" r="5" fill="${strokeCol}">
            <title>${escapeHtml(r.task_id)}: R1 ${r.r1_p0_count} → R2 ${r.r2_p0_count} P0 (${r.final_outcome})</title>
          </circle>`;
      }

      return `<g>
        ${glyph}
        <text x="${cx.toFixed(1)}" y="${H - 12}" text-anchor="middle" class="axis-lbl">${label}</text>
      </g>`;
    })
    .join("");

  return `<div class="box section">
    <div class="section-head">
      <div>
        <div class="section-title">P0 Convergence Trajectory (Mode 2)</div>
        <div class="section-sub">How effectively Round 2 eliminates Round 1 blockers without regression</div>
      </div>
      <div class="legend">
        <span class="c-item"><i class="ring-dot"></i>R1 P0</span>
        <span class="c-item"><i class="dot-sm sw-success"></i>Resolved (0)</span>
        <span class="c-item"><i class="dot-sm sw-warning"></i>Partial</span>
        <span class="c-item"><i class="dot-sm sw-destructive"></i>Regression</span>
      </div>
    </div>
    <svg class="conv-svg" width="100%" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="P0 blocker convergence from Round 1 to Round 2">
      ${gridLines.join("")}
      ${itemsSvg}
    </svg>
  </div>`;
}

function renderSegmentedOutcomeBarSvg(
  row: BackendModelBreakdown,
  idx: number,
): string {
  const total = Math.max(1, row.tasks);
  const other = Math.max(
    0,
    row.tasks - row.approved - row.takeover - row.rollback - row.escalate_human,
  );
  const segments = [
    { count: row.approved, color: "var(--success, #16a34a)", label: "Approved" },
    { count: row.takeover, color: "var(--warning, #d97706)", label: "Takeover" },
    {
      count: row.rollback,
      color: "var(--destructive, #dc2626)",
      label: "Rollback",
    },
    { count: row.escalate_human, color: "var(--info, #2563eb)", label: "Human" },
    {
      count: other,
      color: "var(--muted-foreground, #64748b)",
      label: "Other",
    },
  ].filter((s) => s.count > 0);

  const W = 400;
  const H = 10;
  const gap = segments.length > 1 ? 3 : 0;
  const usableW = W - gap * (segments.length - 1);

  let x = 0;
  const rects = segments
    .map((seg) => {
      const w = Math.max(4, (seg.count / total) * usableW);
      const rect = `<rect x="${x.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="${H}" rx="3" ry="3" fill="${seg.color}">
        <title>${escapeHtml(row.key)} — ${seg.label}: ${seg.count}/${row.tasks}</title>
      </rect>`;
      x += w + gap;
      return rect;
    })
    .join("");

  return `<svg class="bar-svg" width="100%" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Outcome split ${idx} for ${escapeHtml(row.key)}">
    ${rects}
  </svg>`;
}

function renderResolutionBarSvg(rate: number | null, idSuffix: string): string {
  const pct = rate === null ? 0 : Math.max(0, Math.min(100, rate * 100));
  const fill =
    rate === null
      ? "var(--secondary, rgba(148,163,184,0.2))"
      : rate >= 0.75
        ? "var(--success, #16a34a)"
        : rate >= 0.4
          ? "var(--warning, #d97706)"
          : "var(--destructive, #dc2626)";
  const clipId = `res-${idSuffix.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  return `<svg class="bar-svg" width="100%" height="7" role="img" aria-label="R1 to R2 resolution ${fmtPct(rate)}">
    <defs><clipPath id="${clipId}"><rect x="0" y="0" width="100%" height="7" rx="3.5" ry="3.5" /></clipPath></defs>
    <g clip-path="url(#${clipId})">
      <rect x="0" y="0" width="100%" height="7" fill="var(--secondary, rgba(148,163,184,0.2))" />
      <rect x="0" y="0" width="${pct.toFixed(1)}%" height="7" fill="${fill}" />
    </g>
  </svg>`;
}

/**
 * Generates a self-contained, zero-CDN HTML metrics dashboard designed to blend
 * natively into T3 Code's `html_render` theme CSS variables (`standalone: false`)
 * or open standalone in any desktop/mobile browser (`standalone: true`).
 */
export function renderMetricsHtml(
  summary: MetricsSummary,
  recent: readonly TaskMetricRecord[],
  opts?: { isDemo?: boolean; standalone?: boolean },
): string {
  const isDemo = opts?.isDemo ?? false;
  const standalone = opts?.standalone ?? false;

  const emptyBlock = `
    <div class="box empty-state">
      <div class="empty-title">No closed review-gate tasks recorded yet</div>
      <p class="empty-sub">Run <code>review-gate close</code> after finishing Mode 1 or Mode 2 tasks to populate <code>&lt;git-dir&gt;/agent-gate/metrics.jsonl</code>.</p>
    </div>`;

  const comparisonRows = summary.by_backend_model
    .map((row, idx) => {
      const approvePct = Math.round(
        (row.approved / Math.max(1, row.tasks)) * 100,
      );
      return `
        <div class="model-row">
          <div class="model-head">
            <div class="model-name">
              <span class="backend-tag">${escapeHtml(row.backend)}</span>
              <code class="model-id">${escapeHtml(row.model)}</code>
            </div>
            <div class="model-counts">
              <span><strong>${row.tasks}</strong> tasks</span>
              <span class="dot">·</span>
              <span class="txt-success"><strong>${approvePct}%</strong> ok</span>
              <span class="dot">·</span>
              <span>R1 P0 <strong>${fmtNum(row.avg_r1_p0_count, 1)}</strong></span>
            </div>
          </div>
          ${renderSegmentedOutcomeBarSvg(row, idx)}
          <div class="model-foot">
            <div class="mini-counts">
              <span class="c-item"><i class="sw sw-success"></i>${row.approved}</span>
              <span class="c-item"><i class="sw sw-warning"></i>${row.takeover}</span>
              <span class="c-item"><i class="sw sw-destructive"></i>${row.rollback}</span>
              <span class="c-item"><i class="sw sw-info"></i>${row.escalate_human}</span>
            </div>
            <div class="res-meter">
              <span class="res-label">Utility <strong>${fmtPct(row.avg_r1_to_r2_resolution_rate)}</strong></span>
              <div class="res-bar-wrap">${renderResolutionBarSvg(row.avg_r1_to_r2_resolution_rate, `${idx}-${row.key}`)}</div>
            </div>
          </div>
        </div>`;
    })
    .join("");

  const recentOrdered = [...recent].reverse();
  const m1RecentCount = recentOrdered.filter(
    (r) => r.mode === "advisor_impl",
  ).length;
  const m2RecentCount = recentOrdered.filter(
    (r) => r.mode === "final_review",
  ).length;
  const issueRecentCount = recentOrdered.filter(
    (r) => outcomeTone(r.final_outcome).isIssue,
  ).length;

  const recentRows = recentOrdered
    .map((r) => {
      const modeBadge =
        r.mode === "advisor_impl"
          ? `<span class="pill pill-mode1">M1 Advisor</span>`
          : `<span class="pill pill-mode2">M2 Review</span>`;
      const tone = outcomeTone(r.final_outcome);
      const stepsText =
        r.mode === "advisor_impl"
          ? `${r.advisor_calls} call${r.advisor_calls === 1 ? "" : "s"}`
          : `R${r.review_rounds}`;
      const p0Text =
        r.mode === "advisor_impl"
          ? "—"
          : r.r2_p0_count !== null
            ? `${r.r1_p0_count} → ${r.r2_p0_count}`
            : `${r.r1_p0_count}`;
      const p0ToneClass =
        r.mode === "final_review" && r.r2_p0_count !== null
          ? r.r2_p0_count > r.r1_p0_count
            ? "txt-destructive"
            : r.r2_p0_count === 0
              ? "txt-success"
              : "txt-warning"
          : "";
      const runnerText = `${r.backend}:${r.model ?? "default"}`;

      return `
        <tr data-mode="${r.mode}" data-issue="${tone.isIssue ? "1" : "0"}">
          <td><code class="task-code">${escapeHtml(r.task_id)}</code></td>
          <td>${modeBadge}</td>
          <td><code class="runner-code">${escapeHtml(runnerText)}</code></td>
          <td class="num">${escapeHtml(stepsText)}</td>
          <td class="num ${p0ToneClass}">${escapeHtml(p0Text)}</td>
          <td><span class="pill ${tone.cssClass}">${escapeHtml(tone.label)}</span></td>
          <td class="num muted">${escapeHtml(fmtDuration(r.duration_sec))}</td>
        </tr>`;
    })
    .join("");

  const p0ChartHtml = renderP0ConvergenceSvg(recent);

  const bodyContent =
    summary.total_tasks === 0
      ? emptyBlock
      : `
    ${isDemo ? `<div class="demo-note">Sample preview data — real telemetry populates automatically in <code>&lt;git-dir&gt;/agent-gate/metrics.jsonl</code> on <code>review-gate close</code>.</div>` : ""}

    <div class="kpi-grid">
      <div class="box kpi">
        <div class="kpi-top">
          <div>
            <div class="kpi-label">Closed Tasks</div>
            <div class="kpi-value">${summary.total_tasks}</div>
          </div>
        </div>
        <div class="kpi-bar">${renderModeSplitBarSvg(summary.mode1.tasks, summary.mode2.tasks)}</div>
        <div class="kpi-sub">M1: ${summary.mode1.tasks} · M2: ${summary.mode2.tasks}</div>
      </div>
      <div class="box kpi">
        <div class="kpi-top">
          <div>
            <div class="kpi-label">M2 Approval</div>
            <div class="kpi-value txt-success">${fmtPct(summary.mode2.approval_rate)}</div>
          </div>
          ${renderMiniRingSvg(summary.mode2.approval_rate, "var(--success, #16a34a)", `Mode 2 Approval ${fmtPct(summary.mode2.approval_rate)}`)}
        </div>
        <div class="kpi-sub">R1 First-Pass: ${fmtPct(summary.mode2.r1_first_pass_rate)}</div>
      </div>
      <div class="box kpi">
        <div class="kpi-top">
          <div>
            <div class="kpi-label">RCO Utility</div>
            <div class="kpi-value txt-chart">${fmtPct(summary.mode2.avg_r1_to_r2_resolution_rate)}</div>
          </div>
          ${renderMiniRingSvg(summary.mode2.avg_r1_to_r2_resolution_rate, "var(--chart-1, #2563eb)", `RCO Critique Utility ${fmtPct(summary.mode2.avg_r1_to_r2_resolution_rate)}`)}
        </div>
        <div class="kpi-sub">R1→R2 · Rollback ${fmtPct(summary.mode2.rollback_rate)}</div>
      </div>
      <div class="box kpi">
        <div class="kpi-top">
          <div>
            <div class="kpi-label">M1 Advisor</div>
            <div class="kpi-value">${fmtNum(summary.mode1.avg_advisor_calls, 1)}</div>
          </div>
          <span class="kpi-badge">${summary.mode1.immediate_takeover_now} fast</span>
        </div>
        <div class="kpi-sub">Avg Calls · Takeover ${fmtPct(summary.mode1.takeover_rate)}</div>
      </div>
    </div>

    <div class="box section">
      <div class="section-title">Verification</div>
      <div class="kpi-sub">${summary.verification.runs} runs · ${summary.verification.duration_ms} ms · ${summary.verification.hits} reused (${fmtPct(summary.verification.hit_rate)}) · ${summary.verification.failures} failed · ${summary.verification.timeouts} timed out</div>
    </div>

    <div class="two-col">
      <div class="box section outcome-card">
        <div class="section-head">
          <div class="section-title">Outcome Mix</div>
          <div class="section-meta">${summary.total_tasks} total</div>
        </div>
        ${renderOutcomeDonut(summary)}
        <div class="outcome-foot">
          <div class="mini-stat">
            <span class="mini-stat-k">Avg R1 P0</span>
            <strong class="mini-stat-v">${fmtNum(summary.mode2.avg_r1_p0_count, 1)}</strong>
          </div>
          <div class="mini-stat">
            <span class="mini-stat-k">R1 First-Pass</span>
            <strong class="mini-stat-v txt-success">${fmtPct(summary.mode2.r1_first_pass_rate)}</strong>
          </div>
          <div class="mini-stat">
            <span class="mini-stat-k">M2 Rollback</span>
            <strong class="mini-stat-v txt-destructive">${fmtPct(summary.mode2.rollback_rate)}</strong>
          </div>
        </div>
      </div>

      <div class="box section">
        <div class="section-head">
          <div class="section-title">Model Comparison</div>
          <div class="legend">
            <span class="c-item"><i class="sw sw-success"></i>Ok</span>
            <span class="c-item"><i class="sw sw-warning"></i>Take</span>
            <span class="c-item"><i class="sw sw-destructive"></i>Roll</span>
            <span class="c-item"><i class="sw sw-info"></i>Hum</span>
          </div>
        </div>
        <div class="model-list">
          ${comparisonRows}
        </div>
      </div>
    </div>

    ${p0ChartHtml}

    ${
      recent.length > 0
        ? `<div class="box section">
      <div class="section-head">
        <div class="section-title">Recent Closed Tasks</div>
        <div class="filter-tabs" role="tablist" aria-label="Filter recent tasks">
          <button type="button" class="tab active" data-filter="all">All (${recentOrdered.length})</button>
          <button type="button" class="tab" data-filter="advisor_impl">M1 (${m1RecentCount})</button>
          <button type="button" class="tab" data-filter="final_review">M2 (${m2RecentCount})</button>
          <button type="button" class="tab" data-filter="issues">Escalated (${issueRecentCount})</button>
        </div>
      </div>
      <div class="table-wrap">
        <table id="rg-recent-table">
          <thead>
            <tr>
              <th>Task</th>
              <th>Mode</th>
              <th>Runner</th>
              <th class="num">Steps</th>
              <th class="num">P0 Δ</th>
              <th>Outcome</th>
              <th class="num">Time</th>
            </tr>
          </thead>
          <tbody>
            ${recentRows}
          </tbody>
        </table>
      </div>
    </div>`
        : ""
    }`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>review-gate Metrics</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    color: var(--foreground, #0f172a);
    font-size: 13px;
    line-height: 1.45;
  }
  code {
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
    font-size: 11.5px;
    background: var(--code-background, rgba(148, 163, 184, 0.14));
    padding: 1px 5px;
    border-radius: 4px;
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .demo-note {
    font-size: 11.5px;
    color: var(--muted-foreground, #64748b);
    padding: 7px 12px;
    border-radius: var(--radius, 8px);
    background: var(--secondary, rgba(148, 163, 184, 0.12));
    border: 1px solid var(--border, rgba(148, 163, 184, 0.25));
  }
  .box {
    background: var(--card, rgba(148, 163, 184, 0.08));
    color: var(--card-foreground, inherit);
    border: 1px solid var(--border, rgba(148, 163, 184, 0.25));
    border-radius: var(--radius, 10px);
    padding: 16px;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
  }
  .two-col {
    display: grid;
    grid-template-columns: minmax(0, 5fr) minmax(0, 7fr);
    gap: 12px;
  }
  @media (max-width: 640px) {
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .two-col { grid-template-columns: minmax(0, 1fr); }
  }
  .kpi {
    padding: 13px 14px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 6px;
  }
  .kpi-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .kpi-label {
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--muted-foreground, #64748b);
  }
  .kpi-value {
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.15;
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
  }
  .kpi-bar { margin: 2px 0; }
  .kpi-sub {
    font-size: 11px;
    color: var(--muted-foreground, #64748b);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kpi-badge {
    font-size: 10.5px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--warning-surface, color-mix(in srgb, var(--warning, #d97706) 16%, transparent));
    color: var(--warning, #d97706);
    white-space: nowrap;
  }
  .mini-ring { flex-shrink: 0; }
  .txt-success { color: var(--success, #16a34a); }
  .txt-warning { color: var(--warning, #d97706); }
  .txt-destructive { color: var(--destructive, #dc2626); }
  .txt-chart { color: var(--chart-1, var(--primary, #2563eb)); }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 12px;
  }
  .section-title {
    font-size: 13px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .section-sub {
    font-size: 11px;
    color: var(--muted-foreground, #64748b);
    margin-top: 1px;
  }
  .section-meta {
    font-size: 11.5px;
    color: var(--muted-foreground, #64748b);
  }
  .legend, .mini-counts {
    display: flex;
    align-items: center;
    gap: 9px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--muted-foreground, #64748b);
  }
  .c-item {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .sw {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    flex-shrink: 0;
  }
  .dot-sm {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .ring-dot {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    border: 1.8px solid var(--muted-foreground, #94a3b8);
    flex-shrink: 0;
  }
  .sw-success { background: var(--success, #16a34a); }
  .sw-warning { background: var(--warning, #d97706); }
  .sw-destructive { background: var(--destructive, #dc2626); }
  .sw-info { background: var(--info, #2563eb); }
  .sw-muted { background: var(--muted-foreground, #64748b); }

  /* Donut chart */
  .outcome-card {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .outcome-foot {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
    margin-top: 14px;
    padding-top: 12px;
    border-top: 1px solid var(--border, rgba(148, 163, 184, 0.18));
  }
  .mini-stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .mini-stat-k {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: var(--muted-foreground, #64748b);
  }
  .mini-stat-v {
    font-size: 14px;
    font-variant-numeric: tabular-nums;
  }
  .donut-layout {
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .donut-svg { flex-shrink: 0; }
  .donut-big {
    font-size: 20px;
    font-weight: 700;
    fill: var(--foreground, #0f172a);
    font-variant-numeric: tabular-nums;
  }
  .donut-sub {
    font-size: 8.5px;
    font-weight: 650;
    letter-spacing: 0.08em;
    fill: var(--muted-foreground, #64748b);
  }
  .donut-legend {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .donut-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 12px;
    gap: 8px;
  }
  .donut-nums {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  /* Model comparison */
  .model-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .model-row {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border, rgba(148, 163, 184, 0.18));
  }
  .model-row:last-child {
    padding-bottom: 0;
    border-bottom: none;
  }
  .model-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .model-name {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .backend-tag {
    font-size: 9.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--secondary, rgba(148, 163, 184, 0.16));
    color: var(--foreground, inherit);
  }
  .model-id { font-weight: 600; background: transparent; padding: 0; font-size: 12px; }
  .task-code, .runner-code { background: transparent; padding: 0; }
  .model-counts {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--muted-foreground, #64748b);
    font-variant-numeric: tabular-nums;
  }
  .dot { opacity: 0.45; }
  .bar-svg, .conv-svg { display: block; }
  .model-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 1px;
  }
  .res-meter {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 170px;
    flex-shrink: 0;
  }
  .res-label {
    font-size: 11px;
    color: var(--muted-foreground, #64748b);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    width: 78px;
    text-align: right;
  }
  .res-bar-wrap { flex: 1; }

  /* Convergence SVG */
  .axis-lbl {
    font-size: 10.5px;
    fill: var(--muted-foreground, #64748b);
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  }

  /* Filter tabs */
  .filter-tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 7px;
    background: var(--secondary, rgba(148, 163, 184, 0.14));
  }
  .tab {
    appearance: none;
    border: none;
    background: transparent;
    color: var(--muted-foreground, #64748b);
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    padding: 3px 8px;
    border-radius: 5px;
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease;
  }
  .tab:hover { color: var(--foreground, inherit); }
  .tab.active {
    background: var(--card, #ffffff);
    color: var(--foreground, inherit);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
  }

  /* Table */
  .table-wrap { overflow-x: auto; }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }
  th {
    text-align: left;
    font-size: 10.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: var(--muted-foreground, #64748b);
    padding: 6px 8px;
    border-bottom: 1px solid var(--border, rgba(148, 163, 184, 0.25));
    white-space: nowrap;
  }
  td {
    padding: 7px 8px;
    border-bottom: 1px solid var(--border, rgba(148, 163, 184, 0.14));
    white-space: nowrap;
  }
  tbody tr:hover { background: var(--secondary, rgba(148, 163, 184, 0.07)); }
  tr:last-child td { border-bottom: none; }
  tr[data-hidden="1"] { display: none; }
  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .muted { color: var(--muted-foreground, #64748b); }
  .pill {
    display: inline-block;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1.5;
  }
  .pill-success {
    background: color-mix(in srgb, var(--success, #16a34a) 16%, transparent);
    color: var(--success, #16a34a);
  }
  .pill-warning {
    background: var(--warning-surface, color-mix(in srgb, var(--warning, #d97706) 16%, transparent));
    color: var(--warning, #d97706);
  }
  .pill-destructive {
    background: var(--destructive-surface, color-mix(in srgb, var(--destructive, #dc2626) 16%, transparent));
    color: var(--destructive, #dc2626);
  }
  .pill-info {
    background: color-mix(in srgb, var(--info, #2563eb) 16%, transparent);
    color: var(--info, #2563eb);
  }
  .pill-muted {
    background: var(--secondary, rgba(148, 163, 184, 0.18));
    color: var(--muted-foreground, #64748b);
  }
  .pill-mode1 {
    background: color-mix(in srgb, var(--chart-3, #8b5cf6) 15%, transparent);
    color: var(--chart-3, #8b5cf6);
  }
  .pill-mode2 {
    background: color-mix(in srgb, var(--chart-1, #2563eb) 15%, transparent);
    color: var(--chart-1, #2563eb);
  }
  .empty-state {
    text-align: center;
    padding: 28px 16px;
  }
  .empty-title {
    font-weight: 650;
    font-size: 14px;
    margin-bottom: 6px;
  }
  .empty-sub {
    margin: 0;
    font-size: 12px;
    color: var(--muted-foreground, #64748b);
  }${
    standalone
      ? `
  /* Standalone browser layout & system dark-mode support (omitted in T3 Code inline mode) */
  body {
    background: #f8fafc;
    padding: 28px 18px;
  }
  .stack {
    max-width: 820px;
    margin: 0 auto;
  }
  .box {
    background: #ffffff;
    border-color: #e2e8f0;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --foreground: #e2e8f0;
      --muted-foreground: #94a3b8;
      --card: #111827;
      --card-foreground: #e2e8f0;
      --secondary: rgba(148, 163, 184, 0.16);
      --border: rgba(148, 163, 184, 0.22);
      --code-background: rgba(148, 163, 184, 0.15);
      --success: #22c55e;
      --warning: #f59e0b;
      --destructive: #ef4444;
      --info: #3b82f6;
      --chart-1: #3b82f6;
      --chart-3: #a78bfa;
    }
    body {
      background: #0b0f19;
    }
    .box {
      background: #111827;
      border-color: rgba(148, 163, 184, 0.2);
    }
  }`
      : ""
  }
</style>
</head>
<body>
  <div class="stack">
    ${bodyContent}
  </div>
  <script>
    (function () {
      const tabs = document.querySelectorAll('.filter-tabs .tab');
      const rows = document.querySelectorAll('#rg-recent-table tbody tr');
      if (!tabs.length || !rows.length) return;
      tabs.forEach((tab) => {
        tab.addEventListener('click', () => {
          tabs.forEach((t) => t.classList.remove('active'));
          tab.classList.add('active');
          const filter = tab.getAttribute('data-filter');
          rows.forEach((row) => {
            const mode = row.getAttribute('data-mode');
            const isIssue = row.getAttribute('data-issue') === '1';
            const show =
              filter === 'all' ||
              (filter === 'issues' ? isIssue : mode === filter);
            row.setAttribute('data-hidden', show ? '0' : '1');
          });
        });
      });
    })();
  </script>
</body>
</html>
`;
}
