#!/usr/bin/env node

import {
  directAuthArgs,
  fmtNum,
  isCliEntrypoint,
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
  formatPct,
} from "./lib/formatters.mjs";

const SCRIPT_NAME = "audit-bids";

const USAGE = `Usage: audit-bids.mjs [options]

Audit Yandex Direct keyword auction coverage, detect lagging/overpaid keywords,
and optionally preview or apply safe bid adjustments.

Options:
  --account <label>          Account label from list_accounts
  --client-login <login>     Agency Client-Login header
  --campaigns <ids>          Comma-separated campaign IDs
  --target-volume <95>       Target traffic volume % 15..100 (default: 95)
  --skip-prefix <prefix>     Campaign name prefix to skip (repeatable)
  --parked-threshold <5>     Bid <= threshold treated as parked (default: 5)
  --overpaid-multiplier <2>  Flag overpaid when bid > need100 * mult (default: 2)
  --max-bid <num>            Max proposed bid ceiling in account currency
  --top-n <35>               Max lagging/overpaid keywords returned (default: 35)
  --propose                  Generate proposed_updates and dry-run preview via set_bids
  --apply                    Apply mode (still dry-run unless --confirm + --acknowledge-live are set)
  --confirm                  Confirm live bid mutation (requires --apply and --acknowledge-live)
  --acknowledge-live <ack>   Exact expected_ack token from dry-run preview
  --format <md|json|csv>     Output format (default: md)
  --out <path>               Write report to file instead of stdout
  --stdio                    Use local stdio MCP transport instead of HTTP
  --url <url>                Override Streamable HTTP MCP URL
  --token <token>            Override MCP Bearer token
  --verbose                  Enable debug logs on stderr
  -h, --help                 Show this help message

Examples:
  node skills/ohmy-seo-mcp/scripts/audit-bids.mjs --account main --target-volume 95
  node skills/ohmy-seo-mcp/scripts/audit-bids.mjs --propose --max-bid 120 --skip-prefix "По минималке"
  node skills/ohmy-seo-mcp/scripts/audit-bids.mjs --apply --confirm --acknowledge-live "I-UNDERSTAND-BIDS-LIVE:main:12:120000000"
`;

function parseStringList(raw) {
  if (raw === undefined || raw === null) return undefined;
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = arr
    .map((v) => String(v).trim())
    .filter((v) => v.length > 0);
  return out.length > 0 ? out : undefined;
}

function buildCsvRows(report) {
  const rows = [];
  const audit = report.audit || {};
  const setRes = report.set_bids;

  const previewMap = new Map();
  if (Array.isArray(setRes?.preview)) {
    for (const p of setRes.preview) {
      previewMap.set(String(p.id ?? p.keyword_id ?? ""), p);
    }
  }
  const proposedMap = new Map();
  if (Array.isArray(audit.proposed_updates)) {
    for (const u of audit.proposed_updates) {
      proposedMap.set(String(u.keyword_id), u);
    }
  }

  for (const kw of audit.lagging_keywords || []) {
    const idKey = String(kw.keyword_id);
    const prop = proposedMap.get(idKey);
    const prev = previewMap.get(idKey);
    rows.push({
      section: "lagging",
      campaign_id: kw.campaign_id,
      campaign_name: kw.campaign_name ?? "",
      keyword_id: kw.keyword_id,
      keyword: kw.keyword ?? "",
      current_bid: kw.bid_currency ?? "",
      current_volume_pct: kw.current_volume_pct ?? "",
      need95: kw.need95 ?? "",
      need100: kw.need100 ?? "",
      proposed_bid: prev?.new_bid ?? prop?.proposed_bid ?? "",
      delta: prev?.delta ?? prop?.delta ?? "",
      cost: kw.cost ?? 0,
      clicks: kw.clicks ?? 0,
      impressions: kw.impressions ?? 0,
      reason: prop?.reason ?? `gap_${kw.gap_to_target ?? ""}`,
    });
  }

  for (const kw of audit.overpaid_keywords || []) {
    rows.push({
      section: "overpaid",
      campaign_id: kw.campaign_id,
      campaign_name: kw.campaign_name ?? "",
      keyword_id: kw.keyword_id,
      keyword: kw.keyword ?? "",
      current_bid: kw.bid_currency ?? "",
      current_volume_pct: kw.current_volume_pct ?? "",
      need95: kw.need95 ?? "",
      need100: kw.need100 ?? "",
      proposed_bid: kw.need100 ?? "",
      delta: kw.excess_bid !== undefined ? -Math.abs(Number(kw.excess_bid)) : "",
      cost: kw.cost ?? 0,
      clicks: kw.clicks ?? 0,
      impressions: kw.impressions ?? 0,
      reason: `ratio_${kw.bid_to_need100_ratio ?? ""}x_need100`,
    });
  }

  return rows;
}

