import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import {
  createStderrLogger,
  currencyToMicros,
  fetchDirectPaginated,
  microsToCurrency,
} from "../lib/direct-batch.js";
import {
  analyzeAuctionCoverage,
  fetchKeywordBidsWithMeta,
  type AuctionCoverageAnalysis,
} from "../lib/direct-bids.js";
import { parseNumber, runDirectReport, type DirectDateRangeType } from "../lib/direct-reports.js";

const logger = createStderrLogger("direct-audit-bids");

const AUDIT_MAX_KEYWORDS = 50_000;
const MAX_PROPOSED_UPDATES = 500;
const MOSCOW_OFFSET_MS = 3 * 3600_000;
const DAY_MS = 86_400_000;

export const DirectAuditBidsInputSchema = z.object({
  campaign_ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Campaign IDs to audit. Omit to automatically audit all active (State='ON') campaigns."),
  target_volume: z
    .number()
    .int()
    .min(15)
    .max(100)
    .default(95)
    .describe("Target auction traffic volume percentage (15..100, default 95)"),
  skip_campaign_prefixes: z
    .array(z.string().min(1))
    .optional()
    .describe("Campaign name prefixes excluded from coverage bucketing (e.g. ['По минималке'])"),
  parked_threshold: z
    .number()
    .nonnegative()
    .default(5)
    .describe("Currency threshold at or below which bids are treated as parked (default 5)"),
  overpaid_multiplier: z
    .number()
    .gt(1)
    .default(2.0)
    .describe("Flag keywords as overpaid when bid > need100 * overpaid_multiplier (default 2.0)"),
  include_performance_days: z
    .number()
    .int()
    .min(0)
    .max(60)
    .default(7)
    .describe("Lookback days (0..60, default 7) for CRITERIA_PERFORMANCE_REPORT spend/impressions join; 0 disables"),
  propose_changes: z
    .boolean()
    .default(false)
    .describe("When true, generate read-only proposed_updates for yandex_direct_set_bids (zero writes)"),
  max_proposed_bid: z
    .number()
    .positive()
    .optional()
    .describe("Optional currency ceiling for proposed bid raises when propose_changes is true"),
  top_n: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(35)
    .describe("Max entries in lagging_keywords, overpaid_keywords, and top_spend_keywords (1..200, default 35)"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Account label from list_accounts (optional if default account is configured)"),
  client_login: z
    .string()
    .min(1)
    .optional()
    .describe("Yandex Direct agency sub-client login, sent as the Client-Login header"),
});

interface DirectCampaignRecord {
  Id: number;
  Name?: string;
  State?: string;
  Status?: string;
  Type?: string;
}

interface KeywordPerformance {
  impressions: number;
  clicks: number;
  cost: number;
  avg_impression_position: number | null;
}

interface SummaryBuckets {
  managed: number;
  gte_100: number;
  "95_99": number;
  "85_94": number;
  "65_84": number;
  lt_65: number;
  zero: number;
  overpaid: number;
  parked: number;
  skipped: number;
  no_forecast: number;
  under_target: number;
  under_85: number;
}

interface CampaignAuditRow {
  campaign_id: number;
  campaign_name: string;
  managed: number;
  under_target: number;
  under_85: number;
  under_65: number;
  zero: number;
  overpaid: number;
  max_gap_to_target: number;
}

interface AuditedKeywordEntry extends AuctionCoverageAnalysis {
  campaign_name: string;
  impressions: number;
  clicks: number;
  cost: number;
  avg_impression_position: number | null;
}

interface OverpaidKeywordEntry extends AuditedKeywordEntry {
  bid_to_need100_ratio: number;
  excess_bid: number;
}

interface ProposedBidUpdate {
  keyword_id: number;
  campaign_id: number;
  campaign_name: string;
  keyword: string;
  current_bid: number;
  proposed_bid: number;
  proposed_bid_micros: number;
  delta: number;
  reason: string;
}

type PendingPerformanceInfo =
  | false
  | {
      pending: true;
      report_name: string;
      retry_after_ms: number;
      message: string;
    };

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

function emptyBuckets(): SummaryBuckets {
  return {
    managed: 0,
    gte_100: 0,
    "95_99": 0,
    "85_94": 0,
    "65_84": 0,
    lt_65: 0,
    zero: 0,
    overpaid: 0,
    parked: 0,
    skipped: 0,
    no_forecast: 0,
    under_target: 0,
    under_85: 0,
  };
}

function resolvePerformanceDateRange(days: number, now = new Date()): {
  date_range_type: DirectDateRangeType;
  date_from?: string;
  date_to?: string;
} {
  if (days === 7) return { date_range_type: "LAST_7_DAYS" };
  if (days === 30) return { date_range_type: "LAST_30_DAYS" };
  const moscowNow = new Date(now.getTime() + MOSCOW_OFFSET_MS);
  const dateTo = moscowNow.toISOString().slice(0, 10);
  const dateFrom = new Date(moscowNow.getTime() - (days - 1) * DAY_MS).toISOString().slice(0, 10);
  return {
    date_range_type: "CUSTOM_DATE",
    date_from: dateFrom,
    date_to: dateTo,
  };
}

async function resolveCampaignDirectory(opts: {
  campaignIds?: number[];
  account?: string;
  clientLogin?: string;
}): Promise<
  | {
      ok: true;
      campaignIds: number[];
      campaignNameMap: Map<number, string>;
      warnings: string[];
    }
  | {
      ok: false;
      status: number;
      error: unknown;
      warnings: string[];
    }
> {
  const explicitIds = opts.campaignIds;
  const selectionCriteria: Record<string, unknown> = explicitIds
    ? { Ids: explicitIds }
    : { States: ["ON"] };

  const res = await fetchDirectPaginated<DirectCampaignRecord>({
    endpoint: "/json/v5/campaigns",
    resultKey: "Campaigns",
    selectionCriteria,
    params: { FieldNames: ["Id", "Name", "State", "Status", "Type"] },
    chunkField: explicitIds ? "Ids" : undefined,
    account: opts.account,
    client_login: opts.clientLogin,
  });

  const warnings = [...res.warnings];

  if (!res.ok) {
    if (!explicitIds) {
      return {
        ok: false,
        status: res.status,
        error: res.error,
        warnings,
      };
    }
    warnings.push(
      `Failed to resolve campaign names (status ${res.status}); using fallback campaign ID labels.`,
    );
    const fallbackMap = new Map<number, string>();
    for (const id of explicitIds) {
      fallbackMap.set(id, `Campaign #${id}`);
    }
    return { ok: true, campaignIds: [...explicitIds], campaignNameMap: fallbackMap, warnings };
  }

  const campaignNameMap = new Map<number, string>();
  const discoveredIds: number[] = [];

  for (const camp of res.items) {
    if (typeof camp.Id !== "number" || !Number.isFinite(camp.Id)) continue;
    discoveredIds.push(camp.Id);
    campaignNameMap.set(camp.Id, camp.Name?.trim() || `Campaign #${camp.Id}`);
  }

  if (explicitIds) {
    for (const id of explicitIds) {
      if (!campaignNameMap.has(id)) {
        campaignNameMap.set(id, `Campaign #${id}`);
      }
    }
    return { ok: true, campaignIds: [...explicitIds], campaignNameMap, warnings };
  }

  return { ok: true, campaignIds: discoveredIds, campaignNameMap, warnings };
}

async function fetchPerformanceByKeyword(opts: {
  days: number;
  campaignIds: number[];
  account?: string;
  clientLogin?: string;
}): Promise<{
  byKeyword: Map<number, KeywordPerformance>;
  pendingReport: PendingPerformanceInfo;
  warnings: string[];
}> {
  const byKeyword = new Map<number, KeywordPerformance>();
  const warnings: string[] = [];

  if (opts.days <= 0 || opts.campaignIds.length === 0) {
    return { byKeyword, pendingReport: false, warnings };
  }

  const dateRange = resolvePerformanceDateRange(opts.days);
  const reportRes = await runDirectReport({
    report_type: "CRITERIA_PERFORMANCE_REPORT",
    date_range_type: dateRange.date_range_type,
    date_from: dateRange.date_from,
    date_to: dateRange.date_to,
    field_names: [
      "CriterionId",
      "CampaignId",
      "AdGroupId",
      "Impressions",
      "Clicks",
      "Cost",
      "AvgImpressionPosition",
    ],
    campaign_ids: opts.campaignIds,
    report_prefix: "audit-bids",
    account: opts.account,
    client_login: opts.clientLogin,
  });

  if (!reportRes.ok) {
    if (reportRes.pending) {
      warnings.push(
        `Performance report ${reportRes.report_name} is still pending; returning live bid audit without spend/impressions.`,
      );
      return {
        byKeyword,
        pendingReport: {
          pending: true,
          report_name: reportRes.report_name,
          retry_after_ms: reportRes.retry_after_ms,
          message: reportRes.message,
        },
        warnings,
      };
    }
    warnings.push(
      `Performance report failed (status ${reportRes.status}); returning live bid audit without spend/impressions.`,
    );
    return { byKeyword, pendingReport: false, warnings };
  }

  const accumulators = new Map<
    number,
    {
      impressions: number;
      clicks: number;
      rawCost: number;
      weightedImpPos: number;
      impWithPos: number;
    }
  >();

  for (const row of reportRes.rows) {
    const criterionId = Number(row.CriterionId);
    if (!Number.isInteger(criterionId) || criterionId <= 0) continue;

    const impressions = parseNumber(row.Impressions);
    const clicks = parseNumber(row.Clicks);
    const rawCost = parseNumber(row.Cost);
    const impPos = parseNumber(row.AvgImpressionPosition);

    let acc = accumulators.get(criterionId);
    if (!acc) {
      acc = {
        impressions: 0,
        clicks: 0,
        rawCost: 0,
        weightedImpPos: 0,
        impWithPos: 0,
      };
      accumulators.set(criterionId, acc);
    }

    acc.impressions += impressions;
    acc.clicks += clicks;
    acc.rawCost += rawCost;
    if (impPos > 0 && impressions > 0) {
      acc.weightedImpPos += impPos * impressions;
      acc.impWithPos += impressions;
    }
  }

  for (const [criterionId, acc] of accumulators.entries()) {
    byKeyword.set(criterionId, {
      impressions: acc.impressions,
      clicks: acc.clicks,
      cost: microsToCurrency(acc.rawCost),
      avg_impression_position:
        acc.impWithPos > 0 ? roundTo(acc.weightedImpPos / acc.impWithPos, 4) : null,
    });
  }

  return { byKeyword, pendingReport: false, warnings };
}

function isManagedBucket(bucket: AuctionCoverageAnalysis["bucket"]): boolean {
  return bucket !== "skipped" && bucket !== "parked" && bucket !== "no_forecast";
}

function compareLagging(a: AuditedKeywordEntry, b: AuditedKeywordEntry): number {
  const aActive = a.cost > 0 || a.impressions > 0 ? 1 : 0;
  const bActive = b.cost > 0 || b.impressions > 0 ? 1 : 0;
  if (aActive !== bActive) return bActive - aActive;
  if (a.cost !== b.cost) return b.cost - a.cost;
  if (a.impressions !== b.impressions) return b.impressions - a.impressions;
  if (a.gap_to_target !== b.gap_to_target) return b.gap_to_target - a.gap_to_target;
  if (a.current_volume_pct !== b.current_volume_pct) {
    return a.current_volume_pct - b.current_volume_pct;
  }
  return a.keyword_id - b.keyword_id;
}

function compareOverpaid(a: OverpaidKeywordEntry, b: OverpaidKeywordEntry): number {
  if (a.cost !== b.cost) return b.cost - a.cost;
  if (a.bid_to_need100_ratio !== b.bid_to_need100_ratio) {
    return b.bid_to_need100_ratio - a.bid_to_need100_ratio;
  }
  if (a.excess_bid !== b.excess_bid) return b.excess_bid - a.excess_bid;
  return a.keyword_id - b.keyword_id;
}

function compareSpend(a: AuditedKeywordEntry, b: AuditedKeywordEntry): number {
  if (a.cost !== b.cost) return b.cost - a.cost;
  if (a.impressions !== b.impressions) return b.impressions - a.impressions;
  return a.keyword_id - b.keyword_id;
}

function buildProposedUpdate(
  entry: AuditedKeywordEntry,
  targetVolume: number,
  maxProposedBid?: number,
): ProposedBidUpdate | null {
  if (entry.need_target === null) return null;

  const rawTarget = entry.need_target;
  const capped =
    maxProposedBid !== undefined
      ? roundTo(Math.min(rawTarget, maxProposedBid), 2)
      : rawTarget;

  if (capped <= entry.bid_currency) {
    return null;
  }

  const delta = roundTo(capped - entry.bid_currency, 2);
  const wasCapped = maxProposedBid !== undefined && capped < rawTarget;
  const reason = wasCapped
    ? `Raise ${entry.current_volume_pct}% -> target ${targetVolume}% (need=${rawTarget}, capped at max_proposed_bid=${maxProposedBid})`
    : `Raise ${entry.current_volume_pct}% -> target ${targetVolume}% (need=${rawTarget})`;

  return {
    keyword_id: entry.keyword_id,
    campaign_id: entry.campaign_id,
    campaign_name: entry.campaign_name,
    keyword: entry.keyword ?? "",
    current_bid: entry.bid_currency,
    proposed_bid: capped,
    proposed_bid_micros: currencyToMicros(capped),
    delta,
    reason,
  };
}

/**
 * Full-account or multi-campaign live bid audit against Direct AuctionBids tiers,
 * joined with optional 7-day CRITERIA_PERFORMANCE_REPORT spend/impressions/position.
 * Read-only (when `propose_changes: true`, emits reviewable `proposed_updates` without writing).
 */
export async function runDirectAuditBids(input: z.input<typeof DirectAuditBidsInputSchema>) {
  const parsed = DirectAuditBidsInputSchema.parse(input);

  logger.debug("Starting bid audit", {
    explicitCampaigns: parsed.campaign_ids?.length ?? 0,
    targetVolume: parsed.target_volume,
    includePerformanceDays: parsed.include_performance_days,
    proposeChanges: parsed.propose_changes,
    topN: parsed.top_n,
  });

  try {
    const dir = await resolveCampaignDirectory({
      campaignIds: parsed.campaign_ids,
      account: parsed.account,
      clientLogin: parsed.client_login,
    });

    if (!dir.ok) {
      logger.error("Failed to list active campaigns", { status: dir.status });
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: false,
                status: dir.status,
                error: dir.error,
                warnings: dir.warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    const warnings: string[] = [...dir.warnings];

    if (dir.campaignIds.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: true,
                target_volume: parsed.target_volume,
                campaigns_audited: 0,
                total_keywords: 0,
                truncated: false,
                pending_performance_report: false,
                summary_buckets: emptyBuckets(),
                by_campaign: [],
                lagging_keywords: [],
                overpaid_keywords: [],
                top_spend_keywords: [],
                ...(parsed.propose_changes ? { proposed_updates: [] } : {}),
                warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    const bidsRes = await fetchKeywordBidsWithMeta({
      campaign_ids: dir.campaignIds,
      serving_statuses: ["ELIGIBLE"],
      include_forecast: true,
      include_keyword_text: true,
      max_total: AUDIT_MAX_KEYWORDS,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    warnings.push(...bidsRes.warnings);

    if (!bidsRes.ok) {
      logger.error("Failed to fetch keyword bids for audit", { status: bidsRes.status });
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: false,
                status: bidsRes.status,
                error: bidsRes.error,
                warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    const perfResult = await fetchPerformanceByKeyword({
      days: parsed.include_performance_days,
      campaignIds: dir.campaignIds,
      account: parsed.account,
      clientLogin: parsed.client_login,
    });
    warnings.push(...perfResult.warnings);

    const summaryBuckets = emptyBuckets();
    const campaignMap = new Map<number, CampaignAuditRow>();

    for (const campaignId of dir.campaignIds) {
      campaignMap.set(campaignId, {
        campaign_id: campaignId,
        campaign_name: dir.campaignNameMap.get(campaignId) ?? `Campaign #${campaignId}`,
        managed: 0,
        under_target: 0,
        under_85: 0,
        under_65: 0,
        zero: 0,
        overpaid: 0,
        max_gap_to_target: 0,
      });
    }

    const laggingAll: AuditedKeywordEntry[] = [];
    const overpaidAll: OverpaidKeywordEntry[] = [];
    const spendAll: AuditedKeywordEntry[] = [];

    for (const record of bidsRes.records) {
      const campaignName =
        dir.campaignNameMap.get(record.CampaignId) ?? `Campaign #${record.CampaignId}`;

      const analysis = analyzeAuctionCoverage(
        { ...record, CampaignName: campaignName },
        {
          targetVolume: parsed.target_volume,
          parkedThreshold: parsed.parked_threshold,
          overpaidMultiplier: parsed.overpaid_multiplier,
          skipCampaignPrefixes: parsed.skip_campaign_prefixes,
        },
      );

      const perf = perfResult.byKeyword.get(analysis.keyword_id) ?? {
        impressions: 0,
        clicks: 0,
        cost: 0,
        avg_impression_position: null,
      };

      const entry: AuditedKeywordEntry = {
        ...analysis,
        campaign_name: campaignName,
        impressions: perf.impressions,
        clicks: perf.clicks,
        cost: perf.cost,
        avg_impression_position: perf.avg_impression_position,
      };

      summaryBuckets[analysis.bucket]++;

      let campRow = campaignMap.get(analysis.campaign_id);
      if (!campRow) {
        campRow = {
          campaign_id: analysis.campaign_id,
          campaign_name: campaignName,
          managed: 0,
          under_target: 0,
          under_85: 0,
          under_65: 0,
          zero: 0,
          overpaid: 0,
          max_gap_to_target: 0,
        };
        campaignMap.set(analysis.campaign_id, campRow);
      }

      if (analysis.bucket !== "skipped" && perf.cost > 0) {
        spendAll.push(entry);
      }

      if (!isManagedBucket(analysis.bucket)) {
        continue;
      }

      summaryBuckets.managed++;
      campRow.managed++;

      if (analysis.current_volume_pct < parsed.target_volume) {
        summaryBuckets.under_target++;
        campRow.under_target++;
        if (analysis.gap_to_target > campRow.max_gap_to_target) {
          campRow.max_gap_to_target = analysis.gap_to_target;
        }
        laggingAll.push(entry);
      }

      if (analysis.current_volume_pct < 85) {
        summaryBuckets.under_85++;
        campRow.under_85++;
      }

      if (analysis.current_volume_pct < 65) {
        campRow.under_65++;
      }

      if (analysis.bucket === "zero") {
        campRow.zero++;
      }

      if (analysis.overpaid && analysis.need100 !== null && analysis.need100 > 0) {
        summaryBuckets.overpaid++;
        campRow.overpaid++;
        overpaidAll.push({
          ...entry,
          bid_to_need100_ratio: roundTo(analysis.bid_currency / analysis.need100, 2),
          excess_bid: roundTo(analysis.bid_currency - analysis.need100, 2),
        });
      }
    }

    const byCampaign = Array.from(campaignMap.values()).sort((a, b) => {
      if (a.under_target !== b.under_target) return b.under_target - a.under_target;
      if (a.max_gap_to_target !== b.max_gap_to_target) {
        return b.max_gap_to_target - a.max_gap_to_target;
      }
      return a.campaign_id - b.campaign_id;
    });

    laggingAll.sort(compareLagging);
    overpaidAll.sort(compareOverpaid);
    spendAll.sort(compareSpend);

    const laggingKeywords = laggingAll.slice(0, parsed.top_n);
    const overpaidKeywords = overpaidAll.slice(0, parsed.top_n);
    const topSpendKeywords = spendAll.slice(0, parsed.top_n);

    let proposedUpdates: ProposedBidUpdate[] | undefined;
    if (parsed.propose_changes) {
      const candidates: ProposedBidUpdate[] = [];
      for (const entry of laggingAll) {
        const proposal = buildProposedUpdate(entry, parsed.target_volume, parsed.max_proposed_bid);
        if (proposal) {
          candidates.push(proposal);
        }
      }
      if (candidates.length > MAX_PROPOSED_UPDATES) {
        warnings.push(
          `proposed_updates truncated from ${candidates.length} to ${MAX_PROPOSED_UPDATES} entries.`,
        );
        proposedUpdates = candidates.slice(0, MAX_PROPOSED_UPDATES);
      } else {
        proposedUpdates = candidates;
      }
    }

    logger.info("direct-audit-bids completed", {
      campaigns: dir.campaignIds.length,
      keywords: bidsRes.records.length,
      managed: summaryBuckets.managed,
      underTarget: summaryBuckets.under_target,
      overpaid: summaryBuckets.overpaid,
      pendingPerformance: Boolean(perfResult.pendingReport),
    });

    const payload = {
      ok: true,
      target_volume: parsed.target_volume,
      campaigns_audited: dir.campaignIds.length,
      total_keywords: bidsRes.records.length,
      truncated: bidsRes.truncated,
      pending_performance_report: perfResult.pendingReport,
      summary_buckets: summaryBuckets,
      by_campaign: byCampaign,
      lagging_keywords: laggingKeywords,
      overpaid_keywords: overpaidKeywords,
      top_spend_keywords: topSpendKeywords,
      ...(proposedUpdates !== undefined ? { proposed_updates: proposedUpdates } : {}),
      warnings,
    };

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  } catch (err) {
    logger.error("direct-audit-bids threw error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return errorToMcpContent(err);
  }
}
