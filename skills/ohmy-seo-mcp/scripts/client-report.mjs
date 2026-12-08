#!/usr/bin/env node

import {
  directAuthArgs,
  fmtNum,
  isCliEntrypoint,
  normalizeCommonOptions,
  parseOptionalInt,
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

const SCRIPT_NAME = "client-report";

const USAGE = `Usage: client-report.mjs [options]

Generate an executive-ready weekly or monthly Yandex Direct + Metrika client report.

Options:
  --account <label>       Account label from list_accounts
  --client-login <login>  Agency Client-Login header
  --from <YYYY-MM-DD>     Report period start (default: last 7 days)
  --to <YYYY-MM-DD>       Report period end (default: Moscow yesterday)
  --compare-from <date>   Baseline comparison start (default: preceding equal period)
  --compare-to <date>     Baseline comparison end
  --campaigns <ids>       Comma-separated campaign IDs
  --counter-id <id>       Yandex Metrika counter ID for behavioral & landing-page tables
  --goals <ids>           Comma-separated Metrika goal IDs
  --top-n <30>            Max rows per table (default: 30)
  --format <md|json|csv>  Output format (default: md)
  --out <path>            Write report to file instead of stdout
  --stdio                 Use local stdio MCP transport instead of HTTP
  --url <url>             Override Streamable HTTP MCP URL
  --token <token>         Override MCP Bearer token
  --verbose               Enable debug logs on stderr
  -h, --help              Show this help message

Examples:
  node skills/ohmy-seo-mcp/scripts/client-report.mjs --account main --from 2026-02-01 --to 2026-02-28
  node skills/ohmy-seo-mcp/scripts/client-report.mjs --counter-id 54918634 --goals 111,222 --format md
  node skills/ohmy-seo-mcp/scripts/client-report.mjs --campaigns 101,102 --format csv --out report.csv
`;

function formatDeltaPct(deltaObj) {
  if (!deltaObj) return "—";
  const pct = deltaObj.pct_change;
  if (pct === null || pct === undefined) return formatSignedDelta(deltaObj.diff);
  return `${formatSignedDelta(deltaObj.diff)} (${formatSignedDelta(pct, "%")})`;
}

function buildCampaignDeltaLookup(compareCampaign) {
  const map = new Map();
  if (!compareCampaign) return map;
  const lists = [compareCampaign.top_drops, compareCampaign.top_gains];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = item?.key?.CampaignId;
      if (id !== undefined && id !== null) {
        map.set(String(id), item.delta);
      }
    }
  }
  return map;
}

function buildCsvRows(report) {
  const rows = [];
  const campaigns =
    report.analytics.campaigns?.rows ||
    report.analytics.executive_summary?.top_campaigns ||
    [];
  const deltaMap = buildCampaignDeltaLookup(report.compare_campaigns);

  for (const c of campaigns) {
    const id = c.CampaignId ?? "";
    const d = deltaMap.get(String(id));
    rows.push({
      campaign_id: id,
      campaign_name: c.CampaignName ?? "",
      impressions: c.impressions ?? 0,
      clicks: c.clicks ?? 0,
      ctr_pct: c.ctr ?? 0,
      avg_cpc: c.avg_cpc ?? 0,
      cost: c.cost ?? 0,
      conversions: c.conversions ?? 0,
      cpa: c.cpa ?? "",
      revenue: c.revenue ?? 0,
      clicks_diff: d?.clicks?.diff ?? "",
      cost_diff: d?.cost?.diff ?? "",
      conversions_diff: d?.conversions?.diff ?? "",
    });
  }
  return rows;
}

