#!/usr/bin/env node

import {
  directAuthArgs,
  fmtNum,
  isCliEntrypoint,
  isValidDateString,
  normalizeCommonOptions,
  parseOptionalInt,
  parseOptionalNumber,
  runCli,
  runStage,
} from "./lib/common.mjs";
import {
  formatCsv,
  formatJson,
  formatMarkdownTable,
} from "./lib/formatters.mjs";

const SCRIPT_NAME = "cleanup-waste";
const VALID_KINDS = new Set(["all", "queries", "placements", "keywords"]);

const USAGE = `Usage: cleanup-waste.mjs [options]

Audit zero-conversion search queries, RSYA placements (with 1,000-site
ExcludedSites headroom), zero-conversion keywords, and keyword conflicts.
Read-only by default.

Options:
  --account <label>       Account label from list_accounts
  --client-login <login>  Agency Client-Login header
  --from <YYYY-MM-DD>     Start date (default: LAST_30_DAYS)
  --to <YYYY-MM-DD>       End date (default: LAST_30_DAYS)
  --campaigns <ids>       Comma-separated campaign IDs
  --goals <ids>           Comma-separated Metrika goal IDs
  --min-waste-cost <500>  Min spend with 0 conversions (default: 500)
  --min-clicks <3>        Min clicks for search queries (default: 3)
  --top-n <25>            Max candidates per bucket (default: 25)
  --kind <kind>           all | queries | placements | keywords (default: all)
  --format <md|json|csv>  Output format (default: md)
  --out <path>            Write report to file instead of stdout
  --stdio                 Use local stdio MCP transport instead of HTTP
  --url <url>             Override Streamable HTTP MCP URL
  --token <token>         Override MCP Bearer token
  --verbose               Enable debug logs on stderr
  -h, --help              Show this help message

Examples:
  node skills/ohmy-seo-mcp/scripts/cleanup-waste.mjs --account main --min-waste-cost 300
  node skills/ohmy-seo-mcp/scripts/cleanup-waste.mjs --kind placements --format csv --out placements.csv
  node skills/ohmy-seo-mcp/scripts/cleanup-waste.mjs --kind keywords --top-n 50
`;

function buildCapacityMap(waste) {
  const map = new Map();
  const list = Array.isArray(waste?.campaign_excluded_sites_capacity)
    ? waste.campaign_excluded_sites_capacity
    : [];
  for (const item of list) {
    map.set(String(item.campaign_id), item);
  }
  return map;
}

