import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { executeApiCall } from "../lib/api-gateway.js";
import { isDirectAccessDenied } from "../lib/api/direct-access.js";
import {
  createStderrLogger,
  fetchDirectPaginated,
  microsToCurrency,
} from "../lib/direct-batch.js";
import {
  aggregateReportRows,
  parseNumber,
  runDirectReport,
  type AggregatedMetrics,
  type AggregatedReportRow,
} from "../lib/direct-reports.js";
import { buildBidModifierGetPayload } from "../lib/payloads/bid-modifiers.js";

const logger = createStderrLogger("direct-account-health");

const MOSCOW_OFFSET_MS = 3 * 3600_000;
const DAY_MS = 86_400_000;
const NON_ARCHIVED_STATES = ["ON", "SUSPENDED", "OFF", "ENDED", "CONVERTED"] as const;
const NON_BUDGET_SIDE_TYPES = new Set(["SERVING_OFF", "NETWORK_DEFAULT", "MAXIMUM_COVERAGE"]);
const CAMPAIGN_FIELD_NAMES = [
  "Id",
  "Name",
  "Type",
  "State",
  "Status",
  "StatusPayment",
  "StatusClarification",
  "Currency",
  "DailyBudget",
  "Funds",
];
const CAMPAIGN_TYPED_FIELD_NAMES = ["BiddingStrategy", "CounterIds"];
const MAX_MODERATION_ITEMS = 100;
const MAX_RARELY_SERVED_ITEMS = 100;
const MAX_NEGATIVE_MODIFIER_ITEMS = 100;
const MAX_TOP_CAMPAIGNS = 25;

