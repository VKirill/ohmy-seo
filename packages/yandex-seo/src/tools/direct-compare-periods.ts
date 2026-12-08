import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { createStderrLogger } from "../lib/direct-batch.js";
import {
  aggregateReportRows,
  runDirectReport,
  type AggregatedMetrics,
  type AggregatedReportRow,
  type DirectReportType,
  type GoalMetricEntry,
} from "../lib/direct-reports.js";

const logger = createStderrLogger("direct-compare-periods");

const MOSCOW_OFFSET_MS = 3 * 3600_000;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const DateStringSchema = z
  .string()
  .regex(DATE_RE, { message: "Date must be YYYY-MM-DD" })
  .refine(isValidCalendarDate, { message: "Date must be a valid calendar date" });

const PeriodRangeSchema = z
  .object({
    from: DateStringSchema.describe("Period start date (YYYY-MM-DD, inclusive)"),
    to: DateStringSchema.describe("Period end date (YYYY-MM-DD, inclusive)"),
  })
  .refine((r) => r.from <= r.to, {
    message: "period.from must be <= period.to",
  });

export const DirectComparePeriodsInputSchema = z
  .object({
    dimension: z
      .enum(["campaign", "ad_group", "keyword", "search_query", "slot", "device", "geo", "placement"])
      .default("campaign")
      .describe("Breakdown dimension across periods"),
    preset_window: z
      .enum(["last_7_vs_prev_7", "last_14_vs_prev_14", "yesterday_vs_prev_7_avg", "custom"])
      .default("last_7_vs_prev_7")
      .describe("Preset Moscow-time comparison window or 'custom' (requires period_a and period_b)"),
    period_a: PeriodRangeSchema.optional().describe("Baseline/previous period when preset_window is 'custom'"),
    period_b: PeriodRangeSchema.optional().describe("Current/target period when preset_window is 'custom'"),
    campaign_ids: z
      .array(z.number().int().positive())
      .min(1)
      .optional()
      .describe("Optional campaign IDs filter"),
    goals: z
      .array(z.number().int().positive())
      .optional()
      .describe("Optional Metrika goal IDs for conversions/revenue"),
    attribution_models: z
      .array(z.string().min(1))
      .optional()
      .describe("Optional Direct attribution models (e.g. ['LSC', 'FC', 'AUTO'])"),
    normalize_daily: z
      .boolean()
      .optional()
      .describe("Normalize volume metrics per day (defaults to true when period_a and period_b have different day counts)"),
    sort_by: z
      .enum(["cost_diff", "clicks_diff", "impressions_diff", "conversions_diff"])
      .default("cost_diff")
      .describe("Metric delta used to rank top_drops and top_gains (default cost_diff)"),
    top_n: z
      .number()
      .int()
      .positive()
      .max(100)
      .default(20)
      .describe("Maximum rows returned in each of top_drops and top_gains (default 20, max 100)"),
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
  })
  .superRefine((val, ctx) => {
    if (val.preset_window === "custom") {
      if (!val.period_a) {
        ctx.addIssue({
          code: "custom",
          path: ["period_a"],
          message: "period_a is required when preset_window is 'custom'",
        });
      }
      if (!val.period_b) {
        ctx.addIssue({
          code: "custom",
          path: ["period_b"],
          message: "period_b is required when preset_window is 'custom'",
        });
      }
    }
  });

export type CompareDimension = z.infer<typeof DirectComparePeriodsInputSchema>["dimension"];
export type ComparePresetWindow = z.infer<typeof DirectComparePeriodsInputSchema>["preset_window"];
export type CompareSortBy = z.infer<typeof DirectComparePeriodsInputSchema>["sort_by"];

interface DimensionSpec {
  reportType: DirectReportType;
  fieldNames: string[];
  groupBy: string[];
}

const BASE_METRIC_FIELDS = [
  "Impressions",
  "Clicks",
  "Cost",
  "Conversions",
  "AvgImpressionPosition",
] as const;