function buildCsvRows(report) {
  const rows = [];
  const waste = report.waste_audit || {};
  const kwAudit = report.keyword_audit || {};
  const kind = report.kind;
  const capacityMap = buildCapacityMap(waste);

  if (kind === "all" || kind === "queries") {
    for (const q of waste.search_query_candidates || []) {
      rows.push({
        category: "search_query",
        campaign_id: q.CampaignId ?? "",
        campaign_name: q.CampaignName ?? "",
        item: q.Query ?? "",
        impressions: q.impressions ?? 0,
        clicks: q.clicks ?? 0,
        cost: q.cost ?? 0,
        conversions: q.conversions ?? 0,
        detail: "zero_conv_negative_candidate",
        excluded_sites_used: "",
        excluded_sites_remaining: "",
      });
    }
  }

  if (kind === "all" || kind === "placements") {
    for (const p of waste.placement_candidates || []) {
      const cap = capacityMap.get(String(p.CampaignId ?? ""));
      rows.push({
        category: "placement",
        campaign_id: p.CampaignId ?? "",
        campaign_name: p.CampaignName ?? cap?.campaign_name ?? "",
        item: p.Placement ?? "",
        impressions: p.impressions ?? 0,
        clicks: p.clicks ?? 0,
        cost: p.cost ?? 0,
        conversions: p.conversions ?? 0,
        detail: "rsya_exclude_candidate",
        excluded_sites_used: cap?.excluded_sites_count ?? "",
        excluded_sites_remaining: cap?.remaining_capacity ?? "",
      });
    }
  }

  if (kind === "all" || kind === "keywords") {
    for (const k of waste.keyword_candidates || []) {
      rows.push({
        category: "keyword_waste",
        campaign_id: k.CampaignId ?? "",
        campaign_name: k.CampaignName ?? "",
        item: k.Criterion ?? k.CriterionId ?? "",
        impressions: k.impressions ?? 0,
        clicks: k.clicks ?? 0,
        cost: k.cost ?? 0,
        conversions: k.conversions ?? 0,
        detail: `criterion_id=${k.CriterionId ?? ""}`,
        excluded_sites_used: "",
        excluded_sites_remaining: "",
      });
    }

    for (const dup of kwAudit.exact_duplicates || []) {
      const occ = Array.isArray(dup.occurrences) ? dup.occurrences : [];
      const first = occ[0] || {};
      rows.push({
        category: "exact_duplicate",
        campaign_id: first.campaign_id ?? "",
        campaign_name: first.campaign_name ?? "",
        item: dup.normalized_phrase ?? "",
        impressions: "",
        clicks: "",
        cost: "",
        conversions: "",
        detail: `groups=${dup.ad_group_count ?? occ.length}, campaigns=${dup.campaign_count ?? ""}`,
        excluded_sites_used: "",
        excluded_sites_remaining: "",
      });
    }

    for (const ov of kwAudit.cannibalization_overlaps || []) {
      rows.push({
        category: "cannibalization",
        campaign_id: ov.broader_campaign_id ?? "",
        campaign_name: "",
        item: `${ov.broader_keyword} -> ${ov.narrower_keyword}`,
        impressions: "",
        clicks: "",
        cost: "",
        conversions: "",
        detail: `add_cross_negatives=${Array.isArray(ov.missing_cross_negatives) ? ov.missing_cross_negatives.join(" ") : ""}`,
        excluded_sites_used: "",
        excluded_sites_remaining: "",
      });
    }

    for (const blk of kwAudit.blocked_by_negatives || []) {
      rows.push({
        category: "blocked_by_negative",
        campaign_id: blk.campaign_id ?? "",
        campaign_name: blk.campaign_name ?? "",
        item: blk.keyword ?? "",
        impressions: "",
        clicks: "",
        cost: "",
        conversions: "",
        detail: `blocked_by_${blk.level}:${blk.negative_keyword}`,
        excluded_sites_used: "",
        excluded_sites_remaining: "",
      });
    }
  }

  return rows;
}