export const DirectAccountHealthInputSchema = z.object({
  campaign_ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Optional campaign IDs to inspect. Omit to inspect all non-archived campaigns, prioritizing ON and SUSPENDED."),
  days: z
    .number()
    .int()
    .min(1)
    .max(60)
    .default(14)
    .describe("Lookback window in days in Europe/Moscow time (1..60, default 14)"),
  include_changes: z
    .boolean()
    .default(true)
    .describe("Check /json/v5/changes for modifications over the last 7 days (default true)"),
  goals: z
    .array(z.number().int().positive())
    .optional()
    .describe("Optional Metrika goal IDs to include in performance metrics"),
  tight_budget_cpc_multiplier: z
    .number()
    .positive()
    .default(5)
    .describe("Flag active campaigns whose effective daily budget is below multiplier * avg_cpc (default 5)"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Account label from list_accounts (optional if a default account is configured)"),
  client_login: z
    .string()
    .min(1)
    .optional()
    .describe("Yandex Direct agency sub-client login (Client-Login header)"),
});

export type HealthAlertSeverity = "high" | "medium" | "info";
export type HealthAlertCode =
  | "TIGHT_BUDGET"
  | "REJECTED_ADS"
  | "RARELY_SERVED_GROUPS"
  | "NEGATIVE_BID_MODIFIERS"
  | "PAYMENT_OR_STATUS_ISSUE"
  | "SPEND_DROP";

export interface HealthAlert {
  severity: HealthAlertSeverity;
  code: HealthAlertCode;
  campaign_id?: number;
  campaign_name?: string;
  message: string;
  details?: Record<string, unknown>;
}

interface DirectCampaignRecord {
  Id: number;
  Name?: string;
  Type?: string;
  State?: string;
  Status?: string;
  StatusPayment?: string;
  StatusClarification?: string;
  Currency?: string;
  DailyBudget?: { Amount?: number | string; Mode?: string };
  Funds?: Record<string, unknown>;
  UnifiedCampaign?: Record<string, unknown>;
  TextCampaign?: Record<string, unknown>;
}

interface DirectAdGroupRecord {
  Id: number;
  Name?: string;
  CampaignId: number;
  Status?: string;
  ServingStatus?: string;
}

interface DirectAdRecord {
  Id: string | number;
  AdGroupId: number;
  CampaignId: number;
  Status?: string;
  State?: string;
  Type?: string;
  StatusClarification?: string;
}

interface TightBudgetEntry {
  campaign_id: number;
  campaign_name: string;
  effective_daily_budget: number;
  budget_source: "daily_budget" | "weekly_spend_limit_div_7";
  avg_cpc: number;
  recommended_min_daily_budget: number | null;
  recent_daily_spend: number;
  utilization_pct: number | null;
  reasons: Array<"budget_below_cpc_multiplier" | "near_daily_cap">;
}

interface NegativeBidModifierEntry {
  id: string | number;
  campaign_id: number;
  campaign_name?: string;
  ad_group_id?: number;
  level?: string;
  type?: string;
  bid_modifier: number;
  details?: Record<string, unknown>;
}

interface PendingReportEntry {
  report_name: string;
  retry_after_ms: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function formatMoscowDate(date: Date): string {
  return new Date(date.getTime() + MOSCOW_OFFSET_MS).toISOString().slice(0, 10);
}

function shiftDateDays(dateStr: string, deltaDays: number): string {
  const base = new Date(`${dateStr}T00:00:00Z`);
  return new Date(base.getTime() + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function statePriority(state: string | undefined): number {
  switch (state) {
    case "ON":
      return 0;
    case "SUSPENDED":
      return 1;
    case "OFF":
      return 2;
    case "ENDED":
      return 3;
    case "CONVERTED":
      return 4;
    default:
      return 5;
  }
}

function shouldFallbackToV5(status: number, error: unknown): boolean {
  if (status === 403 || status >= 500) return false;
  if (isPlainObject(error) && "error_code" in error) {
    const code = Number(error.error_code);
    if (isDirectAccessDenied(code)) return false;
  }
  return true;
}

function extractWeeklySpendLimitFromSide(side: unknown): number | null {
  if (!isPlainObject(side)) return null;
  const strategyType = typeof side.BiddingStrategyType === "string" ? side.BiddingStrategyType : undefined;
  if (strategyType && NON_BUDGET_SIDE_TYPES.has(strategyType)) return null;

  if (side.WeeklySpendLimit !== undefined && side.WeeklySpendLimit !== null) {
    const amount = microsToCurrency(side.WeeklySpendLimit as number | string);
    if (amount > 0) return amount;
  }

  for (const val of Object.values(side)) {
    if (isPlainObject(val) && val.WeeklySpendLimit !== undefined && val.WeeklySpendLimit !== null) {
      const amount = microsToCurrency(val.WeeklySpendLimit as number | string);
      if (amount > 0) return amount;
    }
  }
  return null;
}

function extractEffectiveDailyBudget(campaign: DirectCampaignRecord): {
  dailyBudget: number;
  source: "daily_budget" | "weekly_spend_limit_div_7";
} | null {
  const container = isPlainObject(campaign.UnifiedCampaign)
    ? campaign.UnifiedCampaign
    : isPlainObject(campaign.TextCampaign)
      ? campaign.TextCampaign
      : undefined;

  const strategy = container && isPlainObject(container.BiddingStrategy)
    ? container.BiddingStrategy
    : undefined;

  if (strategy) {
    const weekly =
      extractWeeklySpendLimitFromSide(strategy.Search) ??
      extractWeeklySpendLimitFromSide(strategy.Network);
    if (weekly !== null && weekly > 0) {
      return {
        dailyBudget: roundTo(weekly / 7, 2),
        source: "weekly_spend_limit_div_7",
      };
    }
  }

  if (isPlainObject(campaign.DailyBudget) && campaign.DailyBudget.Amount !== undefined) {
    const daily = microsToCurrency(campaign.DailyBudget.Amount);
    if (daily > 0) {
      return {
        dailyBudget: roundTo(daily, 2),
        source: "daily_budget",
      };
    }
  }

  return null;
}

function extractNegativeBidModifiers(
  modifiers: Array<Record<string, unknown>>,
  campaignNames: Map<number, string>,
): NegativeBidModifierEntry[] {
  const extracted: NegativeBidModifierEntry[] = [];

  for (const mod of modifiers) {
    const id = (mod.Id as string | number | undefined) ?? "unknown";
    const campaignId = Number(mod.CampaignId);
    const adGroupId = mod.AdGroupId !== undefined && mod.AdGroupId !== null ? Number(mod.AdGroupId) : undefined;
    const level = typeof mod.Level === "string" ? mod.Level : undefined;
    const type = typeof mod.Type === "string" ? mod.Type : undefined;
    const campaignName = Number.isFinite(campaignId) ? campaignNames.get(campaignId) : undefined;

    for (const [key, value] of Object.entries(mod)) {
      if (key.endsWith("Adjustment") && isPlainObject(value)) {
        const bm = Number(value.BidModifier);
        if (value.BidModifier !== undefined && value.BidModifier !== null && Number.isFinite(bm) && bm < 100) {
          const { BidModifier: _bm, ...rest } = value;
          extracted.push({
            id,
            campaign_id: campaignId,
            ...(campaignName ? { campaign_name: campaignName } : {}),
            ...(adGroupId !== undefined && Number.isFinite(adGroupId) ? { ad_group_id: adGroupId } : {}),
            ...(level ? { level } : {}),
            ...(type ? { type } : {}),
            bid_modifier: bm,
            ...(Object.keys(rest).length > 0 ? { details: rest } : {}),
          });
        }
      } else if (key.endsWith("Adjustments") && Array.isArray(value)) {
        for (const item of value) {
          if (!isPlainObject(item)) continue;
          const bm = Number(item.BidModifier);
          if (item.BidModifier !== undefined && item.BidModifier !== null && Number.isFinite(bm) && bm < 100) {
            const { BidModifier: _bm, ...rest } = item;
            extracted.push({
              id,
              campaign_id: campaignId,
              ...(campaignName ? { campaign_name: campaignName } : {}),
              ...(adGroupId !== undefined && Number.isFinite(adGroupId) ? { ad_group_id: adGroupId } : {}),
              ...(level ? { level } : {}),
              ...(type ? { type } : {}),
              bid_modifier: bm,
              ...(Object.keys(rest).length > 0 ? { details: rest } : {}),
            });
          }
        }
      }
    }
  }

  return extracted;
}

function buildRecentDailySpendByCampaign(
  rows: Array<Record<string, string>>,
  todayDate: string,
): Map<string, number> {
  const byCampaignDay = new Map<string, Map<string, number>>();

  for (const row of rows) {
    const campaignId = row.CampaignId;
    const date = row.Date;
    if (!campaignId || !date) continue;
    const cost = microsToCurrency(parseNumber(row.Cost), 4);
    let daysMap = byCampaignDay.get(campaignId);
    if (!daysMap) {
      daysMap = new Map<string, number>();
      byCampaignDay.set(campaignId, daysMap);
    }
    daysMap.set(date, (daysMap.get(date) ?? 0) + cost);
  }

  const out = new Map<string, number>();
  for (const [campaignId, daysMap] of byCampaignDay.entries()) {
    const allDates = [...daysMap.keys()].sort();
    const completedDates = allDates.filter((d) => d < todayDate);
    const candidateDates = completedDates.length > 0 ? completedDates : allDates;
    const recentSlice = candidateDates.slice(-3);
    if (recentSlice.length === 0) continue;
    const sum = recentSlice.reduce((acc, d) => acc + (daysMap.get(d) ?? 0), 0);
    out.set(campaignId, roundTo(sum / recentSlice.length, 2));
  }
  return out;
}

function detectSpendDrop(
  dailyTrend: AggregatedReportRow[],
  todayDate: string,
): HealthAlert | null {
  const completed = dailyTrend.filter((r) => String(r.Date ?? "") < todayDate);
  if (completed.length < 4) return null;

  const recent = completed.slice(-3);
  const baseline = completed.slice(0, -3);
  const recentAvg = recent.reduce((acc, r) => acc + r.cost, 0) / recent.length;
  const baselineAvg = baseline.reduce((acc, r) => acc + r.cost, 0) / baseline.length;

  if (baselineAvg <= 0) return null;
  const dropRatio = (baselineAvg - recentAvg) / baselineAvg;
  if (dropRatio < 0.5) return null;

  return {
    severity: dropRatio >= 0.7 || recentAvg === 0 ? "high" : "medium",
    code: "SPEND_DROP",
    message: `Recent 3-day average daily spend (${roundTo(recentAvg, 2)}) dropped ${roundTo(dropRatio * 100, 1)}% vs earlier baseline (${roundTo(baselineAvg, 2)}).`,
    details: {
      recent_avg_daily_spend: roundTo(recentAvg, 2),
      baseline_avg_daily_spend: roundTo(baselineAvg, 2),
      drop_pct: roundTo(dropRatio * 100, 1),
    },
  };
}

export async function runDirectAccountHealth(input: z.input<typeof DirectAccountHealthInputSchema>) {
  const parsed = DirectAccountHealthInputSchema.parse(input);
  const now = new Date();
  const todayMoscow = formatMoscowDate(now);
  const dateFrom = shiftDateDays(todayMoscow, -(parsed.days - 1));
  const dateTo = todayMoscow;
  const warnings: string[] = [];

  logger.debug("Starting Direct account health check", {
    days: parsed.days,
    date_from: dateFrom,
    date_to: dateTo,
    campaign_ids_count: parsed.campaign_ids?.length ?? 0,
    include_changes: parsed.include_changes,
    tight_budget_cpc_multiplier: parsed.tight_budget_cpc_multiplier,
  });

  try {
    // 1. Fetch campaigns (v501 with fallback to v5)
    const campaignSelection: Record<string, unknown> =
      parsed.campaign_ids && parsed.campaign_ids.length > 0
        ? { Ids: parsed.campaign_ids }
        : { States: [...NON_ARCHIVED_STATES] };

    let campaignsRes = await fetchDirectPaginated<DirectCampaignRecord>({
      endpoint: "/json/v501/campaigns",
      resultKey: "Campaigns",
      selectionCriteria: campaignSelection,
      params: {
        FieldNames: CAMPAIGN_FIELD_NAMES,
        UnifiedCampaignFieldNames: CAMPAIGN_TYPED_FIELD_NAMES,
        TextCampaignFieldNames: CAMPAIGN_TYPED_FIELD_NAMES,
      },
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!campaignsRes.ok && shouldFallbackToV5(campaignsRes.status, campaignsRes.error)) {
      logger.warn("v501 campaigns.get rejected combined fields, falling back to v5", {
        status: campaignsRes.status,
      });
      warnings.push("v501 campaigns.get rejected combined fields; fell back to /json/v5/campaigns.");
      campaignsRes = await fetchDirectPaginated<DirectCampaignRecord>({
        endpoint: "/json/v5/campaigns",
        resultKey: "Campaigns",
        selectionCriteria: campaignSelection,
        params: {
          FieldNames: CAMPAIGN_FIELD_NAMES,
          TextCampaignFieldNames: CAMPAIGN_TYPED_FIELD_NAMES,
        },
        account: parsed.account,
        client_login: parsed.client_login,
      });
    }

    if (!campaignsRes.ok) {
      logger.error("Failed to fetch campaigns for account health", {
        status: campaignsRes.status,
        error: campaignsRes.error,
      });
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: false,
                status: campaignsRes.status,
                error: campaignsRes.error,
                warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    warnings.push(...campaignsRes.warnings);

    const rawCampaigns = campaignsRes.items.filter((c) => {
      if (parsed.campaign_ids && parsed.campaign_ids.length > 0) return true;
      return c.State !== "ARCHIVED";
    });

    const campaigns = [...rawCampaigns].sort(
      (a, b) => statePriority(a.State) - statePriority(b.State) || Number(a.Id) - Number(b.Id),
    );

    const campaignNames = new Map<number, string>();
    const campaignsByState: Record<string, number> = {};
    let currency: string | null = null;
    const activeCampaignIds: number[] = [];

    for (const camp of campaigns) {
      const id = Number(camp.Id);
      if (Number.isFinite(id)) {
        campaignNames.set(id, camp.Name ?? `Campaign ${id}`);
      }
      const st = camp.State ?? "UNKNOWN";
      campaignsByState[st] = (campaignsByState[st] ?? 0) + 1;
      if (!currency && typeof camp.Currency === "string" && camp.Currency.trim()) {
        currency = camp.Currency.trim().toUpperCase();
      }
      if (camp.State === "ON" && Number.isFinite(id)) {
        activeCampaignIds.push(id);
      }
    }

    // 2. Parallel structural checks (for active campaigns), performance report, and recent changes
    const fetchBidModifiers = async () => {
      if (activeCampaignIds.length === 0) return null;
      const allPayload = buildBidModifierGetPayload({
        campaign_ids: activeCampaignIds,
        types: ["ALL"],
      });
      let res = await fetchDirectPaginated<Record<string, unknown>>({
        endpoint: "/json/v5/bidmodifiers",
        resultKey: "BidModifiers",
        params: allPayload.params,
        chunkField: "CampaignIds",
        account: parsed.account,
        client_login: parsed.client_login,
      });
      if (!res.ok && shouldFallbackToV5(res.status, res.error)) {
        warnings.push(
          "bidmodifiers.get rejected full 7-type request (likely UnifiedCampaign-only account); fell back to ЕПК-safe types.",
        );
        const epkPayload = buildBidModifierGetPayload({ campaign_ids: activeCampaignIds });
        res = await fetchDirectPaginated<Record<string, unknown>>({
          endpoint: "/json/v5/bidmodifiers",
          resultKey: "BidModifiers",
          params: epkPayload.params,
          chunkField: "CampaignIds",
          account: parsed.account,
          client_login: parsed.client_login,
        });
      }
      return res;
    };

    const fetchChanges = async () => {
      if (!parsed.include_changes) return null;
      const sinceTimestamp = new Date(now.getTime() - 7 * DAY_MS)
        .toISOString()
        .replace(/\.\d{3}Z$/, "Z");
      const params: Record<string, unknown> = {
        Timestamp: sinceTimestamp,
        FieldNames: ["CampaignIds", "AdGroupIds", "AdIds"],
      };
      if (parsed.campaign_ids && parsed.campaign_ids.length > 0) {
        params.CampaignIds = parsed.campaign_ids;
      }
      const res = await executeApiCall({
        apiName: "direct",
        endpoint: "/json/v5/changes",
        method: "POST",
        body: { method: "check", params },
        account: parsed.account,
        client_login: parsed.client_login,
      });
      return { sinceTimestamp, res };
    };

    const [adGroupsRes, adsRes, bidModsRes, reportRes, changesWrap] = await Promise.all([
      activeCampaignIds.length > 0
        ? fetchDirectPaginated<DirectAdGroupRecord>({
            endpoint: "/json/v5/adgroups",
            resultKey: "AdGroups",
            selectionCriteria: {
              CampaignIds: activeCampaignIds,
              ServingStatuses: ["RARELY_SERVED"],
            },
            params: {
              FieldNames: ["Id", "Name", "CampaignId", "Status", "ServingStatus"],
            },
            chunkField: "CampaignIds",
            account: parsed.account,
            client_login: parsed.client_login,
          })
        : Promise.resolve(null),
      activeCampaignIds.length > 0
        ? fetchDirectPaginated<DirectAdRecord>({
            endpoint: "/json/v5/ads",
            resultKey: "Ads",
            selectionCriteria: {
              CampaignIds: activeCampaignIds,
              Statuses: ["REJECTED", "MODERATION"],
            },
            params: {
              FieldNames: ["Id", "AdGroupId", "CampaignId", "Status", "State", "Type", "StatusClarification"],
            },
            chunkField: "CampaignIds",
            account: parsed.account,
            client_login: parsed.client_login,
          })
        : Promise.resolve(null),
      fetchBidModifiers(),
      runDirectReport({
        report_type: "CAMPAIGN_PERFORMANCE_REPORT",
        date_range_type: "CUSTOM_DATE",
        date_from: dateFrom,
        date_to: dateTo,
        field_names: [
          "Date",
          "CampaignId",
          "CampaignName",
          "Impressions",
          "Clicks",
          "Cost",
          "Conversions",
          "AvgImpressionPosition",
        ],
        ...(parsed.campaign_ids && parsed.campaign_ids.length > 0
          ? { campaign_ids: parsed.campaign_ids }
          : {}),
        ...(parsed.goals && parsed.goals.length > 0 ? { goals: parsed.goals } : {}),
        report_prefix: "health",
        account: parsed.account,
        client_login: parsed.client_login,
      }),
      fetchChanges(),
    ]);

    // 3. Process AdGroups (RARELY_SERVED)
    const rarelyServedGroups: Array<{
      id: number;
      name: string;
      campaign_id: number;
      campaign_name?: string;
      status?: string;
      serving_status: string;
    }> = [];
    let totalRarelyServedGroups = 0;

    if (adGroupsRes) {
      if (!adGroupsRes.ok) {
        warnings.push(`adgroups.get failed (status ${adGroupsRes.status}); rarely-served check incomplete.`);
      } else {
        warnings.push(...adGroupsRes.warnings);
        const rarely = adGroupsRes.items.filter((g) => g.ServingStatus === "RARELY_SERVED");
        totalRarelyServedGroups = rarely.length;
        for (const g of rarely.slice(0, MAX_RARELY_SERVED_ITEMS)) {
          rarelyServedGroups.push({
            id: g.Id,
            name: g.Name ?? `AdGroup ${g.Id}`,
            campaign_id: g.CampaignId,
            ...(campaignNames.get(g.CampaignId) ? { campaign_name: campaignNames.get(g.CampaignId) } : {}),
            ...(g.Status ? { status: g.Status } : {}),
            serving_status: "RARELY_SERVED",
          });
        }
      }
    }

    // 4. Process Ads (REJECTED / MODERATION), keeping Id as string
    const moderationItems: Array<{
      id: string;
      ad_group_id: number;
      campaign_id: number;
      campaign_name?: string;
      status: string;
      state?: string;
      type?: string;
      status_clarification?: string;
    }> = [];
    let rejectedAdsCount = 0;
    let moderationAdsCount = 0;

    if (adsRes) {
      if (!adsRes.ok) {
        warnings.push(`ads.get failed (status ${adsRes.status}); ad moderation check incomplete.`);
      } else {
        warnings.push(...adsRes.warnings);
        for (const ad of adsRes.items) {
          if (ad.Status !== "REJECTED" && ad.Status !== "MODERATION") continue;
          if (ad.Status === "REJECTED") rejectedAdsCount++;
          else moderationAdsCount++;

          if (moderationItems.length < MAX_MODERATION_ITEMS) {
            moderationItems.push({
              id: String(ad.Id),
              ad_group_id: ad.AdGroupId,
              campaign_id: ad.CampaignId,
              ...(campaignNames.get(ad.CampaignId) ? { campaign_name: campaignNames.get(ad.CampaignId) } : {}),
              status: ad.Status,
              ...(ad.State ? { state: ad.State } : {}),
              ...(ad.Type ? { type: ad.Type } : {}),
              ...(ad.StatusClarification ? { status_clarification: ad.StatusClarification } : {}),
            });
          }
        }
      }
    }

    // 5. Process Bid Modifiers (< 100)
    let allNegativeModifiers: NegativeBidModifierEntry[] = [];
    if (bidModsRes) {
      if (!bidModsRes.ok) {
        warnings.push(`bidmodifiers.get failed (status ${bidModsRes.status}); negative bid modifiers check skipped.`);
      } else {
        warnings.push(...bidModsRes.warnings);
        allNegativeModifiers = extractNegativeBidModifiers(bidModsRes.items, campaignNames);
      }
    }

    // 6. Process Performance Report (graceful degradation on pending/failure)
    const pendingReports: PendingReportEntry[] = [];
    let performanceSummary: AggregatedMetrics | null = null;
    let dailyTrend: AggregatedReportRow[] = [];
    let topCampaigns: AggregatedReportRow[] = [];
    const campaignPerfMap = new Map<string, AggregatedReportRow>();
    let recentDailySpendMap = new Map<string, number>();

    if (reportRes.ok) {
      const byDate = aggregateReportRows(reportRes.rows, {
        group_by: ["Date"],
        goals: parsed.goals,
        sort_by: "date",
        sort_dir: "asc",
        top_n: 0,
      });
      performanceSummary = byDate.summary;
      dailyTrend = byDate.rows;

      const byCampaign = aggregateReportRows(reportRes.rows, {
        group_by: ["CampaignId", "CampaignName"],
        goals: parsed.goals,
        sort_by: "cost",
        sort_dir: "desc",
        top_n: 0,
      });
      for (const row of byCampaign.rows) {
        campaignPerfMap.set(String(row.CampaignId), row);
      }
      topCampaigns = byCampaign.rows.slice(0, MAX_TOP_CAMPAIGNS);
      recentDailySpendMap = buildRecentDailySpendByCampaign(reportRes.rows, todayMoscow);
    } else if (reportRes.pending) {
      pendingReports.push({
        report_name: reportRes.report_name,
        retry_after_ms: reportRes.retry_after_ms,
      });
      warnings.push(
        `Performance report '${reportRes.report_name}' is still pending; retry after ${reportRes.retry_after_ms}ms.`,
      );
    } else {
      warnings.push(
        `Performance report failed (status ${reportRes.status}${reportRes.error_code ? `, error_code ${reportRes.error_code}` : ""}); returning structural health only.`,
      );
    }

    // 7. Tight-budget detection & structured alerts
    const alerts: HealthAlert[] = [];
    const tightBudgets: TightBudgetEntry[] = [];

    for (const camp of campaigns) {
      const id = Number(camp.Id);
      const name = camp.Name ?? `Campaign ${id}`;

      if (camp.StatusPayment && camp.StatusPayment !== "ALLOWED") {
        alerts.push({
          severity: "high",
          code: "PAYMENT_OR_STATUS_ISSUE",
          campaign_id: id,
          campaign_name: name,
          message: `Campaign payment status is ${camp.StatusPayment}${camp.StatusClarification ? `: ${camp.StatusClarification}` : ""}.`,
          details: { status_payment: camp.StatusPayment, state: camp.State, status: camp.Status },
        });
      } else if (camp.Status === "REJECTED") {
        alerts.push({
          severity: "high",
          code: "PAYMENT_OR_STATUS_ISSUE",
          campaign_id: id,
          campaign_name: name,
          message: `Campaign status is REJECTED${camp.StatusClarification ? `: ${camp.StatusClarification}` : ""}.`,
          details: { status: camp.Status, state: camp.State },
        });
      } else if (camp.State === "SUSPENDED") {
        alerts.push({
          severity: "medium",
          code: "PAYMENT_OR_STATUS_ISSUE",
          campaign_id: id,
          campaign_name: name,
          message: `Campaign is SUSPENDED${camp.StatusClarification ? `: ${camp.StatusClarification}` : ""}.`,
          details: { state: camp.State, status: camp.Status },
        });
      }

      if (camp.State !== "ON") continue;

      const budgetInfo = extractEffectiveDailyBudget(camp);
      if (!budgetInfo) continue;

      const perf = campaignPerfMap.get(String(id));
      const avgCpc = perf?.avg_cpc ?? 0;
      const recentDailySpend = recentDailySpendMap.get(String(id)) ?? 0;
      const minRecommended = avgCpc > 0 ? roundTo(parsed.tight_budget_cpc_multiplier * avgCpc, 2) : null;
      const utilizationPct =
        budgetInfo.dailyBudget > 0 && recentDailySpend > 0
          ? roundTo((recentDailySpend / budgetInfo.dailyBudget) * 100, 1)
          : null;

      const reasons: Array<"budget_below_cpc_multiplier" | "near_daily_cap"> = [];
      if (minRecommended !== null && budgetInfo.dailyBudget < minRecommended) {
        reasons.push("budget_below_cpc_multiplier");
      }
      if (recentDailySpend > 0 && recentDailySpend >= 0.85 * budgetInfo.dailyBudget) {
        reasons.push("near_daily_cap");
      }

      if (reasons.length > 0) {
        const entry: TightBudgetEntry = {
          campaign_id: id,
          campaign_name: name,
          effective_daily_budget: budgetInfo.dailyBudget,
          budget_source: budgetInfo.source,
          avg_cpc: roundTo(avgCpc, 2),
          recommended_min_daily_budget: minRecommended,
          recent_daily_spend: recentDailySpend,
          utilization_pct: utilizationPct,
          reasons,
        };
        tightBudgets.push(entry);

        const severity: HealthAlertSeverity = reasons.includes("budget_below_cpc_multiplier")
          ? "high"
          : "medium";
        alerts.push({
          severity,
          code: "TIGHT_BUDGET",
          campaign_id: id,
          campaign_name: name,
          message: reasons.includes("budget_below_cpc_multiplier")
            ? `Effective daily budget (${budgetInfo.dailyBudget}) is below ${parsed.tight_budget_cpc_multiplier}x AvgCpc (${minRecommended}).`
            : `Recent daily spend (${recentDailySpend}) is at ${utilizationPct}% of daily cap (${budgetInfo.dailyBudget}).`,
          details: { ...entry },
        });
      }
    }

    if (rejectedAdsCount > 0) {
      alerts.push({
        severity: "high",
        code: "REJECTED_ADS",
        message: `${rejectedAdsCount} rejected ad(s) found across active campaigns.`,
        details: { rejected_count: rejectedAdsCount, moderation_count: moderationAdsCount },
      });
    } else if (moderationAdsCount > 0) {
      alerts.push({
        severity: "info",
        code: "REJECTED_ADS",
        message: `${moderationAdsCount} ad(s) currently in MODERATION across active campaigns.`,
        details: { rejected_count: 0, moderation_count: moderationAdsCount },
      });
    }

    if (totalRarelyServedGroups > 0) {
      alerts.push({
        severity: "medium",
        code: "RARELY_SERVED_GROUPS",
        message: `${totalRarelyServedGroups} ad group(s) have ServingStatus=RARELY_SERVED.`,
        details: { count: totalRarelyServedGroups },
      });
    }

    if (allNegativeModifiers.length > 0) {
      const hasHardDisable = allNegativeModifiers.some((m) => m.bid_modifier === 0);
      alerts.push({
        severity: hasHardDisable ? "medium" : "info",
        code: "NEGATIVE_BID_MODIFIERS",
        message: `${allNegativeModifiers.length} negative bid modifier(s) (< 100%) active on inspected campaigns.`,
        details: { count: allNegativeModifiers.length, hard_disable_count: allNegativeModifiers.filter((m) => m.bid_modifier === 0).length },
      });
    }

    const spendDropAlert = detectSpendDrop(dailyTrend, todayMoscow);
    if (spendDropAlert) {
      alerts.push(spendDropAlert);
    }

    // 8. Process Recent Changes
    let recentChanges: Record<string, unknown> | null = null;
    if (changesWrap) {
      if (!changesWrap.res.ok) {
        warnings.push(`changes.check failed (status ${changesWrap.res.status}); recent changes unavailable.`);
      } else {
        const resultObj =
          isPlainObject(changesWrap.res.data) && isPlainObject(changesWrap.res.data.result)
            ? changesWrap.res.data.result
            : undefined;
        const modified = resultObj && isPlainObject(resultObj.Modified) ? resultObj.Modified : {};
        const modCampIds = Array.isArray(modified.CampaignIds) ? modified.CampaignIds : [];
        const modGroupIds = Array.isArray(modified.AdGroupIds) ? modified.AdGroupIds : [];
        const modAdIds = Array.isArray(modified.AdIds) ? modified.AdIds.map((id) => String(id)) : [];
        recentChanges = {
          since_timestamp: changesWrap.sinceTimestamp,
          timestamp: typeof resultObj?.Timestamp === "string" ? resultObj.Timestamp : null,
          modified_campaign_ids: modCampIds,
          modified_ad_group_ids: modGroupIds,
          modified_ad_ids: modAdIds,
          counts: {
            campaigns: modCampIds.length,
            ad_groups: modGroupIds.length,
            ads: modAdIds.length,
          },
        };
      }
    }

    const payload = {
      ok: true,
      period: {
        days: parsed.days,
        date_from: dateFrom,
        date_to: dateTo,
        timezone: "Europe/Moscow",
      },
      currency,
      summary: {
        campaigns_total: campaigns.length,
        campaigns_by_state: campaignsByState,
        active_campaigns_inspected: activeCampaignIds.length,
        alerts_count: alerts.length,
        tight_budgets_count: tightBudgets.length,
        rejected_ads_count: rejectedAdsCount,
        moderation_ads_count: moderationAdsCount,
        rarely_served_groups_count: totalRarelyServedGroups,
        negative_modifiers_count: allNegativeModifiers.length,
        performance: performanceSummary,
      },
      alerts,
      tight_budgets: tightBudgets,
      moderation_issues: {
        rejected_count: rejectedAdsCount,
        moderation_count: moderationAdsCount,
        items: moderationItems,
        truncated: rejectedAdsCount + moderationAdsCount > moderationItems.length,
      },
      rarely_served_groups: rarelyServedGroups,
      negative_modifiers: allNegativeModifiers.slice(0, MAX_NEGATIVE_MODIFIER_ITEMS),
      daily_trend: dailyTrend,
      top_campaigns: topCampaigns,
      recent_changes: recentChanges,
      pending_reports: pendingReports,
      warnings,
    };

    logger.info("Direct account health check completed", {
      campaigns_total: campaigns.length,
      active_campaigns: activeCampaignIds.length,
      alerts_count: alerts.length,
      tight_budgets_count: tightBudgets.length,
      rejected_ads: rejectedAdsCount,
      rarely_served_groups: totalRarelyServedGroups,
      negative_modifiers: allNegativeModifiers.length,
      pending_reports: pendingReports.length,
    });

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  } catch (e) {
    logger.error("Direct account health check threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