const DIMENSION_SPECS: Record<CompareDimension, DimensionSpec> = {
  campaign: {
    reportType: "CAMPAIGN_PERFORMANCE_REPORT",
    fieldNames: ["CampaignId", "CampaignName", ...BASE_METRIC_FIELDS],
    groupBy: ["CampaignId", "CampaignName"],
  },
  ad_group: {
    reportType: "ADGROUP_PERFORMANCE_REPORT",
    fieldNames: ["CampaignId", "CampaignName", "AdGroupId", "AdGroupName", ...BASE_METRIC_FIELDS],
    groupBy: ["AdGroupId", "AdGroupName", "CampaignId", "CampaignName"],
  },
  keyword: {
    reportType: "CRITERIA_PERFORMANCE_REPORT",
    fieldNames: [
      "CampaignId",
      "CampaignName",
      "AdGroupId",
      "AdGroupName",
      "CriterionId",
      "Criterion",
      ...BASE_METRIC_FIELDS,
    ],
    groupBy: ["CriterionId", "Criterion", "AdGroupId", "AdGroupName", "CampaignId", "CampaignName"],
  },
  search_query: {
    reportType: "SEARCH_QUERY_PERFORMANCE_REPORT",
    fieldNames: ["Query", "CampaignId", "CampaignName", "AdGroupId", "AdGroupName", ...BASE_METRIC_FIELDS],
    groupBy: ["Query", "CampaignId", "CampaignName"],
  },
  slot: {
    reportType: "CUSTOM_REPORT",
    fieldNames: ["Slot", ...BASE_METRIC_FIELDS],
    groupBy: ["Slot"],
  },
  device: {
    reportType: "CUSTOM_REPORT",
    fieldNames: ["Device", ...BASE_METRIC_FIELDS],
    groupBy: ["Device"],
  },
  geo: {
    reportType: "CUSTOM_REPORT",
    fieldNames: ["LocationOfPresenceName", ...BASE_METRIC_FIELDS],
    groupBy: ["LocationOfPresenceName"],
  },
  placement: {
    reportType: "CUSTOM_REPORT",
    fieldNames: ["Placement", ...BASE_METRIC_FIELDS],
    groupBy: ["Placement"],
  },
};

export interface PeriodWindow {
  from: string;
  to: string;
  days: number;
}

export interface MetricDelta {
  diff: number;
  pct_change: number | null;
}

export interface NormalizedMetrics {
  impressions: number;
  clicks: number;
  cost: number;
  conversions: number;
  revenue: number;
  ctr: number;
  avg_cpc: number;
  conversion_rate: number;
  cpa: number | null;
  avg_impression_position: number | null;
  by_goal?: Record<string, GoalMetricEntry>;
}

export interface ComparisonDelta {
  impressions: MetricDelta;
  clicks: MetricDelta;
  cost: MetricDelta;
  conversions: MetricDelta;
  avg_cpc: MetricDelta;
  pos_diff: number | null;
}

