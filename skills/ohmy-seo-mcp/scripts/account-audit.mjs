#!/usr/bin/env node

import {
  directAuthArgs,
  extractCounterIdsFromHealth,
  fmtNum,
  isCliEntrypoint,
  normalizeCommonOptions,
  parseOptionalInt,
  resolveDateWindow,
  runCli,
  runStage,
} from "./lib/common.mjs";
import {
  formatCsv,
  formatCurrency,
  formatJson,
  formatMarkdownTable,
} from "./lib/formatters.mjs";

const SCRIPT_NAME = "account-audit";

const USAGE = `Usage: account-audit.mjs [options]

Run a full Yandex Direct + Metrika account audit and compile a prioritized
executive dossier (Critical / Medium / Hygiene findings).

Options:
  --account <label>       Account label from list_accounts
  --client-login <login>  Agency Client-Login header
  --from <YYYY-MM-DD>     Audit window start (default: last 30 days)
  --to <YYYY-MM-DD>       Audit window end (default: Moscow yesterday)
  --campaigns <ids>       Comma-separated campaign IDs
  --counter-id <id>       Yandex Metrika counter ID (auto-detected if omitted)
  --goals <ids>           Comma-separated Metrika goal IDs
  --top-n <25>            Max findings per category (default: 25)
  --format <md|json|csv>  Output format (default: md)
  --out <path>            Write report to file instead of stdout
  --stdio                 Use local stdio MCP transport instead of HTTP
  --url <url>             Override Streamable HTTP MCP URL
  --token <token>         Override MCP Bearer token
  --verbose               Enable debug logs on stderr
  -h, --help              Show this help message

Examples:
  node skills/ohmy-seo-mcp/scripts/account-audit.mjs --account main
  node skills/ohmy-seo-mcp/scripts/account-audit.mjs --campaigns 101,102 --counter-id 54918634 --format md
  node skills/ohmy-seo-mcp/scripts/account-audit.mjs --format json --out audit-dossier.json
`;

