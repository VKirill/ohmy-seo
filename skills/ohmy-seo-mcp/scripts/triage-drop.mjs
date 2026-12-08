#!/usr/bin/env node

import {
  directAuthArgs,
  extractCounterIdsFromHealth,
  fmtNum,
  isCliEntrypoint,
  normalizeCommonOptions,
  resolveComparisonWindow,
  runCli,
  runStage,
} from "./lib/common.mjs";
import {
  formatCsv,
  formatCurrency,
  formatJson,
  formatMarkdownTable,
  formatPct,
  formatSignedDelta,
} from "./lib/formatters.mjs";

const SCRIPT_NAME = "triage-drop";

const USAGE = `Usage: triage-drop.mjs [options]

Investigate a Yandex Direct traffic, clicks, cost, or conversion drop.
Orchestrates account_health, compare_periods (campaign/slot/geo), audit_bids,
and Direct<->Metrika tracking reconciliation.

Options:
  --account <label>       Account label from list_accounts
  --client-login <login>  Agency Client-Login header
  --from <YYYY-MM-DD>     Current period start (default: last 7 days)
  --to <YYYY-MM-DD>       Current period end (default: Moscow yesterday)
  --compare-from <date>   Baseline period start (default: preceding equal window)
  --compare-to <date>     Baseline period end
  --campaigns <ids>       Comma-separated campaign IDs
  --counter-id <id>       Yandex Metrika counter ID (auto-detected if omitted)
  --goals <ids>           Comma-separated Metrika goal IDs
  --format <md|json|csv>  Output format (default: md)
  --out <path>            Write report to file instead of stdout
  --stdio                 Use local stdio MCP transport instead of HTTP
  --url <url>             Override Streamable HTTP MCP URL
  --token <token>         Override MCP Bearer token
  --verbose               Enable debug logs on stderr
  -h, --help              Show this help message

Examples:
  node skills/ohmy-seo-mcp/scripts/triage-drop.mjs --account main --format md
  node skills/ohmy-seo-mcp/scripts/triage-drop.mjs --from 2025-11-27 --to 2025-12-03 --compare-from 2025-11-20 --compare-to 2025-11-26
  node skills/ohmy-seo-mcp/scripts/triage-drop.mjs --campaigns 101,102 --counter-id 54918634 --format json
`;

function formatEntityLabel(keyObj, dimension) {
  if (!keyObj || typeof keyObj !== "object") return "Unknown";
  if (dimension === "campaign") {
    const id = keyObj.CampaignId ?? "";
    const name = keyObj.CampaignName ?? "";
    return name ? `${name} (#${id})` : `#${id}`;
  }
  if (dimension === "slot") {
    return String(keyObj.Slot ?? "Unknown");
  }
  if (dimension === "geo") {
    return String(keyObj.LocationOfPresenceName ?? "Unknown");
  }
  return Object.values(keyObj).filter(Boolean).join(" / ") || "Unknown";
}

