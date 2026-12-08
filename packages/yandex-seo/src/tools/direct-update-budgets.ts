import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { executeApiCall } from "../lib/api-gateway.js";
import { requireConfirmGate, ConfirmGateError } from "../lib/api/confirm-gate.js";
import {
  DIRECT_MAX_CAMPAIGN_IDS,
  chunkArray,
  createStderrLogger,
  currencyToMicros,
  fetchAccountCurrencyAndMinimums,
  fetchDirectPaginated,
  microsToCurrency,
  type AccountCurrencyMinimums,
} from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-update-budgets");

type DirectEndpoint = "/json/v501/campaigns" | "/json/v5/campaigns";
type BudgetKind = "weekly" | "daily";
type BudgetMode = "STANDARD" | "DISTRIBUTED";

const NON_BUDGET_SIDE_TYPES = new Set(["SERVING_OFF", "NETWORK_DEFAULT", "MAXIMUM_COVERAGE"]);

const STRATEGY_SETTINGS_KEY: Record<string, string> = {
  HIGHEST_POSITION: "HighestPosition",
  MANUAL_CPM: "ManualCpm",
  WB_MAXIMUM_CLICKS: "WbMaximumClicks",
  WB_MAXIMUM_CONVERSION_RATE: "WbMaximumConversionRate",
  AVERAGE_CPC: "AverageCpc",
  AVERAGE_CPA: "AverageCpa",
  AVERAGE_CRR: "AverageCrr",
  AVERAGE_ROI: "AverageRoi",
  MAX_PROFIT: "MaxProfit",
  AVERAGE_CPA_MULTIPLE_GOALS: "AverageCpaMultipleGoals",
  PAY_FOR_CONVERSION: "PayForConversion",
  PAY_FOR_CONVERSION_CRR: "PayForConversionCrr",
  PAY_FOR_CONVERSION_MAX_PROFIT: "PayForConversionMaxProfit",
  PAY_FOR_CONVERSION_MULTIPLE_GOALS: "PayForConversionMultipleGoals",
  WEEKLY_CLICK_PACKAGE: "WeeklyClickPackage",
  AVERAGE_CPM: "AverageCpm",
  CPV_DECREASE_PRICE: "CpvDecreasePrice",
};

const UpdateItemSchema = z
  .object({
    campaign_id: z.number().int().positive().describe("Campaign ID to update"),
    weekly_budget_micros: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("New weekly budget (WeeklySpendLimit) in ACCOUNT-currency micros (amount × 1_000_000)"),
    daily_budget_micros: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "New daily budget (DailyBudget.Amount) in ACCOUNT-currency micros (deprecated by Direct 10179; prefer weekly_budget*)",
      ),
    weekly_budget: z
      .number()
      .positive()
      .optional()
      .describe("New weekly budget in account currency units (converted to micros via currencyToMicros)"),
    daily_budget: z
      .number()
      .positive()
      .optional()
      .describe("New daily budget in account currency units (converted to micros; deprecated by Direct 10179)"),
    budget_mode: z
      .enum(["STANDARD", "DISTRIBUTED"])
      .optional()
      .describe("DailyBudget.Mode when updating daily budget (default STANDARD)"),
  })
  .superRefine((item, ctx) => {
    const hasWeekly = item.weekly_budget_micros !== undefined || item.weekly_budget !== undefined;
    const hasDaily = item.daily_budget_micros !== undefined || item.daily_budget !== undefined;
    if (!hasWeekly && !hasDaily) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Campaign ${item.campaign_id}: specify one of weekly_budget_micros, weekly_budget, daily_budget_micros, or daily_budget.`,
      });
    }
    if (hasWeekly && hasDaily) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Campaign ${item.campaign_id}: cannot specify both weekly and daily budget on the same item.`,
      });
    }
    if (item.weekly_budget_micros !== undefined && item.weekly_budget !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Campaign ${item.campaign_id}: cannot specify both weekly_budget_micros and weekly_budget.`,
      });
    }
    if (item.daily_budget_micros !== undefined && item.daily_budget !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Campaign ${item.campaign_id}: cannot specify both daily_budget_micros and daily_budget.`,
      });
    }
  });