function compileFindings({ health, creatives, keywords, bids, waste, goals, reconcile }) {
  const critical = [];
  const medium = [];
  const hygiene = [];

  const push = (bucket, area, title, detail, count = null) => {
    const entry = {
      priority: bucket === critical ? "Critical" : bucket === medium ? "Medium" : "Hygiene",
      area,
      title,
      detail,
      ...(count !== null ? { count } : {}),
    };
    bucket.push(entry);
  };

  if (health) {
    for (const alert of health.alerts || []) {
      const target =
        alert.severity === "high" ? critical : alert.severity === "medium" ? medium : hygiene;
      push(
        target,
        "account_health",
        alert.campaign_name ? `${alert.code}: ${alert.campaign_name}` : String(alert.code),
        alert.message || "",
      );
    }

    if (
      Array.isArray(health.tight_budgets) &&
      health.tight_budgets.length > 0 &&
      !(health.alerts || []).some((a) => a.code === "TIGHT_BUDGET")
    ) {
      push(
        critical,
        "budgets",
        `${health.tight_budgets.length} campaign(s) with tight daily budget`,
        health.tight_budgets
          .slice(0, 5)
          .map((t) => `${t.campaign_name || t.campaign_id} (${t.effective_daily_budget})`)
          .join("; "),
        health.tight_budgets.length,
      );
    }
  }

  if (reconcile) {
    if (reconcile.suspected_break_date) {
      push(
        critical,
        "tracking",
        `Metrika tracking cliff from ${reconcile.suspected_break_date}`,
        `Visit-to-click ratio dropped from ${reconcile.baseline_ratio ?? "n/a"} to ${reconcile.recent_ratio ?? "n/a"}.`,
      );
    } else if (Array.isArray(reconcile.anomalies)) {
      for (const a of reconcile.anomalies) {
        if (a.severity === "high") {
          push(critical, "tracking", `Tracking anomaly (${a.code || "ALERT"})`, a.message || "");
        } else if (a.severity === "medium") {
          push(medium, "tracking", `Tracking anomaly (${a.code || "WARN"})`, a.message || "");
        }
      }
    }
  }

  if (creatives?.summary) {
    const cs = creatives.summary;
    if (Number(cs.moderation_issues) > 0) {
      push(
        critical,
        "creatives",
        `${cs.moderation_issues} ad(s) with moderation/rejection issues`,
        "Review rejected or stuck ads in moderation_issues.",
        cs.moderation_issues,
      );
    }
    if (Number(cs.completeness_gaps) > 0) {
      push(
        hygiene,
        "creatives",
        `${cs.completeness_gaps} responsive/text ad(s) with incomplete asset pools`,
        "Fill missing titles, texts, images, videos, sitelinks, and callouts to maximize combinatorial coverage.",
        cs.completeness_gaps,
      );
    }
    if (Number(cs.url_utm_issues) > 0) {
      push(
        hygiene,
        "creatives",
        `${cs.url_utm_issues} ad(s) with URL/HTTPS/UTM tagging issues`,
        "Ensure HTTPS landing URLs and consistent UTM parameters.",
        cs.url_utm_issues,
      );
    }
  }

  if (keywords?.summary) {
    const ks = keywords.summary;
    if (Number(ks.blocked_by_negatives) > 0) {
      push(
        critical,
        "keywords",
        `${ks.blocked_by_negatives} active keyword(s) blocked by own negative keywords`,
        "Remove conflicting campaign/group negatives or pause redundant keywords.",
        ks.blocked_by_negatives,
      );
    }
    if (Number(ks.cannibalization_overlaps) > 0) {
      push(
        medium,
        "keywords",
        `${ks.cannibalization_overlaps} cross-group cannibalization overlap(s)`,
        "Add cross-negatives on broader groups to isolate intent.",
        ks.cannibalization_overlaps,
      );
    }
    if (Number(ks.rarely_served_ad_groups) > 0) {
      push(
        medium,
        "keywords",
        `${ks.rarely_served_ad_groups} ad group(s) flagged RARELY_SERVED`,
        "Consolidate low-volume groups or broaden phrase match.",
        ks.rarely_served_ad_groups,
      );
    }
    if (Number(ks.exact_duplicate_groups) > 0) {
      push(
        hygiene,
        "keywords",
        `${ks.exact_duplicate_groups} exact duplicate keyword group(s)`,
        `Deduplicate ${ks.exact_duplicate_keywords ?? 0} overlapping keywords across groups.`,
        ks.exact_duplicate_groups,
      );
    }
  }

  if (bids?.summary_buckets) {
    const b = bids.summary_buckets;
    if (Number(b.under_target) > 0) {
      const targetBucket = Number(b.under_85) > 0 ? medium : hygiene;
      push(
        targetBucket,
        "bids",
        `${b.under_target}/${b.managed} keywords below ${bids.target_volume ?? 95}% traffic volume`,
        `Under 85%: ${b.under_85 ?? 0}, zero volume: ${b.zero ?? 0}.`,
        b.under_target,
      );
    }
    if (Number(b.overpaid) > 0) {
      push(
        medium,
        "bids",
        `${b.overpaid} overpaid keyword(s) (> 2x need100)`,
        "Consider capping bids closer to 100% forecast price.",
        b.overpaid,
      );
    }
  }

  if (waste) {
    const ws = waste.estimated_waste_summary || {};
    const totalWaste =
      (Number(ws.search_queries_cost) || 0) +
      (Number(ws.placements_cost) || 0) +
      (Number(ws.keywords_cost) || 0);
    if (totalWaste > 0) {
      push(
        medium,
        "waste",
        `Zero-conversion spend candidates detected (${fmtNum(totalWaste, 2)})`,
        `Queries: ${fmtNum(ws.search_queries_cost, 2)}, Placements: ${fmtNum(ws.placements_cost, 2)}, Keywords: ${fmtNum(ws.keywords_cost, 2)}.`,
      );
    }
    const lowCap = (waste.campaign_excluded_sites_capacity || []).filter(
      (c) => Number(c.remaining_capacity) < 150,
    );
    if (lowCap.length > 0) {
      push(
        hygiene,
        "placements",
        `${lowCap.length} campaign(s) near 1,000-site ExcludedSites limit`,
        lowCap.map((c) => `${c.campaign_name}: ${c.remaining_capacity} left`).join("; "),
        lowCap.length,
      );
    }
  }

  if (goals) {
    if (Number(goals.total_goals) === 0) {
      push(
        critical,
        "metrika_goals",
        `Metrika counter ${goals.counter_id} has 0 configured goals`,
        "Configure conversion goals in Yandex Metrika before optimizing campaigns.",
      );
    } else {
      push(
        hygiene,
        "metrika_goals",
        `${goals.total_goals} Metrika goal(s) verified on counter ${goals.counter_id}`,
        (goals.goals || [])
          .slice(0, 5)
          .map((g) => `${g.name || g.id} (#${g.id})`)
          .join(", "),
        goals.total_goals,
      );
    }
  }

  return {
    critical,
    medium,
    hygiene,
    all: [...critical, ...medium, ...hygiene],
  };
}