function buildRootCauses({ health, cmpCampaign, cmpSlot, cmpGeo, bids, reconcile }) {
  const causes = [];

  if (health) {
    const alerts = Array.isArray(health.alerts) ? health.alerts : [];
    for (const alert of alerts) {
      causes.push({
        severity: alert.severity || "medium",
        source: "account_health",
        code: alert.code || "ALERT",
        title: alert.campaign_name ? `${alert.code} (${alert.campaign_name})` : String(alert.code || "Alert"),
        detail: alert.message || "",
      });
    }

    const tightBudgets = Array.isArray(health.tight_budgets) ? health.tight_budgets : [];
    for (const tb of tightBudgets) {
      const alreadyListed = alerts.some(
        (a) => a.code === "TIGHT_BUDGET" && Number(a.campaign_id) === Number(tb.campaign_id),
      );
      if (!alreadyListed) {
        causes.push({
          severity: "high",
          source: "account_health",
          code: "TIGHT_BUDGET",
          title: `Tight daily budget (${tb.campaign_name || tb.campaign_id})`,
          detail: `Budget ${tb.effective_daily_budget} vs avg CPC ${tb.avg_cpc} (recommended min ${tb.recommended_min_daily_budget ?? "n/a"}, utilization ${tb.utilization_pct ?? "n/a"}%).`,
        });
      }
    }

    const mod = health.moderation_issues;
    if (mod && Number(mod.rejected_count) > 0 && !alerts.some((a) => a.code === "REJECTED_ADS")) {
      causes.push({
        severity: "high",
        source: "account_health",
        code: "REJECTED_ADS",
        title: `${mod.rejected_count} rejected ad(s)`,
        detail: `Rejected ads detected across active campaigns.`,
      });
    }

    const rarely = Array.isArray(health.rarely_served_groups) ? health.rarely_served_groups : [];
    if (rarely.length > 0 && !alerts.some((a) => a.code === "RARELY_SERVED_GROUPS")) {
      causes.push({
        severity: "medium",
        source: "account_health",
        code: "RARELY_SERVED_GROUPS",
        title: `${rarely.length} RARELY_SERVED ad group(s)`,
        detail: `Groups with low forecast impressions are throttled by Direct.`,
      });
    }
  }

  if (reconcile && reconcile.suspected_break_date) {
    causes.push({
      severity: "high",
      source: "metrika_reconcile",
      code: "TRACKING_CLIFF",
      title: `Metrika tracking cliff starting ${reconcile.suspected_break_date}`,
      detail: `Visit-to-click ratio dropped from baseline ${reconcile.baseline_ratio ?? "n/a"} to recent ${reconcile.recent_ratio ?? "n/a"}.`,
    });
  } else if (reconcile && Array.isArray(reconcile.anomalies)) {
    for (const anomaly of reconcile.anomalies) {
      if (anomaly.severity === "high" || anomaly.severity === "medium") {
        causes.push({
          severity: anomaly.severity,
          source: "metrika_reconcile",
          code: anomaly.code || "TRACKING_ANOMALY",
          title: anomaly.date ? `${anomaly.code} (${anomaly.date})` : String(anomaly.code || "Tracking anomaly"),
          detail: anomaly.message || "",
        });
      }
    }
  }

  if (cmpSlot && Array.isArray(cmpSlot.top_drops) && cmpSlot.top_drops.length > 0) {
    const topSlot = cmpSlot.top_drops[0];
    const slotName = formatEntityLabel(topSlot.key, "slot");
    const clicksDiff = topSlot.delta?.clicks?.diff;
    const clicksPct = topSlot.delta?.clicks?.pct_change;
    causes.push({
      severity: "medium",
      source: "compare_slot",
      code: "SLOT_SHIFT",
      title: `Placement slot drop: ${slotName}`,
      detail: `Clicks ${formatSignedDelta(clicksDiff)} (${clicksPct !== null && clicksPct !== undefined ? formatSignedDelta(clicksPct, "%") : "n/a"}).`,
    });
  }

  if (cmpGeo && Array.isArray(cmpGeo.top_drops) && cmpGeo.top_drops.length > 0) {
    const topGeo = cmpGeo.top_drops[0];
    const geoName = formatEntityLabel(topGeo.key, "geo");
    const clicksDiff = topGeo.delta?.clicks?.diff;
    const clicksPct = topGeo.delta?.clicks?.pct_change;
    causes.push({
      severity: "medium",
      source: "compare_geo",
      code: "GEO_DROP",
      title: `Top regional drop: ${geoName}`,
      detail: `Clicks ${formatSignedDelta(clicksDiff)} (${clicksPct !== null && clicksPct !== undefined ? formatSignedDelta(clicksPct, "%") : "n/a"}).`,
    });
  }

  if (cmpCampaign && Array.isArray(cmpCampaign.top_drops) && cmpCampaign.top_drops.length > 0) {
    const topCamp = cmpCampaign.top_drops[0];
    const campName = formatEntityLabel(topCamp.key, "campaign");
    const clicksDiff = topCamp.delta?.clicks?.diff;
    const costDiff = topCamp.delta?.cost?.diff;
    causes.push({
      severity: "medium",
      source: "compare_campaign",
      code: "CAMPAIGN_DROP",
      title: `Largest campaign drop: ${campName}`,
      detail: `Clicks ${formatSignedDelta(clicksDiff)}, cost ${formatSignedDelta(costDiff)}.`,
    });
  }

  if (bids && bids.summary_buckets) {
    const b = bids.summary_buckets;
    if (Number(b.under_target) > 0) {
      const share = Number(b.managed) > 0 ? ((Number(b.under_target) / Number(b.managed)) * 100).toFixed(1) : "0";
      causes.push({
        severity: Number(b.under_85) > 0 ? "high" : "medium",
        source: "audit_bids",
        code: "UNDER_TARGET_BIDS",
        title: `${b.under_target}/${b.managed} managed keywords (${share}%) below ${bids.target_volume ?? 95}% traffic volume`,
        detail: `Under 85%: ${b.under_85 ?? 0}, zero volume: ${b.zero ?? 0}, overpaid: ${b.overpaid ?? 0}.`,
      });
    }
  }

  const rank = { high: 0, medium: 1, info: 2 };
  causes.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
  return causes;
}