const InputSchema = z
  .object({
    campaign_ids: z
      .array(z.number().int().positive())
      .min(1)
      .optional()
      .describe("Campaign IDs to update with a shared budget (legacy/bulk uniform shape)"),
    daily_budget_micros: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Shared daily budget in ACCOUNT-currency micros (amount × 1_000_000). Deprecated by Direct 10179."),
    weekly_budget_micros: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Shared weekly budget (WeeklySpendLimit) in ACCOUNT-currency micros for campaign_ids."),
    updates: z
      .array(UpdateItemSchema)
      .min(1)
      .optional()
      .describe("Per-campaign batch budget updates (supports distinct weekly/daily budgets and currency units)"),
    dry_run: z
      .boolean()
      .optional()
      .describe("When true, preview before -> after changes and expected_ack without mutating Direct"),
    confirm: z
      .boolean()
      .default(false)
      .describe("Must be true to execute live budget updates (false/omitted previews in batch/weekly mode)"),
    acknowledge_live: z
      .string()
      .optional()
      .describe("Exact ack string: I-UNDERSTAND-BUDGET-LIVE:<account>:<sorted_ids_csv>:<budget_or_total_micros>"),
    account: z
      .string()
      .min(1)
      .optional()
      .describe("Account label from list_accounts (optional if a default account is configured)"),
    client_login: z
      .string()
      .min(1)
      .optional()
      .describe("Agency client login (Client-Login header) for sub-client cabinets"),
  })
  .superRefine((data, ctx) => {
    const hasUpdates = data.updates !== undefined;
    const hasCampaignIds = data.campaign_ids !== undefined;
    const hasLegacyAmount = data.daily_budget_micros !== undefined || data.weekly_budget_micros !== undefined;

    if (hasUpdates && (hasCampaignIds || hasLegacyAmount)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either 'updates' OR 'campaign_ids' with a budget amount, not both.",
      });
      return;
    }

    if (!hasUpdates) {
      if (!hasCampaignIds) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Provide either 'updates' or 'campaign_ids' with 'daily_budget_micros' / 'weekly_budget_micros'.",
        });
        return;
      }
      if (data.daily_budget_micros === undefined && data.weekly_budget_micros === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Provide 'daily_budget_micros' or 'weekly_budget_micros' alongside 'campaign_ids'.",
        });
      }
      if (data.daily_budget_micros !== undefined && data.weekly_budget_micros !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Cannot specify both 'daily_budget_micros' and 'weekly_budget_micros'.",
        });
      }
    } else {
      const seen = new Set<number>();
      for (const item of data.updates!) {
        if (seen.has(item.campaign_id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate campaign_id ${item.campaign_id} in 'updates'.`,
          });
          break;
        }
        seen.add(item.campaign_id);
      }
    }
  });

type UpdateBudgetsInput = z.input<typeof InputSchema>;
type ParsedUpdateBudgetsInput = z.infer<typeof InputSchema>;

interface NormalizedUpdate {
  campaign_id: number;
  kind: BudgetKind;
  micros: number;
  budget_mode: BudgetMode;
}

interface DirectApiNotice {
  Code?: number;
  Message?: string;
  Details?: string;
  [key: string]: unknown;
}

interface DirectCampaignRecord {
  Id?: number;
  Name?: string;
  Type?: string;
  DailyBudget?: { Amount?: number | string; Mode?: string };
  UnifiedCampaign?: { BiddingStrategy?: Record<string, unknown> };
  TextCampaign?: { BiddingStrategy?: Record<string, unknown> };
  [key: string]: unknown;
}

interface PreparedCampaignUpdate {
  campaign_id: number;
  campaign_name?: string;
  campaign_type?: string;
  endpoint: DirectEndpoint;
  kind: BudgetKind;
  micros: number;
  budget_mode: BudgetMode;
  strategy_type?: string;
  before_daily_micros: number | null;
  before_weekly_micros: number | null;
  payload?: Record<string, unknown>;
  error?: string;
}

interface CurrencyFloorViolation {
  campaign_id: number;
  budget_type: BudgetKind;
  requested_micros: number;
  requested_amount: number;
  minimum_micros: number;
  minimum_amount: number;
  currency: string | null;
}

interface CampaignExecutionResult {
  campaign_id: number;
  endpoint?: DirectEndpoint;
  budget_type?: BudgetKind;
  ok: boolean;
  data?: unknown;
  errors?: DirectApiNotice[];
  warnings?: DirectApiNotice[];
  error?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseMicrosValue(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw.trim()))) {
    return Number(raw.trim());
  }
  return null;
}

function snakeToPascal(name: string): string {
  return name
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Recursively strips `null` and `undefined` values from a strategy object
 * while preserving `PlacementTypes` (unlike `cleanStrategyObject`).
 */
function cleanPreservingPlacements(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (isPlainObject(value)) {
      const sub = cleanPreservingPlacements(value);
      if (Object.keys(sub).length > 0) {
        result[key] = sub;
      }
    } else {
      result[key] = value;
    }
  }
  return result;
}

function normalizeUpdates(parsed: ParsedUpdateBudgetsInput): NormalizedUpdate[] {
  if (parsed.updates) {
    return parsed.updates.map((item) => {
      if (item.weekly_budget_micros !== undefined) {
        return {
          campaign_id: item.campaign_id,
          kind: "weekly",
          micros: item.weekly_budget_micros,
          budget_mode: item.budget_mode ?? "STANDARD",
        };
      }
      if (item.weekly_budget !== undefined) {
        const micros = currencyToMicros(item.weekly_budget);
        if (micros <= 0) {
          throw new Error(`Campaign ${item.campaign_id}: weekly_budget converts to 0 micros; pass a larger amount.`);
        }
        return {
          campaign_id: item.campaign_id,
          kind: "weekly",
          micros,
          budget_mode: item.budget_mode ?? "STANDARD",
        };
      }
      if (item.daily_budget_micros !== undefined) {
        return {
          campaign_id: item.campaign_id,
          kind: "daily",
          micros: item.daily_budget_micros,
          budget_mode: item.budget_mode ?? "STANDARD",
        };
      }
      const micros = currencyToMicros(item.daily_budget!);
      if (micros <= 0) {
        throw new Error(`Campaign ${item.campaign_id}: daily_budget converts to 0 micros; pass a larger amount.`);
      }
      return {
        campaign_id: item.campaign_id,
        kind: "daily",
        micros,
        budget_mode: item.budget_mode ?? "STANDARD",
      };
    });
  }

  const kind: BudgetKind = parsed.weekly_budget_micros !== undefined ? "weekly" : "daily";
  const micros = parsed.weekly_budget_micros ?? parsed.daily_budget_micros!;
  return parsed.campaign_ids!.map((campaignId) => ({
    campaign_id: campaignId,
    kind,
    micros,
    budget_mode: "STANDARD",
  }));
}

function resolveCampaignContainer(
  campaign: DirectCampaignRecord,
): { campaignType: string; containerKey: "UnifiedCampaign" | "TextCampaign"; endpoint: DirectEndpoint } | null {
  const rawType = typeof campaign.Type === "string" ? campaign.Type.trim().toUpperCase() : undefined;
  if (rawType === "UNIFIED_CAMPAIGN" || (!rawType && isPlainObject(campaign.UnifiedCampaign))) {
    return {
      campaignType: rawType ?? "UNIFIED_CAMPAIGN",
      containerKey: "UnifiedCampaign",
      endpoint: "/json/v501/campaigns",
    };
  }
  if (rawType === "TEXT_CAMPAIGN" || (!rawType && isPlainObject(campaign.TextCampaign))) {
    return {
      campaignType: rawType ?? "TEXT_CAMPAIGN",
      containerKey: "TextCampaign",
      endpoint: "/json/v5/campaigns",
    };
  }
  if (isPlainObject(campaign.UnifiedCampaign)) {
    return {
      campaignType: rawType ?? "UNIFIED_CAMPAIGN",
      containerKey: "UnifiedCampaign",
      endpoint: "/json/v501/campaigns",
    };
  }
  if (isPlainObject(campaign.TextCampaign)) {
    return {
      campaignType: rawType ?? "TEXT_CAMPAIGN",
      containerKey: "TextCampaign",
      endpoint: "/json/v5/campaigns",
    };
  }
  return null;
}

function readSideWeeklyLimit(side: Record<string, unknown> | undefined): {
  strategyType?: string;
  weeklyMicros: number | null;
} {
  if (!side) return { weeklyMicros: null };
  const strategyType = typeof side.BiddingStrategyType === "string" ? side.BiddingStrategyType : undefined;
  if (!strategyType || NON_BUDGET_SIDE_TYPES.has(strategyType)) {
    return { strategyType, weeklyMicros: null };
  }
  const settingsKey = STRATEGY_SETTINGS_KEY[strategyType] ?? snakeToPascal(strategyType);
  const settings = isPlainObject(side[settingsKey]) ? side[settingsKey] : undefined;
  return {
    strategyType,
    weeklyMicros: settings ? parseMicrosValue(settings.WeeklySpendLimit) : null,
  };
}

function inspectCampaignCurrentBudget(campaign: DirectCampaignRecord | undefined): {
  campaignName?: string;
  campaignType?: string;
  strategyType?: string;
  beforeDailyMicros: number | null;
  beforeWeeklyMicros: number | null;
} {
  if (!campaign) {
    return { beforeDailyMicros: null, beforeWeeklyMicros: null };
  }
  const beforeDailyMicros = isPlainObject(campaign.DailyBudget)
    ? parseMicrosValue(campaign.DailyBudget.Amount)
    : null;
  const resolved = resolveCampaignContainer(campaign);
  const container = resolved && isPlainObject(campaign[resolved.containerKey])
    ? (campaign[resolved.containerKey] as Record<string, unknown>)
    : undefined;
  const strategy = container && isPlainObject(container.BiddingStrategy)
    ? (container.BiddingStrategy as Record<string, unknown>)
    : undefined;
  const searchInfo = readSideWeeklyLimit(strategy && isPlainObject(strategy.Search) ? strategy.Search : undefined);
  const networkInfo = readSideWeeklyLimit(strategy && isPlainObject(strategy.Network) ? strategy.Network : undefined);

  const activeStrategyType =
    searchInfo.strategyType && !NON_BUDGET_SIDE_TYPES.has(searchInfo.strategyType)
      ? searchInfo.strategyType
      : networkInfo.strategyType && !NON_BUDGET_SIDE_TYPES.has(networkInfo.strategyType)
        ? networkInfo.strategyType
        : searchInfo.strategyType ?? networkInfo.strategyType;

  return {
    campaignName: typeof campaign.Name === "string" ? campaign.Name : undefined,
    campaignType: resolved?.campaignType ?? (typeof campaign.Type === "string" ? campaign.Type : undefined),
    strategyType: activeStrategyType,
    beforeDailyMicros,
    beforeWeeklyMicros: searchInfo.weeklyMicros ?? networkInfo.weeklyMicros,
  };
}

function applyWeeklySpendLimitToSide(
  side: Record<string, unknown>,
  newMicros: number,
): { updated: Record<string, unknown>; strategyType: string; applied: boolean } {
  const cleanedSide = cleanPreservingPlacements(side);
  const strategyType = typeof cleanedSide.BiddingStrategyType === "string" ? cleanedSide.BiddingStrategyType : "";

  if (!strategyType || NON_BUDGET_SIDE_TYPES.has(strategyType)) {
    return { updated: cleanedSide, strategyType, applied: false };
  }

  const settingsKey = STRATEGY_SETTINGS_KEY[strategyType] ?? snakeToPascal(strategyType);
  const existingSettings = isPlainObject(cleanedSide[settingsKey])
    ? { ...(cleanedSide[settingsKey] as Record<string, unknown>) }
    : {};

  return {
    updated: {
      ...cleanedSide,
      [settingsKey]: {
        ...existingSettings,
        WeeklySpendLimit: newMicros,
      },
    },
    strategyType,
    applied: true,
  };
}

function prepareCampaignUpdate(
  update: NormalizedUpdate,
  campaign: DirectCampaignRecord | undefined,
): PreparedCampaignUpdate {
  const current = inspectCampaignCurrentBudget(campaign);

  if (update.kind === "daily") {
    const endpoint: DirectEndpoint =
      current.campaignType === "TEXT_CAMPAIGN" ? "/json/v5/campaigns" : "/json/v501/campaigns";
    return {
      campaign_id: update.campaign_id,
      campaign_name: current.campaignName,
      campaign_type: current.campaignType,
      endpoint,
      kind: "daily",
      micros: update.micros,
      budget_mode: update.budget_mode,
      strategy_type: current.strategyType,
      before_daily_micros: current.beforeDailyMicros,
      before_weekly_micros: current.beforeWeeklyMicros,
      payload: {
        Id: update.campaign_id,
        DailyBudget: { Amount: update.micros, Mode: update.budget_mode },
      },
    };
  }

  if (!campaign) {
    return {
      campaign_id: update.campaign_id,
      endpoint: "/json/v501/campaigns",
      kind: "weekly",
      micros: update.micros,
      budget_mode: update.budget_mode,
      before_daily_micros: null,
      before_weekly_micros: null,
      error: `Campaign ${update.campaign_id} was not returned by Campaigns.get.`,
    };
  }

  const resolved = resolveCampaignContainer(campaign);
  if (!resolved) {
    return {
      campaign_id: update.campaign_id,
      campaign_name: current.campaignName,
      campaign_type: current.campaignType,
      endpoint: "/json/v501/campaigns",
      kind: "weekly",
      micros: update.micros,
      budget_mode: update.budget_mode,
      strategy_type: current.strategyType,
      before_daily_micros: current.beforeDailyMicros,
      before_weekly_micros: current.beforeWeeklyMicros,
      error: `Campaign ${update.campaign_id} has unsupported or unknown Type '${current.campaignType ?? "unknown"}' for WeeklySpendLimit updates.`,
    };
  }

  const container = campaign[resolved.containerKey];
  const biddingStrategy = isPlainObject(container) && isPlainObject(container.BiddingStrategy)
    ? (container.BiddingStrategy as Record<string, unknown>)
    : undefined;

  if (!biddingStrategy) {
    return {
      campaign_id: update.campaign_id,
      campaign_name: current.campaignName,
      campaign_type: resolved.campaignType,
      endpoint: resolved.endpoint,
      kind: "weekly",
      micros: update.micros,
      budget_mode: update.budget_mode,
      strategy_type: current.strategyType,
      before_daily_micros: current.beforeDailyMicros,
      before_weekly_micros: current.beforeWeeklyMicros,
      error: `Campaign ${update.campaign_id} is missing ${resolved.containerKey}.BiddingStrategy.`,
    };
  }

  const searchRes = isPlainObject(biddingStrategy.Search)
    ? applyWeeklySpendLimitToSide(biddingStrategy.Search, update.micros)
    : undefined;
  const networkRes = isPlainObject(biddingStrategy.Network)
    ? applyWeeklySpendLimitToSide(biddingStrategy.Network, update.micros)
    : undefined;

  if (!searchRes?.applied && !networkRes?.applied) {
    return {
      campaign_id: update.campaign_id,
      campaign_name: current.campaignName,
      campaign_type: resolved.campaignType,
      endpoint: resolved.endpoint,
      kind: "weekly",
      micros: update.micros,
      budget_mode: update.budget_mode,
      strategy_type: current.strategyType,
      before_daily_micros: current.beforeDailyMicros,
      before_weekly_micros: current.beforeWeeklyMicros,
      error: `Campaign ${update.campaign_id} has no active strategy side accepting WeeklySpendLimit (Search=${searchRes?.strategyType ?? "none"}, Network=${networkRes?.strategyType ?? "none"}).`,
    };
  }

  const nextBiddingStrategy: Record<string, unknown> = {
    ...(searchRes ? { Search: searchRes.updated } : {}),
    ...(networkRes ? { Network: networkRes.updated } : {}),
  };

  logger.debug("Preserved bidding strategy for WeeklySpendLimit", {
    campaign_id: update.campaign_id,
    campaign_type: resolved.campaignType,
    endpoint: resolved.endpoint,
    search_strategy: searchRes?.strategyType,
    network_strategy: networkRes?.strategyType,
  });

  return {
    campaign_id: update.campaign_id,
    campaign_name: current.campaignName,
    campaign_type: resolved.campaignType,
    endpoint: resolved.endpoint,
    kind: "weekly",
    micros: update.micros,
    budget_mode: update.budget_mode,
    strategy_type: current.strategyType,
    before_daily_micros: current.beforeDailyMicros,
    before_weekly_micros: current.beforeWeeklyMicros,
    payload: {
      Id: update.campaign_id,
      [resolved.containerKey]: {
        BiddingStrategy: nextBiddingStrategy,
      },
    },
  };
}

async function safeFetchCurrencyMinimums(opts: {
  account?: string;
  client_login?: string;
}): Promise<AccountCurrencyMinimums> {
  try {
    return await fetchAccountCurrencyAndMinimums(opts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      currency: null,
      login: opts.client_login ?? null,
      minimums: {
        dailyBudget: null,
        weeklySpendLimit: null,
        bid: null,
        maximumBid: null,
        averageCpc: null,
      },
      warnings: [`Currency minimums unavailable (${message}); skipped floor validation.`],
    };
  }
}

function validateCurrencyFloors(
  updates: NormalizedUpdate[],
  currencyInfo: AccountCurrencyMinimums,
): CurrencyFloorViolation[] {
  const violations: CurrencyFloorViolation[] = [];
  const minWeekly = currencyInfo.minimums.weeklySpendLimit;
  const minDaily = currencyInfo.minimums.dailyBudget;

  logger.debug("Currency floor check", {
    currency: currencyInfo.currency,
    min_weekly_micros: minWeekly?.micros ?? null,
    min_daily_micros: minDaily?.micros ?? null,
  });

  for (const update of updates) {
    if (update.kind === "weekly" && minWeekly && update.micros < minWeekly.micros) {
      violations.push({
        campaign_id: update.campaign_id,
        budget_type: "weekly",
        requested_micros: update.micros,
        requested_amount: microsToCurrency(update.micros),
        minimum_micros: minWeekly.micros,
        minimum_amount: minWeekly.amount,
        currency: currencyInfo.currency,
      });
    }
    if (update.kind === "daily" && minDaily && update.micros < minDaily.micros) {
      violations.push({
        campaign_id: update.campaign_id,
        budget_type: "daily",
        requested_micros: update.micros,
        requested_amount: microsToCurrency(update.micros),
        minimum_micros: minDaily.micros,
        minimum_amount: minDaily.amount,
        currency: currencyInfo.currency,
      });
    }
  }

  return violations;
}

function formatNotice(campaignId: number, label: string, notice: DirectApiNotice): string {
  const code = notice.Code !== undefined ? ` ${notice.Code}` : "";
  const msg = typeof notice.Message === "string" ? notice.Message : JSON.stringify(notice);
  const details = typeof notice.Details === "string" && notice.Details ? ` (${notice.Details})` : "";
  return `[campaign ${campaignId}] Direct ${label}${code}: ${msg}${details}`;
}

function buildDryRunPreview(
  prepared: PreparedCampaignUpdate[],
  currency: string | null,
) {
  return prepared.map((item) => ({
    campaign_id: item.campaign_id,
    ...(item.campaign_name ? { campaign_name: item.campaign_name } : {}),
    ...(item.campaign_type ? { campaign_type: item.campaign_type } : {}),
    endpoint: item.endpoint,
    budget_type: item.kind,
    ...(item.kind === "daily" ? { budget_mode: item.budget_mode } : {}),
    ...(item.strategy_type ? { strategy_type: item.strategy_type } : {}),
    before: {
      daily_budget_micros: item.before_daily_micros,
      weekly_spend_limit_micros: item.before_weekly_micros,
    },
    after:
      item.kind === "weekly"
        ? { weekly_spend_limit_micros: item.micros }
        : { daily_budget_micros: item.micros },
    before_amount:
      item.kind === "weekly"
        ? item.before_weekly_micros !== null
          ? microsToCurrency(item.before_weekly_micros)
          : null
        : item.before_daily_micros !== null
          ? microsToCurrency(item.before_daily_micros)
          : null,
    after_amount: microsToCurrency(item.micros),
    currency,
    status: item.error ? ("error" as const) : ("ready" as const),
    ...(item.error ? { error: item.error } : {}),
  }));
}

async function executeEndpointBatches(
  endpoint: DirectEndpoint,
  items: PreparedCampaignUpdate[],
  opts: { account?: string; client_login?: string },
  warningsOut: string[],
): Promise<Map<number, CampaignExecutionResult>> {
  const resultMap = new Map<number, CampaignExecutionResult>();

  for (const chunk of chunkArray(items, DIRECT_MAX_CAMPAIGN_IDS)) {
    const res = await executeApiCall({
      apiName: "direct",
      endpoint,
      method: "POST",
      body: {
        method: "update",
        params: {
          Campaigns: chunk.map((c) => c.payload!),
        },
      },
      account: opts.account,
      client_login: opts.client_login,
    });

    if (!res.ok) {
      logger.error("Direct Campaigns.update failed", { endpoint, status: res.status, error: res.body });
      for (const item of chunk) {
        resultMap.set(item.campaign_id, {
          campaign_id: item.campaign_id,
          endpoint,
          budget_type: item.kind,
          ok: false,
          error: res.body,
        });
      }
      continue;
    }

    const topLevelError = isPlainObject(res.data) ? res.data.error : undefined;
    if (topLevelError != null) {
      logger.error("Direct Campaigns.update returned HTTP 200 error payload", { endpoint, error: topLevelError });
      for (const item of chunk) {
        resultMap.set(item.campaign_id, {
          campaign_id: item.campaign_id,
          endpoint,
          budget_type: item.kind,
          ok: false,
          error: topLevelError,
        });
      }
      continue;
    }

    const resultObj = isPlainObject(res.data) && isPlainObject(res.data.result) ? res.data.result : undefined;
    const rawUpdateResults = resultObj?.UpdateResults;

    if (!Array.isArray(rawUpdateResults)) {
      for (const item of chunk) {
        resultMap.set(item.campaign_id, {
          campaign_id: item.campaign_id,
          endpoint,
          budget_type: item.kind,
          ok: true,
          data: res.data,
        });
      }
      continue;
    }

    const updateResults = rawUpdateResults as Array<Record<string, unknown>>;
    for (let idx = 0; idx < chunk.length; idx++) {
      const item = chunk[idx];
      const matched =
        updateResults.find((entry) => entry?.Id === item.campaign_id) ??
        (updateResults.length === chunk.length ? updateResults[idx] : undefined);

      if (!matched) {
        resultMap.set(item.campaign_id, {
          campaign_id: item.campaign_id,
          endpoint,
          budget_type: item.kind,
          ok: false,
          error: `Missing UpdateResults entry for campaign ${item.campaign_id}.`,
        });
        continue;
      }

      const itemErrors = Array.isArray(matched.Errors) ? (matched.Errors as DirectApiNotice[]) : [];
      const itemWarnings = Array.isArray(matched.Warnings) ? (matched.Warnings as DirectApiNotice[]) : [];

      if (itemWarnings.length > 0) {
        logger.warn("Direct Campaigns.update returned warnings", {
          campaign_id: item.campaign_id,
          warnings: itemWarnings,
        });
        for (const w of itemWarnings) {
          warningsOut.push(formatNotice(item.campaign_id, "warning", w));
        }
      }

      if (itemErrors.length > 0) {
        logger.error("Direct Campaigns.update item errors", {
          campaign_id: item.campaign_id,
          errors: itemErrors,
        });
      }

      resultMap.set(item.campaign_id, {
        campaign_id: item.campaign_id,
        endpoint,
        budget_type: item.kind,
        ok: itemErrors.length === 0,
        data: matched,
        ...(itemErrors.length > 0 ? { errors: itemErrors, error: itemErrors[0] } : {}),
        ...(itemWarnings.length > 0 ? { warnings: itemWarnings } : {}),
      });
    }
  }

  return resultMap;
}

function mcpJson(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

export async function runDirectUpdateBudgets(input: UpdateBudgetsInput) {
  const parsed = InputSchema.parse(input);
  const updates = normalizeUpdates(parsed);

  const accountLabel = parsed.account ?? "default";
  const isLegacyDaily = !parsed.updates && parsed.daily_budget_micros !== undefined;
  const isBatchOrWeekly = Boolean(parsed.updates) || parsed.weekly_budget_micros !== undefined;
  const totalBudgetMicros = updates.reduce((sum, u) => sum + u.micros, 0);
  const ackAmount = isLegacyDaily ? parsed.daily_budget_micros! : totalBudgetMicros;
  const sortedIds = updates
    .map((u) => u.campaign_id)
    .sort((a, b) => a - b)
    .join(",");
  const expectedAck = `I-UNDERSTAND-BUDGET-LIVE:${accountLabel}:${sortedIds}:${ackAmount}`;

  const isDryRun =
    parsed.dry_run === true ||
    (parsed.confirm !== true && (isBatchOrWeekly || parsed.acknowledge_live === undefined));

  logger.info("Budget update request", {
    mode: isDryRun ? "dry_run" : "live",
    count: updates.length,
    account: accountLabel,
  });

  if (!isDryRun) {
    try {
      requireConfirmGate(parsed, { expectedAck });
    } catch (err) {
      if (err instanceof ConfirmGateError) {
        return mcpJson({ error: err.code, message: err.message, expected_ack: expectedAck });
      }
      throw err;
    }
  }

  try {
    const warnings: string[] = [];

    const dailyIds = updates.filter((u) => u.kind === "daily").map((u) => u.campaign_id);
    if (dailyIds.length > 0) {
      const depMsg =
        "DailyBudget is deprecated by Yandex Direct (warning 10179); prefer weekly_budget_micros / weekly_budget (WeeklySpendLimit).";
      warnings.push(depMsg);
      logger.warn("DailyBudget deprecation warning (Direct 10179)", { campaign_ids: dailyIds });
    }

    const currencyInfo = await safeFetchCurrencyMinimums({
      account: parsed.account,
      client_login: parsed.client_login,
    });
    for (const w of currencyInfo.warnings) {
      warnings.push(w);
    }

    const violations = validateCurrencyFloors(updates, currencyInfo);
    if (violations.length > 0) {
      const first = violations[0];
      logger.warn("Budget update rejected below currency floor", { violations });
      return mcpJson({
        error: "BELOW_CURRENCY_MINIMUM",
        message: `Campaign ${first.campaign_id} ${first.budget_type} budget (${first.requested_micros} micros / ${first.requested_amount} ${first.currency ?? ""}) is below minimum (${first.minimum_micros} micros / ${first.minimum_amount} ${first.currency ?? ""}).`,
        currency: currencyInfo.currency,
        violations,
        expected_ack: expectedAck,
        warnings,
      });
    }

    const hasWeekly = updates.some((u) => u.kind === "weekly");
    const campaignsById = new Map<number, DirectCampaignRecord>();

    if (hasWeekly || isDryRun) {
      const campaignIds = [...new Set(updates.map((u) => u.campaign_id))];
      let campaignsRes: Awaited<ReturnType<typeof fetchDirectPaginated<DirectCampaignRecord>>>;
      try {
        campaignsRes = await fetchDirectPaginated<DirectCampaignRecord>({
          endpoint: "/json/v501/campaigns",
          resultKey: "Campaigns",
          selectionCriteria: { Ids: campaignIds },
          params: {
            FieldNames: ["Id", "Name", "Type", "DailyBudget"],
            UnifiedCampaignFieldNames: ["BiddingStrategy"],
            TextCampaignFieldNames: ["BiddingStrategy"],
            UnifiedCampaignSearchStrategyPlacementTypesFieldNames: [
              "SearchResults",
              "ProductGallery",
              "DynamicPlaces",
              "Maps",
              "SearchOrganizationList",
            ],
            TextCampaignSearchStrategyPlacementTypesFieldNames: [
              "SearchResults",
              "ProductGallery",
              "DynamicPlaces",
            ],
          },
          account: parsed.account,
          client_login: parsed.client_login,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (hasWeekly) {
          logger.error("Failed to read campaigns before WeeklySpendLimit update", { error: msg });
          return mcpJson({
            error: "CAMPAIGNS_READ_FAILED",
            message: "Failed to read existing campaigns before updating WeeklySpendLimit.",
            details: msg,
            expected_ack: expectedAck,
            warnings,
          });
        }
        campaignsRes = {
          ok: false,
          status: 0,
          error: msg,
          items: [],
          truncated: false,
          totalFetched: 0,
          chunks: 0,
          warnings: [],
        };
      }

      for (const w of campaignsRes.warnings) {
        warnings.push(w);
      }

      if (!campaignsRes.ok) {
        if (hasWeekly) {
          logger.error("Failed to read campaigns before WeeklySpendLimit update", {
            status: campaignsRes.status,
            error: campaignsRes.error,
          });
          return mcpJson({
            error: "CAMPAIGNS_READ_FAILED",
            message: "Failed to read existing campaigns before updating WeeklySpendLimit.",
            details: campaignsRes.error,
            expected_ack: expectedAck,
            warnings,
          });
        }
        warnings.push("Campaigns.get unavailable during daily-budget dry-run; 'before' values omitted.");
      } else {
        for (const camp of campaignsRes.items) {
          if (typeof camp.Id === "number") {
            campaignsById.set(camp.Id, camp);
          }
        }
      }
    }

    const prepared = updates.map((u) => prepareCampaignUpdate(u, campaignsById.get(u.campaign_id)));

    if (isDryRun) {
      return mcpJson({
        dry_run: true,
        ...(isLegacyDaily ? { daily_budget_micros: parsed.daily_budget_micros } : {}),
        total_budget_micros: totalBudgetMicros,
        currency: currencyInfo.currency,
        preview: buildDryRunPreview(prepared, currencyInfo.currency),
        expected_ack: expectedAck,
        warnings,
      });
    }

    const resultByCampaignId = new Map<number, CampaignExecutionResult>();
    const v501Items: PreparedCampaignUpdate[] = [];
    const v5Items: PreparedCampaignUpdate[] = [];

    for (const item of prepared) {
      if (item.error || !item.payload) {
        resultByCampaignId.set(item.campaign_id, {
          campaign_id: item.campaign_id,
          endpoint: item.endpoint,
          budget_type: item.kind,
          ok: false,
          error: item.error ?? "Failed to prepare campaign update payload.",
        });
      } else if (item.endpoint === "/json/v5/campaigns") {
        v5Items.push(item);
      } else {
        v501Items.push(item);
      }
    }

    if (v501Items.length > 0) {
      const v501Results = await executeEndpointBatches(
        "/json/v501/campaigns",
        v501Items,
        { account: parsed.account, client_login: parsed.client_login },
        warnings,
      );
      for (const [id, res] of v501Results) {
        resultByCampaignId.set(id, res);
      }
    }

    if (v5Items.length > 0) {
      const v5Results = await executeEndpointBatches(
        "/json/v5/campaigns",
        v5Items,
        { account: parsed.account, client_login: parsed.client_login },
        warnings,
      );
      for (const [id, res] of v5Results) {
        resultByCampaignId.set(id, res);
      }
    }

    const results = updates.map((u) => resultByCampaignId.get(u.campaign_id)!);
    const allOk = results.every((r) => r.ok);

    return mcpJson({
      updated: allOk,
      ...(isLegacyDaily ? { daily_budget_micros: parsed.daily_budget_micros } : {}),
      total_budget_micros: totalBudgetMicros,
      currency: currencyInfo.currency,
      results,
      warnings,
    });
  } catch (err) {
    return errorToMcpContent(err);
  }
}