function renderMarkdown(report) {
  const lines = [];
  const waste = report.waste_audit;
  const kwAudit = report.keyword_audit;
  const kind = report.kind;
  const th = report.thresholds;

  lines.push("# Weekly Waste Cleanup Report");
  lines.push("");
  lines.push(
    `- **Scope:** \`${kind}\` | **Min waste cost:** ${th.min_waste_cost} | **Min clicks:** ${th.min_clicks} | **Top N:** ${th.top_n}`,
  );
  if (waste?.estimated_waste_summary) {
    const ws = waste.estimated_waste_summary;
    lines.push(
      `- **Estimated waste:** Search queries: **${fmtNum(ws.search_queries_cost, 2)}** | Placements: **${fmtNum(ws.placements_cost, 2)}** | Keywords: **${fmtNum(ws.keywords_cost, 2)}** | Segments: **${fmtNum(ws.segments_cost, 2)}**`,
    );
  }
  lines.push("");

  if (kind === "all" || kind === "queries") {
    lines.push("## 1. Search Query Negative Candidates");
    lines.push("");
    const queries = Array.isArray(waste?.search_query_candidates) ? waste.search_query_candidates : [];
    lines.push(
      formatMarkdownTable(
        ["Query", "Campaign", "Impr", "Clicks", "Cost", "Conv"],
        queries.map((q) => [
          q.Query ?? "",
          q.CampaignName ? `${q.CampaignName} (#${q.CampaignId})` : `#${q.CampaignId ?? "—"}`,
          fmtNum(q.impressions),
          fmtNum(q.clicks),
          fmtNum(q.cost, 2),
          fmtNum(q.conversions),
        ]),
        {
          align: ["left", "left", "right", "right", "right", "right"],
          emptyText: waste ? "No search query waste candidates above threshold." : "_Waste audit unavailable._",
        },
      ),
    );
    lines.push("");
  }

  if (kind === "all" || kind === "placements") {
    lines.push("## 2. RSYA Placement Exclusion Candidates");
    lines.push("");
    const placements = Array.isArray(waste?.placement_candidates) ? waste.placement_candidates : [];
    lines.push(
      formatMarkdownTable(
        ["Placement", "Campaign", "Impr", "Clicks", "Cost", "Conv"],
        placements.map((p) => [
          p.Placement ?? "",
          p.CampaignName ? `${p.CampaignName} (#${p.CampaignId})` : `#${p.CampaignId ?? "—"}`,
          fmtNum(p.impressions),
          fmtNum(p.clicks),
          fmtNum(p.cost, 2),
          fmtNum(p.conversions),
        ]),
        {
          align: ["left", "left", "right", "right", "right", "right"],
          emptyText: waste ? "No RSYA placement waste candidates above threshold." : "_Waste audit unavailable._",
        },
      ),
    );
    lines.push("");

    lines.push("### ExcludedSites Capacity (1,000-Site Limit Headroom)");
    lines.push("");
    const caps = Array.isArray(waste?.campaign_excluded_sites_capacity)
      ? waste.campaign_excluded_sites_capacity
      : [];
    lines.push(
      formatMarkdownTable(
        ["Campaign", "State", "Used", "Max Limit", "Remaining Headroom"],
        caps.map((c) => [
          `${c.campaign_name} (#${c.campaign_id})`,
          c.state ?? "—",
          fmtNum(c.excluded_sites_count),
          fmtNum(c.max_excluded_sites ?? 1000),
          fmtNum(c.remaining_capacity),
        ]),
        {
          align: ["left", "left", "right", "right", "right"],
          emptyText: "No campaign ExcludedSites capacity data returned.",
        },
      ),
    );
    lines.push("");
  }

  if (kind === "all" || kind === "keywords") {
    lines.push("## 3. Zero-Conversion Keywords");
    lines.push("");
    const kws = Array.isArray(waste?.keyword_candidates) ? waste.keyword_candidates : [];
    lines.push(
      formatMarkdownTable(
        ["Keyword", "Campaign", "Impr", "Clicks", "Cost", "Conv"],
        kws.map((k) => [
          k.Criterion ?? `#${k.CriterionId ?? "—"}`,
          k.CampaignName ? `${k.CampaignName} (#${k.CampaignId})` : `#${k.CampaignId ?? "—"}`,
          fmtNum(k.impressions),
          fmtNum(k.clicks),
          fmtNum(k.cost, 2),
          fmtNum(k.conversions),
        ]),
        {
          align: ["left", "left", "right", "right", "right", "right"],
          emptyText: "No zero-conversion keyword candidates above threshold.",
        },
      ),
    );
    lines.push("");

    lines.push("## 4. Keyword Structure Conflicts");
    lines.push("");
    if (!kwAudit) {
      lines.push("_Keyword structure audit unavailable._");
    } else {
      const ks = kwAudit.summary || {};
      lines.push(
        `Keywords checked: **${fmtNum(ks.keywords_checked)}** | Exact duplicate groups: **${fmtNum(ks.exact_duplicate_groups)}** | Cannibalization overlaps: **${fmtNum(ks.cannibalization_overlaps)}** | Blocked by negatives: **${fmtNum(ks.blocked_by_negatives)}**`,
      );
      lines.push("");

      const dups = Array.isArray(kwAudit.exact_duplicates) ? kwAudit.exact_duplicates : [];
      if (dups.length > 0) {
        lines.push("### Exact Duplicates");
        lines.push("");
        lines.push(
          formatMarkdownTable(
            ["Normalized Phrase", "Ad Groups", "Campaigns", "Occurrences"],
            dups.map((d) => [
              d.normalized_phrase,
              fmtNum(d.ad_group_count),
              fmtNum(d.campaign_count),
              fmtNum(Array.isArray(d.occurrences) ? d.occurrences.length : 0),
            ]),
            { align: ["left", "right", "right", "right"] },
          ),
        );
        lines.push("");
      }

      const overlaps = Array.isArray(kwAudit.cannibalization_overlaps)
        ? kwAudit.cannibalization_overlaps
        : [];
      if (overlaps.length > 0) {
        lines.push("### Cannibalization Overlaps");
        lines.push("");
        lines.push(
          formatMarkdownTable(
            ["Broader Keyword", "Narrower Keyword", "Missing Cross-Negatives"],
            overlaps.map((o) => [
              `${o.broader_keyword} (camp #${o.broader_campaign_id})`,
              `${o.narrower_keyword} (camp #${o.narrower_campaign_id})`,
              Array.isArray(o.missing_cross_negatives) ? o.missing_cross_negatives.join(", ") : "—",
            ]),
            { align: ["left", "left", "left"] },
          ),
        );
        lines.push("");
      }

      const blocked = Array.isArray(kwAudit.blocked_by_negatives) ? kwAudit.blocked_by_negatives : [];
      if (blocked.length > 0) {
        lines.push("### Keywords Blocked by Own Negatives");
        lines.push("");
        lines.push(
          formatMarkdownTable(
            ["Keyword", "Campaign", "Level", "Blocking Negative"],
            blocked.map((b) => [
              b.keyword,
              b.campaign_name ? `${b.campaign_name} (#${b.campaign_id})` : `#${b.campaign_id}`,
              b.level,
              b.negative_keyword,
            ]),
            { align: ["left", "left", "left", "left"] },
          ),
        );
        lines.push("");
      }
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
 * Run weekly waste cleanup audit (read-only).
 * @param {{ callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown> }} client
 * @param {Record<string, unknown>} [opts]
 */
export async function runCleanupWaste(client, opts = {}) {
  const common = normalizeCommonOptions(opts);
  const auth = directAuthArgs(common);

  const kindRaw = typeof opts.kind === "string" ? opts.kind.trim().toLowerCase() : "all";
  if (!VALID_KINDS.has(kindRaw)) {
    throw new Error(`Invalid --kind "${opts.kind}". Expected one of: all, queries, placements, keywords.`);
  }

  const minWasteCost = parseOptionalNumber(
    opts.minWasteCost ?? opts.min_waste_cost,
    "min-waste-cost",
    500,
  );
  if (minWasteCost < 0) {
    throw new Error(`Invalid min-waste-cost ${minWasteCost}: must be >= 0.`);
  }

  const minClicks = parseOptionalInt(opts.minClicks ?? opts.min_clicks, "min-clicks", 3);
  if (minClicks < 0) {
    throw new Error(`Invalid min-clicks ${minClicks}: must be >= 0.`);
  }

  const topN = parseOptionalInt(opts.topN ?? opts.top_n, "top-n", 25);
  if (topN < 1 || topN > 200) {
    throw new Error(`Invalid top-n ${topN}: must be 1..200.`);
  }

  const hasCustomDates = Boolean(common.from || common.to);
  if (hasCustomDates) {
    if (!common.from || !common.to) {
      throw new Error("Both --from and --to must be provided together when specifying custom dates.");
    }
    if (!isValidDateString(common.from) || !isValidDateString(common.to) || common.from > common.to) {
      throw new Error(`Invalid date range: ${common.from} .. ${common.to}.`);
    }
  }

  const runWaste = true; // needed for queries, placements, and keyword_candidates
  const runKeywordsAudit = kindRaw === "all" || kindRaw === "keywords";

  const tasks = [];
  if (runWaste) {
    tasks.push(
      runStage(SCRIPT_NAME, "waste_audit", () =>
        client.callTool("yandex_direct_waste_audit", {
          date_range_type: hasCustomDates ? "CUSTOM_DATE" : "LAST_30_DAYS",
          ...(hasCustomDates ? { date_from: common.from, date_to: common.to } : {}),
          ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
          ...(common.goalIds ? { goals: common.goalIds } : {}),
          min_waste_cost: minWasteCost,
          min_clicks: minClicks,
          top_n: Math.min(topN, 100),
          ...auth,
        }),
      ),
    );
  }
  if (runKeywordsAudit) {
    tasks.push(
      runStage(SCRIPT_NAME, "audit_keywords", () =>
        client.callTool("yandex_direct_audit_keywords", {
          ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
          top_n: topN,
          ...auth,
        }),
      ),
    );
  }

  const stages = await Promise.all(tasks);
  const wasteStage = stages.find((s) => s.stage === "waste_audit") || null;
  const kwStage = stages.find((s) => s.stage === "audit_keywords") || null;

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
    kind: kindRaw,
    thresholds: {
      min_waste_cost: minWasteCost,
      min_clicks: minClicks,
      top_n: topN,
    },
    waste_audit: wasteStage?.ok ? wasteStage.data : null,
    keyword_audit: kwStage?.ok ? kwStage.data : null,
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
      "category",
      "campaign_id",
      "campaign_name",
      "item",
      "impressions",
      "clicks",
      "cost",
      "conversions",
      "detail",
      "excluded_sites_used",
      "excluded_sites_remaining",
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
      "min-waste-cost": { type: "string" },
      "min-clicks": { type: "string" },
      "top-n": { type: "string" },
      kind: { type: "string", default: "all" },
    },
    run: runCleanupWaste,
  });
}