export interface ComparedEntity {
  key: Record<string, string>;
  period_a: NormalizedMetrics;
  period_b: NormalizedMetrics;
  delta: ComparisonDelta;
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

function countDaysInclusive(from: string, to: string): number {
  const start = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  return Math.max(1, Math.round((end - start) / DAY_MS) + 1);
}

export function resolveComparisonWindows(
  preset: ComparePresetWindow,
  periodA?: { from: string; to: string },
  periodB?: { from: string; to: string },
  now = new Date(),
): { period_a: PeriodWindow; period_b: PeriodWindow } {
  if (preset === "custom") {
    if (!periodA || !periodB) {
      throw new Error("period_a and period_b are required when preset_window is 'custom'");
    }
    return {
      period_a: {
        from: periodA.from,
        to: periodA.to,
        days: countDaysInclusive(periodA.from, periodA.to),
      },
      period_b: {
        from: periodB.from,
        to: periodB.to,
        days: countDaysInclusive(periodB.from, periodB.to),
      },
    };
  }

  const moscowToday = formatMoscowDate(now);
  const yesterday = shiftDateDays(moscowToday, -1);

  if (preset === "yesterday_vs_prev_7_avg") {
    const aTo = shiftDateDays(yesterday, -1);
    const aFrom = shiftDateDays(yesterday, -7);
    return {
      period_a: { from: aFrom, to: aTo, days: 7 },
      period_b: { from: yesterday, to: yesterday, days: 1 },
    };
  }

  const windowDays = preset === "last_14_vs_prev_14" ? 14 : 7;
  const bTo = yesterday;
  const bFrom = shiftDateDays(bTo, -(windowDays - 1));
  const aTo = shiftDateDays(bFrom, -1);
  const aFrom = shiftDateDays(aTo, -(windowDays - 1));

  return {
    period_a: { from: aFrom, to: aTo, days: windowDays },
    period_b: { from: bFrom, to: bTo, days: windowDays },
  };
}

function emptyAggregatedMetrics(): AggregatedMetrics {
  return {
    impressions: 0,
    clicks: 0,
    cost: 0,
    conversions: 0,
    revenue: 0,
    ctr: 0,
    avg_cpc: 0,
    conversion_rate: 0,
    cpa: null,
    avg_impression_position: null,
    avg_click_position: null,
    by_goal: {},
  };
}

function normalizeMetrics(metrics: AggregatedMetrics, divisor: number, includeGoals: boolean): NormalizedMetrics {
  const impressions = roundTo(metrics.impressions / divisor, 4);
  const clicks = roundTo(metrics.clicks / divisor, 4);
  const cost = roundTo(metrics.cost / divisor, 4);
  const conversions = roundTo(metrics.conversions / divisor, 4);
  const revenue = roundTo(metrics.revenue / divisor, 4);

  const out: NormalizedMetrics = {
    impressions,
    clicks,
    cost,
    conversions,
    revenue,
    ctr: metrics.ctr,
    avg_cpc: metrics.avg_cpc,
    conversion_rate: metrics.conversion_rate,
    cpa: metrics.cpa,
    avg_impression_position: metrics.avg_impression_position,
  };

  if (includeGoals && Object.keys(metrics.by_goal).length > 0) {
    const byGoal: Record<string, GoalMetricEntry> = {};
    for (const [goalId, entry] of Object.entries(metrics.by_goal)) {
      byGoal[goalId] = {
        conversions: roundTo(entry.conversions / divisor, 4),
        revenue: roundTo(entry.revenue / divisor, 4),
      };
    }
    out.by_goal = byGoal;
  }

  return out;
}

function computeMetricDelta(a: number, b: number): MetricDelta {
  const diff = roundTo(b - a, 4);
  let pctChange: number | null;
  if (a > 0) {
    pctChange = roundTo(((b - a) / a) * 100, 2);
  } else if (b > 0) {
    pctChange = null;
  } else {
    pctChange = 0;
  }
  return { diff, pct_change: pctChange };
}

function computeComparisonDelta(a: NormalizedMetrics, b: NormalizedMetrics): ComparisonDelta {
  const posDiff =
    a.avg_impression_position !== null && b.avg_impression_position !== null
      ? roundTo(b.avg_impression_position - a.avg_impression_position, 4)
      : null;

  return {
    impressions: computeMetricDelta(a.impressions, b.impressions),
    clicks: computeMetricDelta(a.clicks, b.clicks),
    cost: computeMetricDelta(a.cost, b.cost),
    conversions: computeMetricDelta(a.conversions, b.conversions),
    avg_cpc: computeMetricDelta(a.avg_cpc, b.avg_cpc),
    pos_diff: posDiff,
  };
}

function buildEntityKey(row: AggregatedReportRow, groupBy: string[]): { id: string; key: Record<string, string> } {
  const key: Record<string, string> = {};
  const parts: string[] = [];
  for (const field of groupBy) {
    const val = String(row[field] ?? "");
    key[field] = val;
    parts.push(val);
  }
  return { id: JSON.stringify(parts), key };
}

const SORT_FIELD_MAP: Record<CompareSortBy, "cost" | "clicks" | "impressions" | "conversions"> = {
  cost_diff: "cost",
  clicks_diff: "clicks",
  impressions_diff: "impressions",
  conversions_diff: "conversions",
};

export async function runDirectComparePeriods(input: z.input<typeof DirectComparePeriodsInputSchema>) {
  const parsed = DirectComparePeriodsInputSchema.parse(input);
  const spec = DIMENSION_SPECS[parsed.dimension];
  const { period_a: periodA, period_b: periodB } = resolveComparisonWindows(
    parsed.preset_window,
    parsed.period_a,
    parsed.period_b,
  );
  const normalizedPerDay = parsed.normalize_daily ?? periodA.days !== periodB.days;

  logger.debug("Starting Direct period comparison", {
    dimension: parsed.dimension,
    preset_window: parsed.preset_window,
    period_a: periodA,
    period_b: periodB,
    normalized_per_day: normalizedPerDay,
    campaign_ids_count: parsed.campaign_ids?.length ?? 0,
  });

  try {
    const sharedOpts = {
      report_type: spec.reportType,
      date_range_type: "CUSTOM_DATE" as const,
      field_names: spec.fieldNames,
      ...(parsed.campaign_ids && parsed.campaign_ids.length > 0
        ? { campaign_ids: parsed.campaign_ids }
        : {}),
      ...(parsed.goals && parsed.goals.length > 0 ? { goals: parsed.goals } : {}),
      ...(parsed.attribution_models && parsed.attribution_models.length > 0
        ? { attribution_models: parsed.attribution_models }
        : {}),
      account: parsed.account,
      client_login: parsed.client_login,
    };

    const [resA, resB] = await Promise.all([
      runDirectReport({
        ...sharedOpts,
        date_from: periodA.from,
        date_to: periodA.to,
        report_prefix: `cmp-${parsed.dimension}-a`,
      }),
      runDirectReport({
        ...sharedOpts,
        date_from: periodB.from,
        date_to: periodB.to,
        report_prefix: `cmp-${parsed.dimension}-b`,
      }),
    ]);

    const pendingReports: Array<{ period: "period_a" | "period_b"; report_name: string; retry_after_ms: number }> = [];
    if (!resA.ok && resA.pending) {
      pendingReports.push({
        period: "period_a",
        report_name: resA.report_name,
        retry_after_ms: resA.retry_after_ms,
      });
    }
    if (!resB.ok && resB.pending) {
      pendingReports.push({
        period: "period_b",
        report_name: resB.report_name,
        retry_after_ms: resB.retry_after_ms,
      });
    }

    const hardErrors: Array<{ period: "period_a" | "period_b"; status: number; error_code?: number; error: unknown }> = [];
    if (!resA.ok && !resA.pending) {
      hardErrors.push({
        period: "period_a",
        status: resA.status,
        ...(resA.error_code !== undefined ? { error_code: resA.error_code } : {}),
        error: resA.error,
      });
    }
    if (!resB.ok && !resB.pending) {
      hardErrors.push({
        period: "period_b",
        status: resB.status,
        ...(resB.error_code !== undefined ? { error_code: resB.error_code } : {}),
        error: resB.error,
      });
    }

    if (hardErrors.length > 0) {
      logger.error("Direct compare periods report failed", {
        dimension: parsed.dimension,
        errors_count: hardErrors.length,
      });
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: false,
                pending: pendingReports.length > 0,
                dimension: parsed.dimension,
                period_a: periodA,
                period_b: periodB,
                errors: hardErrors,
                ...(pendingReports.length > 0 ? { pending_reports: pendingReports } : {}),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (pendingReports.length > 0) {
      logger.info("Direct compare periods pending", {
        dimension: parsed.dimension,
        pending_reports: pendingReports.map((p) => p.report_name),
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: false,
                pending: true,
                dimension: parsed.dimension,
                period_a: periodA,
                period_b: periodB,
                retry_after_ms: Math.max(...pendingReports.map((p) => p.retry_after_ms)),
                pending_reports: pendingReports,
                message: "One or more period reports are still being built. Repeat the call after retry_after_ms.",
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (!resA.ok || !resB.ok) {
      throw new Error("Unexpected non-ok report state after error/pending checks");
    }

    const aggA = aggregateReportRows(resA.rows, {
      group_by: spec.groupBy,
      goals: parsed.goals,
      top_n: 0,
    });
    const aggB = aggregateReportRows(resB.rows, {
      group_by: spec.groupBy,
      goals: parsed.goals,
      top_n: 0,
    });

    const divisorA = normalizedPerDay ? periodA.days : 1;
    const divisorB = normalizedPerDay ? periodB.days : 1;
    const includeGoals = Boolean(parsed.goals && parsed.goals.length > 0);

    const totalsA = normalizeMetrics(aggA.summary, divisorA, includeGoals);
    const totalsB = normalizeMetrics(aggB.summary, divisorB, includeGoals);
    const totalDelta = computeComparisonDelta(totalsA, totalsB);

    const mapA = new Map<string, { key: Record<string, string>; row: AggregatedReportRow }>();
    for (const row of aggA.rows) {
      const { id, key } = buildEntityKey(row, spec.groupBy);
      mapA.set(id, { key, row });
    }

    const mapB = new Map<string, { key: Record<string, string>; row: AggregatedReportRow }>();
    for (const row of aggB.rows) {
      const { id, key } = buildEntityKey(row, spec.groupBy);
      mapB.set(id, { key, row });
    }

    const allIds = new Set([...mapA.keys(), ...mapB.keys()]);
    const entities: ComparedEntity[] = [];
    const zeroMetrics = emptyAggregatedMetrics();

    for (const id of allIds) {
      const entryA = mapA.get(id);
      const entryB = mapB.get(id);
      const key = entryB?.key ?? entryA!.key;
      const normA = normalizeMetrics(entryA ? entryA.row : zeroMetrics, divisorA, includeGoals);
      const normB = normalizeMetrics(entryB ? entryB.row : zeroMetrics, divisorB, includeGoals);
      entities.push({
        key,
        period_a: normA,
        period_b: normB,
        delta: computeComparisonDelta(normA, normB),
      });
    }

    const sortMetric = SORT_FIELD_MAP[parsed.sort_by];

    const topDrops = entities
      .filter((e) => e.delta[sortMetric].diff < 0)
      .sort((a, b) => a.delta[sortMetric].diff - b.delta[sortMetric].diff)
      .slice(0, parsed.top_n);

    const topGains = entities
      .filter((e) => e.delta[sortMetric].diff > 0)
      .sort((a, b) => b.delta[sortMetric].diff - a.delta[sortMetric].diff)
      .slice(0, parsed.top_n);

    const payload = {
      ok: true,
      dimension: parsed.dimension,
      preset_window: parsed.preset_window,
      period_a: periodA,
      period_b: periodB,
      normalized_per_day: normalizedPerDay,
      sort_by: parsed.sort_by,
      totals_a: totalsA,
      totals_b: totalsB,
      total_delta: totalDelta,
      top_drops: topDrops,
      top_gains: topGains,
      total_entities: entities.length,
    };

    logger.info("Direct compare periods completed", {
      dimension: parsed.dimension,
      total_entities: entities.length,
      drops: topDrops.length,
      gains: topGains.length,
      normalized_per_day: normalizedPerDay,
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
    logger.error("Direct compare periods threw error", {
      dimension: parsed.dimension,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