function formatDurationSec(sec) {
  const num = Number(sec);
  if (!Number.isFinite(num) || num < 0) return "—";
  const mins = Math.floor(num / 60);
  const rem = Math.round(num % 60);
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function renderMarkdown(report) {
  const lines = [];
  const exec = report.analytics.executive_summary;
  const camps = report.analytics.campaigns;
  const slots = report.analytics.slots_devices;
  const goalsRes = report.analytics.goals;
  const cmp = report.compare_campaigns;
  const metCamp = report.metrika.campaign;
  const metLanding = report.metrika.landing_page;
  const currency = report.currency || "RUB";

  const summary = exec?.summary || camps?.summary || cmp?.totals_b || {};

  lines.push("# Client Performance Report");
  lines.push("");
  lines.push(
    `- **Report period:** ${report.period.current.from} .. ${report.period.current.to} (${report.period.current.days}d)`,
  );
  lines.push(
    `- **Comparison baseline:** ${report.period.baseline.from} .. ${report.period.baseline.to} (${report.period.baseline.days}d)`,
  );
  if (report.counter_id) {
    lines.push(`- **Metrika counter:** ${report.counter_id}`);
  }
  if (Array.isArray(report.goal_ids) && report.goal_ids.length > 0) {
    lines.push(`- **Tracked goal IDs:** ${report.goal_ids.join(", ")}`);
  }
  lines.push("");

  lines.push("## 1. Executive Summary & Period-over-Period Deltas");
  lines.push("");
  const td = cmp?.total_delta;
  lines.push(
    formatMarkdownTable(
      ["KPI", "Current Period", "PoP Delta"],
      [
        ["Impressions", fmtNum(summary.impressions), formatDeltaPct(td?.impressions)],
        ["Clicks", fmtNum(summary.clicks), formatDeltaPct(td?.clicks)],
        ["CTR", formatPct(summary.ctr), "—"],
        ["Spend (Cost)", formatCurrency(summary.cost, currency), formatDeltaPct(td?.cost)],
        ["Avg CPC", formatCurrency(summary.avg_cpc, currency), formatDeltaPct(td?.avg_cpc)],
        ["Conversions", fmtNum(summary.conversions), formatDeltaPct(td?.conversions)],
        ["Conversion Rate", formatPct(summary.conversion_rate), "—"],
        [
          "CPA",
          summary.cpa !== null && summary.cpa !== undefined ? formatCurrency(summary.cpa, currency) : "—",
          "—",
        ],
        ["Revenue", formatCurrency(summary.revenue, currency), "—"],
      ],
      { align: ["left", "right", "right"] },
    ),
  );
  lines.push("");

  lines.push("## 2. Campaign Performance");
  lines.push("");
  const campaignRows = camps?.rows || exec?.top_campaigns || [];
  const deltaMap = buildCampaignDeltaLookup(cmp);
  lines.push(
    formatMarkdownTable(
      ["Campaign", "Impr", "Clicks", "CTR", "Avg CPC", "Cost", "Conv", "CPA", "Clicks PoP"],
      campaignRows.map((c) => {
        const d = deltaMap.get(String(c.CampaignId ?? ""));
        return [
          c.CampaignName ? `${c.CampaignName} (#${c.CampaignId})` : `#${c.CampaignId ?? "—"}`,
          fmtNum(c.impressions),
          fmtNum(c.clicks),
          formatPct(c.ctr),
          formatCurrency(c.avg_cpc, currency),
          formatCurrency(c.cost, currency),
          fmtNum(c.conversions),
          c.cpa !== null && c.cpa !== undefined ? formatCurrency(c.cpa, currency) : "—",
          d?.clicks ? formatDeltaPct(d.clicks) : "—",
        ];
      }),
      {
        align: ["left", "right", "right", "right", "right", "right", "right", "right", "right"],
        emptyText: "No campaign performance rows returned.",
      },
    ),
  );
  lines.push("");

  if (goalsRes || (summary.by_goal && Object.keys(summary.by_goal).length > 0)) {
    lines.push("## 3. Goal Conversions Breakdown");
    lines.push("");
    const goalSource = goalsRes?.summary?.by_goal || goalsRes?.by_goal || summary.by_goal || {};
    const goalEntries = Object.entries(goalSource);
    lines.push(
      formatMarkdownTable(
        ["Goal ID", "Conversions", "Revenue"],
        goalEntries.map(([goalId, metrics]) => [
          goalId,
          fmtNum(metrics?.conversions),
          formatCurrency(metrics?.revenue ?? 0, currency),
        ]),
        {
          align: ["left", "right", "right"],
          emptyText: "No per-goal conversion rows returned.",
        },
      ),
    );
    lines.push("");
  }

  lines.push("## 4. Slot & Device Split");
  lines.push("");
  if (!slots) {
    lines.push("_Slot/device breakdown unavailable._");
  } else {
    if (slots.summary?.premium_share_pct !== undefined) {
      lines.push(`- **Premium slot share:** ${formatPct(slots.summary.premium_share_pct)}`);
      lines.push("");
    }
    const slotRows = Array.isArray(slots.rows) ? slots.rows : [];
    lines.push(
      formatMarkdownTable(
        ["Slot", "Device", "Impr", "Clicks", "CTR", "Avg CPC", "Cost", "Conv"],
        slotRows.map((r) => [
          r.Slot ?? "—",
          r.Device ?? "—",
          fmtNum(r.impressions),
          fmtNum(r.clicks),
          formatPct(r.ctr),
          formatCurrency(r.avg_cpc, currency),
          formatCurrency(r.cost, currency),
          fmtNum(r.conversions),
        ]),
        {
          align: ["left", "left", "right", "right", "right", "right", "right", "right"],
          emptyText: "No slot/device rows returned.",
        },
      ),
    );
  }
  lines.push("");

  if (report.counter_id) {
    lines.push("## 5. Metrika Behavioral & Landing Page Engagement");
    lines.push("");
    if (metCamp) {
      const ms = metCamp.summary || {};
      lines.push(
        `- **Direct visits (Metrika):** ${fmtNum(ms.visits)} | **Users:** ${fmtNum(ms.users)} | **Bounce rate:** ${formatPct(ms.bounce_rate)} | **Page depth:** ${fmtNum(ms.page_depth, 2)} | **Avg duration:** ${formatDurationSec(ms.avg_visit_duration_sec)}`,
      );
      lines.push("");
      const mCampRows = Array.isArray(metCamp.rows) ? metCamp.rows : [];
      if (mCampRows.length > 0) {
        lines.push("### Metrika by Campaign");
        lines.push("");
        lines.push(
          formatMarkdownTable(
            ["Campaign", "Visits", "Users", "Bounce %", "Depth", "Avg Duration", "Goal Reaches"],
            mCampRows.map((r) => {
              const reaches = r.goals
                ? Object.values(r.goals).reduce((sum, g) => sum + (Number(g.reaches) || 0), 0)
                : null;
              return [
                r.dimension_name || r.key || "—",
                fmtNum(r.visits),
                fmtNum(r.users),
                formatPct(r.bounce_rate),
                fmtNum(r.page_depth, 2),
                formatDurationSec(r.avg_visit_duration_sec),
                reaches !== null ? fmtNum(reaches) : "—",
              ];
            }),
            { align: ["left", "right", "right", "right", "right", "right", "right"] },
          ),
        );
        lines.push("");
      }
    }

    if (metLanding) {
      const lpRows = Array.isArray(metLanding.rows) ? metLanding.rows : [];
      lines.push("### Top Landing Pages");
      lines.push("");
      lines.push(
        formatMarkdownTable(
          ["Landing Page", "Visits", "Bounce %", "Page Depth", "Avg Duration", "Goal Reaches"],
          lpRows.map((r) => {
            const reaches = r.goals
              ? Object.values(r.goals).reduce((sum, g) => sum + (Number(g.reaches) || 0), 0)
              : null;
            return [
              r.dimension_name || r.key || "—",
              fmtNum(r.visits),
              formatPct(r.bounce_rate),
              fmtNum(r.page_depth, 2),
              formatDurationSec(r.avg_visit_duration_sec),
              reaches !== null ? fmtNum(reaches) : "—",
            ];
          }),
          {
            align: ["left", "right", "right", "right", "right", "right"],
            emptyText: "No Metrika landing page rows returned.",
          },
        ),
      );
      lines.push("");
    } else if (!metCamp) {
      lines.push("_Metrika reports unavailable for this counter._");
      lines.push("");
    }
  }

  if (report.warnings.length > 0) {
    lines.push("## Warnings & Degraded Stages");
    lines.push("");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  return lines.join("\n");
}

/**
 * Generate a weekly or monthly client report.
 * @param {{ callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown> }} client
 * @param {Record<string, unknown>} [opts]
 */
export async function runClientReport(client, opts = {}) {
  const common = normalizeCommonOptions(opts);
  const window = resolveComparisonWindow(common, 7);
  const auth = directAuthArgs(common);
  const topN = parseOptionalInt(opts.topN ?? opts.top_n, "top-n", 30);

  const baseAnalyticsArgs = {
    date_range_type: "CUSTOM_DATE",
    date_from: window.periodB.from,
    date_to: window.periodB.to,
    ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
    ...(common.goalIds ? { goals: common.goalIds } : {}),
    top_n: topN,
    ...auth,
  };

  const tasks = [
    runStage(SCRIPT_NAME, "analytics_executive_summary", () =>
      client.callTool("yandex_direct_analytics", {
        preset: "executive_summary",
        ...baseAnalyticsArgs,
      }),
    ),
    runStage(SCRIPT_NAME, "analytics_campaigns", () =>
      client.callTool("yandex_direct_analytics", {
        preset: "campaigns",
        ...baseAnalyticsArgs,
      }),
    ),
    runStage(SCRIPT_NAME, "analytics_slots_devices", () =>
      client.callTool("yandex_direct_analytics", {
        preset: "slots_devices",
        ...baseAnalyticsArgs,
      }),
    ),
    runStage(SCRIPT_NAME, "compare_campaigns", () =>
      client.callTool("yandex_direct_compare_periods", {
        dimension: "campaign",
        preset_window: "custom",
        period_a: { from: window.periodA.from, to: window.periodA.to },
        period_b: { from: window.periodB.from, to: window.periodB.to },
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        ...(common.goalIds ? { goals: common.goalIds } : {}),
        top_n: Math.min(topN, 100),
        ...auth,
      }),
    ),
  ];

  if (common.goalIds && common.goalIds.length > 0) {
    tasks.push(
      runStage(SCRIPT_NAME, "analytics_goals", () =>
        client.callTool("yandex_direct_analytics", {
          preset: "goals",
          ...baseAnalyticsArgs,
        }),
      ),
    );
  }

  if (common.counterId) {
    const metrikaBase = {
      counter_id: common.counterId,
      date_from: window.periodB.from,
      date_to: window.periodB.to,
      ...(common.goalIds ? { goal_ids: common.goalIds } : {}),
      ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
      top_n: topN,
      ...(common.account ? { account: common.account } : {}),
    };

    tasks.push(
      runStage(SCRIPT_NAME, "metrika_campaign", () =>
        client.callTool("yandex_metrika_direct_report", {
          slice: "campaign",
          ...metrikaBase,
        }),
      ),
      runStage(SCRIPT_NAME, "metrika_landing_page", () =>
        client.callTool("yandex_metrika_direct_report", {
          slice: "landing_page",
          ...metrikaBase,
        }),
      ),
    );
  }

  const stages = await Promise.all(tasks);
  const byStage = Object.fromEntries(stages.map((s) => [s.stage, s]));

  const warnings = [];
  for (const s of stages) {
    if (!s.ok && s.error) {
      warnings.push(`Stage ${s.stage} (${s.status}): ${s.error}`);
    }
    if (Array.isArray(s.data?.warnings)) {
      warnings.push(...s.data.warnings);
    }
  }

  const report = {
    script: SCRIPT_NAME,
    period: {
      baseline: window.periodA,
      current: window.periodB,
    },
    currency: "RUB",
    counter_id: common.counterId ?? null,
    goal_ids: common.goalIds ?? [],
    analytics: {
      executive_summary: byStage.analytics_executive_summary?.ok
        ? byStage.analytics_executive_summary.data
        : null,
      campaigns: byStage.analytics_campaigns?.ok ? byStage.analytics_campaigns.data : null,
      slots_devices: byStage.analytics_slots_devices?.ok
        ? byStage.analytics_slots_devices.data
        : null,
      goals: byStage.analytics_goals?.ok ? byStage.analytics_goals.data : null,
    },
    compare_campaigns: byStage.compare_campaigns?.ok ? byStage.compare_campaigns.data : null,
    metrika: {
      campaign: byStage.metrika_campaign?.ok ? byStage.metrika_campaign.data : null,
      landing_page: byStage.metrika_landing_page?.ok ? byStage.metrika_landing_page.data : null,
    },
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
    const csvCols = [
      "campaign_id",
      "campaign_name",
      "impressions",
      "clicks",
      "ctr_pct",
      "avg_cpc",
      "cost",
      "conversions",
      "cpa",
      "revenue",
      "clicks_diff",
      "cost_diff",
      "conversions_diff",
    ];
    output = formatCsv(csvCols, buildCsvRows(report), { keys: csvCols });
  } else {
    output = renderMarkdown(report);
  }

  return { report, output, format: common.format, stages: report.stages, warnings };
}

if (isCliEntrypoint(import.meta.url)) {
  await runCli({
    scriptName: SCRIPT_NAME,
    usage: USAGE,
    extraOptions: {
      "top-n": { type: "string" },
    },
    run: runClientReport,
  });
}