function renderMarkdown(report) {
  const lines = [];
  const currency = report.currency || "RUB";
  const { critical, medium, hygiene } = report.findings;

  lines.push("# Full Account Audit Dossier");
  lines.push("");
  lines.push(`- **Audit window:** ${report.period.from} .. ${report.period.to} (${report.period.days}d)`);
  if (report.counter_id) {
    lines.push(`- **Metrika counter:** ${report.counter_id}`);
  }
  lines.push(
    `- **Findings summary:** Critical: **${critical.length}** | Medium: **${medium.length}** | Hygiene: **${hygiene.length}**`,
  );
  lines.push("");

  for (const [label, list] of [
    ["Critical Findings", critical],
    ["Medium Priority Findings", medium],
    ["Hygiene & Optimization Notes", hygiene],
  ]) {
    lines.push(`## ${label}`);
    lines.push("");
    if (list.length === 0) {
      lines.push(`_No ${label.toLowerCase()}._`);
    } else {
      for (const f of list) {
        lines.push(`- **[${f.area}] ${f.title}** — ${f.detail}`);
      }
    }
    lines.push("");
  }

  lines.push("## Scorecard by Module");
  lines.push("");
  const health = report.modules.account_health;
  const creatives = report.modules.audit_creatives;
  const keywords = report.modules.audit_keywords;
  const bids = report.modules.audit_bids;
  const waste = report.modules.waste_audit;
  const goals = report.modules.metrika_goals;
  const reconcile = report.modules.metrika_reconcile;

  lines.push(
    formatMarkdownTable(
      ["Module", "Status", "Key Metrics"],
      [
        [
          "Account Health",
          health ? "OK" : "Unavailable",
          health?.summary
            ? `Active: ${health.summary.active_campaigns_inspected}/${health.summary.campaigns_total}, Alerts: ${health.summary.alerts_count}, Tight budgets: ${health.summary.tight_budgets_count}`
            : "—",
        ],
        [
          "Creatives Audit",
          creatives ? "OK" : "Unavailable",
          creatives?.summary
            ? `Ads: ${creatives.summary.ads_checked}, Moderation: ${creatives.summary.moderation_issues}, Gaps: ${creatives.summary.completeness_gaps}, UTM/URL: ${creatives.summary.url_utm_issues}`
            : "—",
        ],
        [
          "Keywords Audit",
          keywords ? "OK" : "Unavailable",
          keywords?.summary
            ? `Checked: ${keywords.summary.keywords_checked}, Dupes: ${keywords.summary.exact_duplicate_groups}, Overlaps: ${keywords.summary.cannibalization_overlaps}, Blocked: ${keywords.summary.blocked_by_negatives}`
            : "—",
        ],
        [
          "Bids Audit",
          bids ? "OK" : "Unavailable",
          bids?.summary_buckets
            ? `Managed: ${bids.summary_buckets.managed}, Under target: ${bids.summary_buckets.under_target}, Overpaid: ${bids.summary_buckets.overpaid}`
            : "—",
        ],
        [
          "Waste Audit",
          waste ? "OK" : "Unavailable",
          waste?.estimated_waste_summary
            ? `Queries: ${formatCurrency(waste.estimated_waste_summary.search_queries_cost ?? 0, currency)}, Placements: ${formatCurrency(waste.estimated_waste_summary.placements_cost ?? 0, currency)}`
            : "—",
        ],
        [
          "Metrika Reconciliation",
          reconcile ? "OK" : "Unavailable / Skipped",
          reconcile
            ? `Counter: ${reconcile.counter_id}, Break: ${reconcile.suspected_break_date ?? "none"}, Ratio: ${reconcile.overall?.visit_to_click_ratio ?? "—"}`
            : "—",
        ],
        [
          "Metrika Goals",
          goals ? "OK" : "Unavailable / Skipped",
          goals ? `Counter: ${goals.counter_id}, Total goals: ${goals.total_goals}` : "—",
        ],
      ],
      { align: ["left", "left", "left"] },
    ),
  );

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
 * Run a comprehensive new/existing account audit.
 * @param {{ callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown> }} client
 * @param {Record<string, unknown>} [opts]
 */
export async function runAccountAudit(client, opts = {}) {
  const common = normalizeCommonOptions(opts);
  const window = resolveDateWindow(common, 30);
  const auth = directAuthArgs(common);
  const topN = parseOptionalInt(opts.topN ?? opts.top_n, "top-n", 25);

  const healthDays = Math.min(60, Math.max(1, window.days));

  const [healthStage, creativesStage, keywordsStage, bidsStage, wasteStage] = await Promise.all([
    runStage(SCRIPT_NAME, "account_health", () =>
      client.callTool("yandex_direct_account_health", {
        days: healthDays,
        include_changes: true,
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        ...(common.goalIds ? { goals: common.goalIds } : {}),
        ...auth,
      }),
    ),
    runStage(SCRIPT_NAME, "audit_creatives", () =>
      client.callTool("yandex_direct_audit_creatives", {
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        top_n: topN,
        ...auth,
      }),
    ),
    runStage(SCRIPT_NAME, "audit_keywords", () =>
      client.callTool("yandex_direct_audit_keywords", {
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        top_n: topN,
        ...auth,
      }),
    ),
    runStage(SCRIPT_NAME, "audit_bids", () =>
      client.callTool("yandex_direct_audit_bids", {
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        target_volume: 95,
        include_performance_days: 7,
        top_n: topN,
        ...auth,
      }),
    ),
    runStage(SCRIPT_NAME, "waste_audit", () =>
      client.callTool("yandex_direct_waste_audit", {
        date_range_type: window.isExplicit ? "CUSTOM_DATE" : "LAST_30_DAYS",
        ...(window.isExplicit ? { date_from: window.from, date_to: window.to } : {}),
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        ...(common.goalIds ? { goals: common.goalIds } : {}),
        top_n: Math.min(topN, 100),
        ...auth,
      }),
    ),
  ]);

  const detectedCounters = extractCounterIdsFromHealth(healthStage.data);
  const initialCounterId = common.counterId ?? detectedCounters[0];

  const reconcileStage = await runStage(SCRIPT_NAME, "metrika_reconcile", () =>
    client.callTool("yandex_direct_metrika_reconcile", {
      ...(initialCounterId ? { counter_id: initialCounterId } : {}),
      date_from: window.from,
      date_to: window.to,
      ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
      ...(common.goalIds ? { goal_ids: common.goalIds } : {}),
      ...auth,
    }),
  );

  const resolvedCounterId =
    initialCounterId ??
    (reconcileStage.ok && reconcileStage.data?.counter_id
      ? String(reconcileStage.data.counter_id)
      : undefined);

  let goalsStage = null;
  if (resolvedCounterId) {
    goalsStage = await runStage(SCRIPT_NAME, "metrika_list_goals", () =>
      client.callTool("yandex_metrika_list_goals", {
        counter_id: resolvedCounterId,
        ...(common.account ? { account: common.account } : {}),
      }),
    );
  }

  const stages = [
    healthStage,
    creativesStage,
    keywordsStage,
    bidsStage,
    wasteStage,
    reconcileStage,
    ...(goalsStage ? [goalsStage] : []),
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

  const modules = {
    account_health: healthStage.ok ? healthStage.data : null,
    audit_creatives: creativesStage.ok ? creativesStage.data : null,
    audit_keywords: keywordsStage.ok ? keywordsStage.data : null,
    audit_bids: bidsStage.ok ? bidsStage.data : null,
    waste_audit: wasteStage.ok ? wasteStage.data : null,
    metrika_reconcile: reconcileStage.ok ? reconcileStage.data : null,
    metrika_goals: goalsStage?.ok ? goalsStage.data : null,
  };

  const findings = compileFindings({
    health: modules.account_health,
    creatives: modules.audit_creatives,
    keywords: modules.audit_keywords,
    bids: modules.audit_bids,
    waste: modules.waste_audit,
    goals: modules.metrika_goals,
    reconcile: modules.metrika_reconcile,
  });

  const report = {
    script: SCRIPT_NAME,
    period: {
      from: window.from,
      to: window.to,
      days: window.days,
    },
    currency: modules.account_health?.currency || "RUB",
    counter_id: resolvedCounterId ?? null,
    findings,
    modules,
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
    const csvCols = ["priority", "area", "title", "detail", "count"];
    output = formatCsv(csvCols, findings.all, { keys: csvCols });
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
    run: runAccountAudit,
  });
}