function renderMarkdown(report) {
  const lines = [];
  const audit = report.audit || {};
  const buckets = audit.summary_buckets || {};

  lines.push("# Bid Audit & Rebalance Report");
  lines.push("");
  lines.push(
    `- **Target traffic volume:** ${audit.target_volume ?? report.options.target_volume}% | **Campaigns audited:** ${audit.campaigns_audited ?? "—"} | **Total keywords:** ${fmtNum(audit.total_keywords)}`,
  );
  lines.push(
    `- **Mode:** ${report.mode} | **Managed:** ${fmtNum(buckets.managed)} | **Under target:** ${fmtNum(buckets.under_target)} | **Under 85%:** ${fmtNum(buckets.under_85)} | **Zero volume:** ${fmtNum(buckets.zero)} | **Overpaid:** ${fmtNum(buckets.overpaid)}`,
  );
  lines.push("");

  lines.push("## 1. Summary Buckets");
  lines.push("");
  lines.push(
    formatMarkdownTable(
      ["Bucket", "Count"],
      [
        ["Managed keywords", fmtNum(buckets.managed)],
        ["100%+ volume", fmtNum(buckets.gte_100)],
        ["95-99% volume", fmtNum(buckets["95_99"])],
        ["85-94% volume", fmtNum(buckets["85_94"])],
        ["65-84% volume", fmtNum(buckets["65_84"])],
        ["<65% volume", fmtNum(buckets.lt_65)],
        ["0% volume", fmtNum(buckets.zero)],
        ["Under target", fmtNum(buckets.under_target)],
        ["Under 85%", fmtNum(buckets.under_85)],
        ["Overpaid", fmtNum(buckets.overpaid)],
        ["Parked", fmtNum(buckets.parked)],
        ["Skipped (prefix)", fmtNum(buckets.skipped)],
        ["No forecast", fmtNum(buckets.no_forecast)],
      ],
      { align: ["left", "right"] },
    ),
  );
  lines.push("");

  lines.push("## 2. Coverage by Campaign");
  lines.push("");
  const byCamp = Array.isArray(audit.by_campaign) ? audit.by_campaign : [];
  lines.push(
    formatMarkdownTable(
      ["Campaign", "Managed", "Under Target", "Under 85%", "Under 65%", "Zero", "Overpaid", "Max Gap"],
      byCamp.map((c) => [
        `${c.campaign_name} (#${c.campaign_id})`,
        fmtNum(c.managed),
        fmtNum(c.under_target),
        fmtNum(c.under_85),
        fmtNum(c.under_65),
        fmtNum(c.zero),
        fmtNum(c.overpaid),
        formatPct(c.max_gap_to_target, { decimals: 0 }),
      ]),
      {
        align: ["left", "right", "right", "right", "right", "right", "right", "right"],
        emptyText: "No campaign coverage rows.",
      },
    ),
  );
  lines.push("");

  lines.push("## 3. Top Lagging Keywords");
  lines.push("");
  const lagging = Array.isArray(audit.lagging_keywords) ? audit.lagging_keywords : [];
  lines.push(
    formatMarkdownTable(
      ["Campaign", "Keyword", "Bid", "Vol %", "Need Target", "Need 100", "7d Cost", "Clicks"],
      lagging.map((k) => [
        k.campaign_name || `#${k.campaign_id}`,
        k.keyword || `#${k.keyword_id}`,
        k.bid_currency ?? "—",
        formatPct(k.current_volume_pct, { decimals: 0 }),
        k.need_target ?? k.need95 ?? "—",
        k.need100 ?? "—",
        fmtNum(k.cost, 2),
        fmtNum(k.clicks),
      ]),
      {
        align: ["left", "left", "right", "right", "right", "right", "right", "right"],
        emptyText: "No lagging keywords below target volume.",
      },
    ),
  );
  lines.push("");

  lines.push("## 4. Top Overpaid Keywords");
  lines.push("");
  const overpaid = Array.isArray(audit.overpaid_keywords) ? audit.overpaid_keywords : [];
  lines.push(
    formatMarkdownTable(
      ["Campaign", "Keyword", "Bid", "Need 100", "Ratio", "Excess Bid", "7d Cost", "Clicks"],
      overpaid.map((k) => [
        k.campaign_name || `#${k.campaign_id}`,
        k.keyword || `#${k.keyword_id}`,
        k.bid_currency ?? "—",
        k.need100 ?? "—",
        k.bid_to_need100_ratio !== undefined ? `${k.bid_to_need100_ratio}x` : "—",
        k.excess_bid ?? "—",
        fmtNum(k.cost, 2),
        fmtNum(k.clicks),
      ]),
      {
        align: ["left", "left", "right", "right", "right", "right", "right", "right"],
        emptyText: "No overpaid keywords detected.",
      },
    ),
  );

  if (report.set_bids || Array.isArray(audit.proposed_updates)) {
    lines.push("");
    lines.push("## 5. Bid Update Preview / Execution");
    lines.push("");
    const setRes = report.set_bids;
    if (!setRes) {
      lines.push(`Proposed updates: **${audit.proposed_updates?.length ?? 0}** (no set_bids call executed).`);
    } else if (setRes.dry_run) {
      lines.push(
        `- **Status:** DRY-RUN PREVIEW (no live bids modified) | **Updates:** ${setRes.count ?? setRes.preview?.length ?? 0} | **Safety:** ${setRes.safety?.safe ? "SAFE" : "VIOLATIONS"}`,
      );
      if (setRes.expected_ack) {
        lines.push(`- **Expected ack for live apply:** \`${setRes.expected_ack}\``);
      }
      if (Array.isArray(setRes.safety?.violations) && setRes.safety.violations.length > 0) {
        for (const v of setRes.safety.violations) {
          lines.push(`- **Safety violation:** ${v.message || JSON.stringify(v)}`);
        }
      }
      if (Array.isArray(setRes.preview) && setRes.preview.length > 0) {
        lines.push("");
        lines.push(
          formatMarkdownTable(
            ["Keyword ID", "Keyword", "Before", "After", "Delta"],
            setRes.preview.slice(0, 35).map((p) => [
              String(p.id ?? p.keyword_id ?? "—"),
              p.keyword || "—",
              p.current_bid ?? "—",
              p.new_bid ?? "—",
              p.delta ?? "—",
            ]),
            { align: ["right", "left", "right", "right", "right"] },
          ),
        );
      }
    } else {
      lines.push(
        `- **Status:** ${setRes.ok ? "APPLIED LIVE" : "APPLY FAILED"} | **Count:** ${setRes.count ?? 0} | **Errors:** ${setRes.errors?.length ?? 0}`,
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("## Warnings");
    lines.push("");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  return lines.join("\n");
}

/**
 * Run bid audit and optional dry-run preview / live update.
 * @param {{ callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown> }} client
 * @param {Record<string, unknown>} [opts]
 */
export async function runAuditBids(client, opts = {}) {
  const common = normalizeCommonOptions(opts);
  const auth = directAuthArgs(common);

  const targetVolume = parseOptionalInt(
    opts.targetVolume ?? opts.target_volume,
    "target-volume",
    95,
  );
  if (targetVolume < 15 || targetVolume > 100) {
    throw new Error(`Invalid target-volume ${targetVolume}: must be 15..100.`);
  }

  const parkedThreshold = parseOptionalNumber(
    opts.parkedThreshold ?? opts.parked_threshold,
    "parked-threshold",
    5,
  );
  if (parkedThreshold < 0) {
    throw new Error(`Invalid parked-threshold ${parkedThreshold}: must be >= 0.`);
  }

  const overpaidMultiplier = parseOptionalNumber(
    opts.overpaidMultiplier ?? opts.overpaid_multiplier,
    "overpaid-multiplier",
    2,
  );
  if (overpaidMultiplier <= 1) {
    throw new Error(`Invalid overpaid-multiplier ${overpaidMultiplier}: must be > 1.`);
  }

  const maxBid = parseOptionalNumber(
    opts.maxBid ?? opts.max_bid ?? opts.maxProposedBid ?? opts.max_proposed_bid,
    "max-bid",
    undefined,
  );
  if (maxBid !== undefined && maxBid <= 0) {
    throw new Error(`Invalid max-bid ${maxBid}: must be > 0.`);
  }

  const topN = parseOptionalInt(opts.topN ?? opts.top_n, "top-n", 35);
  const includeDays = parseOptionalInt(opts.days ?? opts.includePerformanceDays, "days", 7);
  const skipPrefixes = parseStringList(
    opts.skipPrefix ?? opts.skip_prefix ?? opts.skipCampaignPrefixes ?? opts.skip_campaign_prefixes,
  );

  const propose = Boolean(opts.propose);
  const apply = Boolean(opts.apply);
  const confirm = Boolean(opts.confirm);
  const rawAck = opts.acknowledgeLive ?? opts.acknowledge_live;
  const acknowledgeLive = typeof rawAck === "string" && rawAck.trim().length > 0 ? rawAck.trim() : undefined;

  const canWriteLive = apply && confirm && Boolean(acknowledgeLive);
  const shouldPreview = propose || apply;

  const auditStage = await runStage(
    SCRIPT_NAME,
    "audit_bids",
    () =>
      client.callTool("yandex_direct_audit_bids", {
        ...(common.campaignIds ? { campaign_ids: common.campaignIds } : {}),
        target_volume: targetVolume,
        ...(skipPrefixes ? { skip_campaign_prefixes: skipPrefixes } : {}),
        parked_threshold: parkedThreshold,
        overpaid_multiplier: overpaidMultiplier,
        include_performance_days: includeDays,
        propose_changes: shouldPreview,
        ...(maxBid !== undefined ? { max_proposed_bid: maxBid } : {}),
        top_n: topN,
        ...auth,
      }),
    { required: true },
  );

  const auditData = auditStage.data;
  const warnings = [];
  if (Array.isArray(auditData?.warnings)) {
    warnings.push(...auditData.warnings);
  }

  if (apply && !canWriteLive) {
    warnings.push(
      "Live bid write blocked: --apply requires BOTH --confirm and --acknowledge-live <expected_ack>. Running dry-run preview (confirm=false) instead.",
    );
  }

  let setStage = null;
  const proposedUpdates = Array.isArray(auditData?.proposed_updates)
    ? auditData.proposed_updates
    : [];

  if (shouldPreview && proposedUpdates.length > 0) {
    const updates = proposedUpdates.map((u) => ({
      keyword_id: u.keyword_id,
      search_bid: u.proposed_bid,
    }));

    const setArgs = canWriteLive
      ? {
          mode: "set",
          updates,
          confirm: true,
          acknowledge_live: acknowledgeLive,
          ...auth,
        }
      : {
          mode: "set",
          updates,
          confirm: false,
          ...auth,
        };

    setStage = await runStage(SCRIPT_NAME, canWriteLive ? "set_bids_live" : "set_bids_preview", () =>
      client.callTool("yandex_direct_set_bids", setArgs),
    );

    if (!setStage.ok && setStage.error) {
      warnings.push(`Stage ${setStage.stage}: ${setStage.error}`);
    }
    if (Array.isArray(setStage.data?.warnings)) {
      warnings.push(...setStage.data.warnings);
    }
  } else if (shouldPreview && proposedUpdates.length === 0) {
    warnings.push("No bid updates proposed by yandex_direct_audit_bids; skipped yandex_direct_set_bids.");
  }

  const mode = canWriteLive ? "live_apply" : shouldPreview ? "dry_run_preview" : "read_only_audit";
  const stages = [auditStage, ...(setStage ? [setStage] : [])];

  const report = {
    script: SCRIPT_NAME,
    mode,
    options: {
      target_volume: targetVolume,
      parked_threshold: parkedThreshold,
      overpaid_multiplier: overpaidMultiplier,
      max_proposed_bid: maxBid ?? null,
      skip_campaign_prefixes: skipPrefixes ?? [],
      propose,
      apply,
      confirm,
    },
    audit: auditData,
    set_bids: setStage ? setStage.data : null,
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
      "section",
      "campaign_id",
      "campaign_name",
      "keyword_id",
      "keyword",
      "current_bid",
      "current_volume_pct",
      "need95",
      "need100",
      "proposed_bid",
      "delta",
      "cost",
      "clicks",
      "impressions",
      "reason",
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
      "target-volume": { type: "string" },
      "skip-prefix": { type: "string", multiple: true },
      "parked-threshold": { type: "string" },
      "overpaid-multiplier": { type: "string" },
      "max-bid": { type: "string" },
      "top-n": { type: "string" },
      days: { type: "string" },
      propose: { type: "boolean", default: false },
      "acknowledge-live": { type: "string" },
    },
    run: (client, parsed) =>
      runAuditBids(client, {
        ...parsed,
        skipPrefix: parsed.skipPrefix,
      }),
  });
}