function buildCsvRows(report) {
  const rows = [];
  for (const [dim, cmp] of [
    ["campaign", report.comparisons.campaign],
    ["slot", report.comparisons.slot],
    ["geo", report.comparisons.geo],
  ]) {
    const drops = Array.isArray(cmp?.top_drops) ? cmp.top_drops : [];
    for (const item of drops) {
      rows.push({
        dimension: dim,
        entity: formatEntityLabel(item.key, dim),
        clicks_a: item.period_a?.clicks ?? "",
        clicks_b: item.period_b?.clicks ?? "",
        clicks_diff: item.delta?.clicks?.diff ?? "",
        clicks_pct: item.delta?.clicks?.pct_change ?? "",
        cost_a: item.period_a?.cost ?? "",
        cost_b: item.period_b?.cost ?? "",
        cost_diff: item.delta?.cost?.diff ?? "",
        conversions_diff: item.delta?.conversions?.diff ?? "",
      });
    }
  }
  return rows;
}

function renderMarkdown(report) {
  const lines = [];
  const currency = report.currency || "RUB";

  lines.push("# Traffic / Conversion Drop Triage Report");
  lines.push("");
  lines.push(
    `- **Current period:** ${report.period.current.from} .. ${report.period.current.to} (${report.period.current.days}d)`,
  );
  lines.push(
    `- **Baseline period:** ${report.period.baseline.from} .. ${report.period.baseline.to} (${report.period.baseline.days}d)`,
  );
  if (report.counter_id) {
    lines.push(`- **Metrika counter:** ${report.counter_id}`);
  }
  lines.push("");

  lines.push("## 1. Prioritized Root Causes");
  lines.push("");
  if (report.root_causes.length === 0) {
    lines.push("No significant anomalies or structural alerts detected.");
  } else {
    for (const c of report.root_causes) {
      lines.push(`- **[${String(c.severity).toUpperCase()}] ${c.title}** (${c.source}): ${c.detail}`);
    }
  }
  lines.push("");

  const cmpCamp = report.comparisons.campaign;
  if (cmpCamp && cmpCamp.totals_a && cmpCamp.totals_b && cmpCamp.total_delta) {
    lines.push("## 2. Overall Period-over-Period Summary");
    lines.push("");
    const ta = cmpCamp.totals_a;
    const tb = cmpCamp.totals_b;
    const td = cmpCamp.total_delta;
    lines.push(
      formatMarkdownTable(
        ["Metric", "Baseline", "Current", "Diff", "Change %"],
        [
          [
            "Impressions",
            fmtNum(ta.impressions),
            fmtNum(tb.impressions),
            formatSignedDelta(td.impressions?.diff),
            td.impressions?.pct_change !== null && td.impressions?.pct_change !== undefined
              ? formatSignedDelta(td.impressions.pct_change, "%")
              : "—",
          ],
          [
            "Clicks",
            fmtNum(ta.clicks),
            fmtNum(tb.clicks),
            formatSignedDelta(td.clicks?.diff),
            td.clicks?.pct_change !== null && td.clicks?.pct_change !== undefined
              ? formatSignedDelta(td.clicks.pct_change, "%")
              : "—",
          ],
          [
            "Cost",
            formatCurrency(ta.cost, currency),
            formatCurrency(tb.cost, currency),
            formatSignedDelta(td.cost?.diff),
            td.cost?.pct_change !== null && td.cost?.pct_change !== undefined
              ? formatSignedDelta(td.cost.pct_change, "%")
              : "—",
          ],
          [
            "Avg CPC",
            formatCurrency(ta.avg_cpc, currency),
            formatCurrency(tb.avg_cpc, currency),
            formatSignedDelta(td.avg_cpc?.diff),
            td.avg_cpc?.pct_change !== null && td.avg_cpc?.pct_change !== undefined
              ? formatSignedDelta(td.avg_cpc.pct_change, "%")
              : "—",
          ],
          [
            "Conversions",
            fmtNum(ta.conversions),
            fmtNum(tb.conversions),
            formatSignedDelta(td.conversions?.diff),
            td.conversions?.pct_change !== null && td.conversions?.pct_change !== undefined
              ? formatSignedDelta(td.conversions.pct_change, "%")
              : "—",
          ],
        ],
        { align: ["left", "right", "right", "right", "right"] },
      ),
    );
    lines.push("");
  }

  lines.push("## 3. Account Health & Structural Diagnostics");
  lines.push("");
  const health = report.account_health;
  if (!health) {
    lines.push("_Account health stage unavailable._");
  } else {
    const hs = health.summary || {};
    lines.push(
      `Active campaigns inspected: **${hs.active_campaigns_inspected ?? "—"}** / ${hs.campaigns_total ?? "—"} | Alerts: **${hs.alerts_count ?? 0}** | Tight budgets: **${hs.tight_budgets_count ?? 0}** | Rejected ads: **${hs.rejected_ads_count ?? 0}** | Rarely-served groups: **${hs.rarely_served_groups_count ?? 0}** | Negative modifiers: **${hs.negative_modifiers_count ?? 0}**`,
    );
    lines.push("");

    if (Array.isArray(health.tight_budgets) && health.tight_budgets.length > 0) {
      lines.push("### Tight Budgets");
      lines.push("");
      lines.push(
        formatMarkdownTable(
          ["Campaign", "Daily Budget", "Avg CPC", "Min Recommended", "Recent Spend/d", "Util %", "Reasons"],
          health.tight_budgets.map((tb) => [
            `${tb.campaign_name || tb.campaign_id} (#${tb.campaign_id})`,
            formatCurrency(tb.effective_daily_budget, currency),
            formatCurrency(tb.avg_cpc, currency),
            tb.recommended_min_daily_budget !== null && tb.recommended_min_daily_budget !== undefined
              ? formatCurrency(tb.recommended_min_daily_budget, currency)
              : "—",
            formatCurrency(tb.recent_daily_spend, currency),
            tb.utilization_pct !== null && tb.utilization_pct !== undefined ? formatPct(tb.utilization_pct, { decimals: 1 }) : "—",
            Array.isArray(tb.reasons) ? tb.reasons.join(", ") : "—",
          ]),
          { align: ["left", "right", "right", "right", "right", "right", "left"] },
        ),
      );
      lines.push("");
    }
  }

  for (const [dim, title] of [
    ["campaign", "Campaign Drops"],
    ["slot", "Slot Drops"],
    ["geo", "Geo Drops"],
  ]) {
    const cmp = report.comparisons[dim];
    lines.push(`### ${title}`);
    lines.push("");
    if (!cmp) {
      lines.push(`_${title} comparison unavailable._`);
      lines.push("");
      continue;
    }
    const drops = Array.isArray(cmp.top_drops) ? cmp.top_drops.slice(0, 15) : [];
    lines.push(
      formatMarkdownTable(
        ["Entity", "Baseline Clicks", "Current Clicks", "Clicks Diff", "Clicks %", "Cost Diff", "Conv Diff"],
        drops.map((d) => [
          formatEntityLabel(d.key, dim),
          fmtNum(d.period_a?.clicks),
          fmtNum(d.period_b?.clicks),
          formatSignedDelta(d.delta?.clicks?.diff),
          d.delta?.clicks?.pct_change !== null && d.delta?.clicks?.pct_change !== undefined
            ? formatSignedDelta(d.delta.clicks.pct_change, "%")
            : "—",
          formatSignedDelta(d.delta?.cost?.diff),
          formatSignedDelta(d.delta?.conversions?.diff),
        ]),
        {
          align: ["left", "right", "right", "right", "right", "right", "right"],
          emptyText: `No negative ${dim} drops detected.`,
        },
      ),
    );
    lines.push("");
  }

  lines.push("## 4. Bid Coverage Audit");
  lines.push("");
  const bids = report.audit_bids;
  if (!bids) {
    lines.push("_Bid audit stage unavailable._");
  } else {
    const sb = bids.summary_buckets || {};
    lines.push(
      `Target volume: **${bids.target_volume ?? 95}%** | Managed: **${sb.managed ?? 0}** | Under target: **${sb.under_target ?? 0}** | Under 85%: **${sb.under_85 ?? 0}** | Zero: **${sb.zero ?? 0}** | Overpaid: **${sb.overpaid ?? 0}**`,
    );
    lines.push("");
    const byCamp = Array.isArray(bids.by_campaign) ? bids.by_campaign.slice(0, 15) : [];
    if (byCamp.length > 0) {
      lines.push(
        formatMarkdownTable(
          ["Campaign", "Managed", "Under Target", "Under 85%", "Zero", "Overpaid", "Max Gap"],
          byCamp.map((c) => [
            `${c.campaign_name} (#${c.campaign_id})`,
            fmtNum(c.managed),
            fmtNum(c.under_target),
            fmtNum(c.under_85),
            fmtNum(c.zero),
            fmtNum(c.overpaid),
            formatPct(c.max_gap_to_target, { decimals: 0 }),
          ]),
          { align: ["left", "right", "right", "right", "right", "right", "right"] },
        ),
      );
      lines.push("");
    }
  }

  lines.push("## 5. Direct <-> Metrika Tracking Reconciliation");
  lines.push("");
  const rec = report.metrika_reconcile;
  if (!rec) {
    lines.push("_Metrika reconciliation skipped or unavailable._");
  } else {
    const ov = rec.overall || {};
    lines.push(
      `- **Counter ID:** ${rec.counter_id ?? report.counter_id ?? "—"} | **Suspected break date:** ${rec.suspected_break_date ?? "none"}`,
    );
    lines.push(
      `- **Direct clicks:** ${fmtNum(ov.direct_clicks)} | **Metrika visits:** ${fmtNum(ov.metrika_visits)} | **Overall visit/click ratio:** ${ov.visit_to_click_ratio ?? "—"} | **Baseline -> Recent ratio:** ${rec.baseline_ratio ?? "—"} -> ${rec.recent_ratio ?? "—"}`,
    );
    if (Array.isArray(rec.anomalies) && rec.anomalies.length > 0) {
      lines.push("");
      for (const a of rec.anomalies) {
        lines.push(`- [${String(a.severity).toUpperCase()}] ${a.date ? `${a.date}: ` : ""}${a.message}`);
      }
    }
    if (Array.isArray(rec.daily_comparison) && rec.daily_comparison.length > 0) {
      lines.push("");
      lines.push(
        formatMarkdownTable(
          ["Date", "Direct Clicks", "Metrika Visits", "Visit/Click Ratio", "Direct Conv", "Metrika Goals"],
          rec.daily_comparison.map((d) => [
            d.date,
            fmtNum(d.direct_clicks),
            fmtNum(d.metrika_visits),
            d.visit_to_click_ratio !== null && d.visit_to_click_ratio !== undefined ? String(d.visit_to_click_ratio) : "—",
            fmtNum(d.direct_conversions),
            fmtNum(d.metrika_goal_reaches),
          ]),
          { align: ["left", "right", "right", "right", "right", "right"] },
        ),
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("## Warnings & Degraded Stages");
    lines.push("");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  return lines.join("\n");
}

/**
 * Run traffic/clicks/leads drop triage against an MCP client.
 * @param {{ callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown> }} client
 * @param {Record<string, unknown>} [opts]
 */
export async function runTriageDrop(client, opts = {}) {
  const common = normalizeCommonOptions(opts);
  const window = resolveComparisonWindow(common, 7);
  const auth = directAuthArgs(common);
  const totalDays = Math.min(60, Math.max(1, window.periodA.days + window.periodB.days));

  const sharedCompareArgs = {
    preset_window: window.hasExplicitWindow ? "custom" : "last_7_vs_prev_7",
    ...(window.hasExplicitWindow
      ? {
          period_a: { from: window.periodA.from, to: window.periodA.to },
          period_b: { from: window.periodB.from, to: window.periodB.to },
        }
      : {}),
    ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
    ...(common.goalIds ? { goals: common.goalIds } : {}),
    sort_by: "clicks_diff",
    ...auth,
  };

  const healthStage = await runStage(SCRIPT_NAME, "account_health", () =>
    client.callTool("yandex_direct_account_health", {
      days: totalDays,
      include_changes: true,
      ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
      ...(common.goalIds ? { goals: common.goalIds } : {}),
      ...auth,
    }),
  );

  const [cmpCampaignStage, cmpSlotStage, cmpGeoStage, bidsStage] = await Promise.all([
    runStage(SCRIPT_NAME, "compare_campaign", () =>
      client.callTool("yandex_direct_compare_periods", {
        dimension: "campaign",
        ...sharedCompareArgs,
      }),
    ),
    runStage(SCRIPT_NAME, "compare_slot", () =>
      client.callTool("yandex_direct_compare_periods", {
        dimension: "slot",
        ...sharedCompareArgs,
      }),
    ),
    runStage(SCRIPT_NAME, "compare_geo", () =>
      client.callTool("yandex_direct_compare_periods", {
        dimension: "geo",
        ...sharedCompareArgs,
      }),
    ),
    runStage(SCRIPT_NAME, "audit_bids", () =>
      client.callTool("yandex_direct_audit_bids", {
        target_volume: 95,
        include_performance_days: 7,
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        ...auth,
      }),
    ),
  ]);

  const detectedCounters = extractCounterIdsFromHealth(healthStage.data);
  const resolvedCounterId = common.counterId ?? detectedCounters[0];

  const reconcileStage = await runStage(SCRIPT_NAME, "metrika_reconcile", () =>
    client.callTool("yandex_direct_metrika_reconcile", {
      ...(resolvedCounterId ? { counter_id: resolvedCounterId } : {}),
      date_from: window.periodA.from,
      date_to: window.periodB.to,
      ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
      ...(common.goalIds ? { goal_ids: common.goalIds } : {}),
      ...auth,
    }),
  );

  const stages = [
    healthStage,
    cmpCampaignStage,
    cmpSlotStage,
    cmpGeoStage,
    bidsStage,
    reconcileStage,
  ];

  const warnings = [];
  for (const s of stages) {
    if (!s.ok && s.error) {
      warnings.push(`Stage ${s.stage} (${s.status}): ${s.error}`);
    }
    if (Array.isArray(s.data?.warnings)) {
      warnings.push(...s.data.warnings);
    }
  }

  const health = healthStage.ok ? healthStage.data : null;
  const cmpCampaign = cmpCampaignStage.ok ? cmpCampaignStage.data : null;
  const cmpSlot = cmpSlotStage.ok ? cmpSlotStage.data : null;
  const cmpGeo = cmpGeoStage.ok ? cmpGeoStage.data : null;
  const bids = bidsStage.ok ? bidsStage.data : null;
  const reconcile = reconcileStage.ok ? reconcileStage.data : null;

  const rootCauses = buildRootCauses({
    health,
    cmpCampaign,
    cmpSlot,
    cmpGeo,
    bids,
    reconcile,
  });

  const report = {
    script: SCRIPT_NAME,
    period: {
      baseline: window.periodA,
      current: window.periodB,
    },
    currency: health?.currency || "RUB",
    counter_id: reconcile?.counter_id ?? resolvedCounterId ?? null,
    root_causes: rootCauses,
    account_health: health,
    comparisons: {
      campaign: cmpCampaign,
      slot: cmpSlot,
      geo: cmpGeo,
    },
    audit_bids: bids,
    metrika_reconcile: reconcile,
    stages: stages.map(({ stage, ok, status, durationMs, error }) => ({
      stage,
      ok,
      status,
      duration_ms: durationMs,
      ...(error ? { error } : {}),
    })),
    warnings,
  };

  let output;
  if (common.format === "json") {
    output = formatJson(report);
  } else if (common.format === "csv") {
    output = formatCsv(
      [
        "dimension",
        "entity",
        "clicks_a",
        "clicks_b",
        "clicks_diff",
        "clicks_pct",
        "cost_a",
        "cost_b",
        "cost_diff",
        "conversions_diff",
      ],
      buildCsvRows(report),
      {
        keys: [
          "dimension",
          "entity",
          "clicks_a",
          "clicks_b",
          "clicks_diff",
          "clicks_pct",
          "cost_a",
          "cost_b",
          "cost_diff",
          "conversions_diff",
        ],
      },
    );
  } else {
    output = renderMarkdown(report);
  }

  return { report, output, format: common.format, stages: report.stages, warnings };
}

if (isCliEntrypoint(import.meta.url)) {
  await runCli({
    scriptName: SCRIPT_NAME,
    usage: USAGE,
    run: runTriageDrop,
  });
}
