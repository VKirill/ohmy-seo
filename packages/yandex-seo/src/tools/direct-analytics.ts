import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { createStderrLogger } from "../lib/direct-batch.js";
import {
  aggregateReportRows,
  runDirectReport,
  type AggregatedMetrics,
  type AggregatedReportRow,
  type DirectReportResult,
  type DirectReportType,
} from "../lib/direct-reports.js";

const logger = createStderrLogger("direct-analytics");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MON_TO_SUN_ORDER: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

export interface DirectAnalyticsPresetConfig {
  report_type: DirectReportType;
  field_names: string[];
  group_by: string[];
  selection_criteria?: Record<string, unknown>;
  daily_field_names?: string[];
}

export const DIRECT_ANALYTICS_PRESETS = {
  campaigns: {
    report_type: "CAMPAIGN_PERFORMANCE_REPORT",
    field_names: [
      "CampaignId",
      "CampaignName",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
      "AvgClickPosition",
    ],
    group_by: ["CampaignId", "CampaignName"],
  },
  keywords: {
    report_type: "CRITERIA_PERFORMANCE_REPORT",
    field_names: [
      "CampaignId",
      "CampaignName",
      "AdGroupId",
      "CriterionId",
      "Criterion",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
    ],
    group_by: ["CampaignId", "CampaignName", "CriterionId", "Criterion"],
  },
  search_queries: {
    report_type: "SEARCH_QUERY_PERFORMANCE_REPORT",
    field_names: [
      "Query",
      "CampaignId",
      "CampaignName",
      "AdGroupId",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
    ],
    group_by: ["Query", "CampaignId", "CampaignName"],
  },
  goals: {
    report_type: "CAMPAIGN_PERFORMANCE_REPORT",
    field_names: [
      "CampaignId",
      "CampaignName",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "Revenue",
    ],
    group_by: ["CampaignId", "CampaignName"],
  },
  slots_devices: {
    report_type: "CUSTOM_REPORT",
    field_names: [
      "Slot",
      "Device",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
    ],
    group_by: ["Slot", "Device"],
  },
  placements: {
    report_type: "CUSTOM_REPORT",
    selection_criteria: {
      Filter: [{ Field: "AdNetworkType", Operator: "EQUALS", Values: ["AD_NETWORK"] }],
    },
    field_names: [
      "Placement",
      "CampaignId",
      "CampaignName",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
    ],
    group_by: ["Placement"],
  },
  geo: {
    report_type: "CUSTOM_REPORT",
    field_names: [
      "LocationOfPresenceName",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
    ],
    group_by: ["LocationOfPresenceName"],
  },
  demographics: {
    report_type: "CUSTOM_REPORT",
    field_names: ["Gender", "Age", "Impressions", "Clicks", "Cost", "Conversions"],
    group_by: ["Gender", "Age"],
  },
  day_of_week: {
    report_type: "CAMPAIGN_PERFORMANCE_REPORT",
    field_names: ["Date", "Impressions", "Clicks", "Cost", "Conversions", "AvgImpressionPosition"],
    group_by: ["Weekday"],
  },
  ads: {
    report_type: "AD_PERFORMANCE_REPORT",
    field_names: [
      "AdId",
      "CampaignId",
      "CampaignName",
      "AdGroupId",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
    ],
    group_by: ["AdId", "CampaignId", "CampaignName"],
  },
  executive_summary: {
    report_type: "CAMPAIGN_PERFORMANCE_REPORT",
    field_names: [
      "CampaignId",
      "CampaignName",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
      "AvgClickPosition",
    ],
    group_by: ["CampaignId", "CampaignName"],
    daily_field_names: ["Date", "Impressions", "Clicks", "Cost", "Conversions", "AvgImpressionPosition"],
  },
} as const satisfies Record<string, DirectAnalyticsPresetConfig>;

export type DirectAnalyticsPreset = keyof typeof DIRECT_ANALYTICS_PRESETS;

export const DirectAnalyticsInputSchema = z.object({
  preset: z
    .enum([
      "campaigns",
      "keywords",
      "search_queries",
      "goals",
      "slots_devices",
      "placements",
      "geo",
      "demographics",
      "day_of_week",
      "ads",
      "executive_summary",
    ])
    .describe("Analytical preset controlling Direct ReportType, FieldNames, and server-side grouping"),
  date_range_type: z
    .enum(["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_30_DAYS", "CUSTOM_DATE"])
    .default("LAST_7_DAYS")
    .describe("Predefined date range or CUSTOM_DATE (requires date_from and date_to)"),
  date_from: z
    .string()
    .regex(DATE_RE, { message: "date_from must be YYYY-MM-DD" })
    .optional()
    .describe("Start date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
  date_to: z
    .string()
    .regex(DATE_RE, { message: "date_to must be YYYY-MM-DD" })
    .optional()
    .describe("End date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
  campaign_ids: z
    .array(z.number().int().positive())
    .optional()
    .describe("Filter report to specific campaign IDs"),
  goals: z
    .array(z.number().int().positive())
    .optional()
    .describe("Metrika goal IDs for per-goal Conversions and Revenue breakdowns"),
  attribution_models: z
    .array(z.string().min(1))
    .optional()
    .describe("Attribution models (e.g. ['LSC', 'FC', 'AUTO'])"),
  filters: z
    .object({
      zero_conversions_only: z.boolean().optional(),
      min_impressions: z.number().int().nonnegative().optional(),
      min_clicks: z.number().int().nonnegative().optional(),
      min_cost: z.number().nonnegative().optional(),
      min_position: z.number().nonnegative().optional(),
    })
    .optional()
    .describe("Post-aggregation filters applied before top_n slicing"),
  sort_by: z
    .enum([
      "cost",
      "clicks",
      "impressions",
      "conversions",
      "ctr",
      "avg_cpc",
      "cpa",
      "avg_impression_position",
      "date",
    ])
    .optional()
    .describe("Metric to sort aggregated rows by (default: cost)"),
  sort_dir: z
    .enum(["asc", "desc"])
    .optional()
    .describe("Sort direction (default: desc, or asc for date)"),
  top_n: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(30)
    .describe("Maximum aggregated rows to return (1..200, default 30)"),
  include_vat: z
    .enum(["YES", "NO"])
    .default("YES")
    .describe("Whether monetary metrics include VAT"),
  report_name: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe("Report name from a previous pending response to resume polling"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Account label from list_accounts (optional if default configured)"),
  client_login: z
    .string()
    .min(1)
    .optional()
    .describe("Yandex Direct agency sub-client login sent in the Client-Login header"),
});

export type DirectAnalyticsInput = z.input<typeof DirectAnalyticsInputSchema>;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function jsonTextResult(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true as const } : {}),
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function buildPeriod(parsed: z.infer<typeof DirectAnalyticsInputSchema>) {
  return {
    date_range_type: parsed.date_range_type,
    ...(parsed.date_from ? { date_from: parsed.date_from } : {}),
    ...(parsed.date_to ? { date_to: parsed.date_to } : {}),
  };
}

function isPremiumSlot(slot: unknown): boolean {
  if (typeof slot !== "string") return false;
  const upper = slot.trim().toUpperCase();
  return upper === "PREMIUMBLOCK" || upper === "PREMIUM";
}

function computePremiumSharePct(rows: AggregatedReportRow[], summary: AggregatedMetrics): number {
  let premiumImpressions = 0;
  let premiumClicks = 0;
  for (const row of rows) {
    if (isPremiumSlot(row.Slot)) {
      premiumImpressions += row.impressions;
      premiumClicks += row.clicks;
    }
  }
  if (summary.impressions > 0) {
    return roundTo((premiumImpressions / summary.impressions) * 100, 2);
  }
  if (summary.clicks > 0) {
    return roundTo((premiumClicks / summary.clicks) * 100, 2);
  }
  return 0;
}

function resolveUtcWeekday(dateStr: string | undefined): string {
  if (!dateStr || !DATE_RE.test(dateStr.trim())) return "Unknown";
  const dt = new Date(`${dateStr.trim()}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return "Unknown";
  return WEEKDAY_NAMES[dt.getUTCDay()] ?? "Unknown";
}

function aggregateDayOfWeek(
  rawRows: Array<Record<string, string>>,
  parsed: z.infer<typeof DirectAnalyticsInputSchema>,
) {
  const distinctDatesByWeekday = new Map<string, Set<string>>();
  const enrichedRows = rawRows.map((row) => {
    const weekday = resolveUtcWeekday(row.Date);
    if (weekday !== "Unknown" && row.Date) {
      let set = distinctDatesByWeekday.get(weekday);
      if (!set) {
        set = new Set<string>();
        distinctDatesByWeekday.set(weekday, set);
      }
      set.add(row.Date.trim());
    }
    return {
      ...row,
      Weekday: weekday,
    };
  });

  const agg = aggregateReportRows(enrichedRows, {
    group_by: ["Weekday"],
    goals: parsed.goals,
    currency_units: true,
    filters: parsed.filters,
    sort_by: parsed.sort_by,
    sort_dir: parsed.sort_dir,
    top_n: 0,
  });

  const weekdayRows = agg.rows.map((row) => {
    const weekday = String(row.Weekday ?? "Unknown");
    const occurrences = distinctDatesByWeekday.get(weekday)?.size ?? 0;
    const divisor = occurrences > 0 ? occurrences : 1;
    return {
      ...row,
      weekday,
      occurrences,
      avg_per_occurrence: {
        impressions: roundTo(row.impressions / divisor, 2),
        clicks: roundTo(row.clicks / divisor, 2),
        cost: roundTo(row.cost / divisor, 2),
        conversions: roundTo(row.conversions / divisor, 2),
        revenue: roundTo(row.revenue / divisor, 2),
      },
    };
  });

  if (parsed.sort_by === undefined) {
    weekdayRows.sort((a, b) => {
      const aOrder = MON_TO_SUN_ORDER[a.weekday] ?? 99;
      const bOrder = MON_TO_SUN_ORDER[b.weekday] ?? 99;
      return aOrder - bOrder;
    });
  }

  const sliced = weekdayRows.slice(0, parsed.top_n);
  const totalRows = weekdayRows.length;
  const returnedRows = sliced.length;
  return {
    summary: agg.summary,
    rows: sliced,
    total_rows: totalRows,
    returned_rows: returnedRows,
    truncated_count: totalRows - returnedRows,
  };
}

function buildFailedReportPayload(
  preset: DirectAnalyticsPreset,
  reportType: DirectReportType,
  period: ReturnType<typeof buildPeriod>,
  res: Extract<DirectReportResult, { ok: false; pending: false }>,
  warnings: string[],
) {
  return {
    ok: false,
    pending: false,
    preset,
    report_type: reportType,
    period,
    status: res.status,
    ...(res.error_code !== undefined ? { error_code: res.error_code } : {}),
    error: res.error,
    ...(res.skipped !== undefined ? { skipped: res.skipped } : {}),
    report_name: res.report_name,
    attempts: res.attempts,
    total_wait_ms: res.total_wait_ms,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function buildPendingReportPayload(
  preset: DirectAnalyticsPreset,
  reportType: DirectReportType,
  period: ReturnType<typeof buildPeriod>,
  res: Extract<DirectReportResult, { ok: false; pending: true }>,
  warnings: string[],
) {
  return {
    ok: false,
    pending: true,
    preset,
    report_type: reportType,
    period,
    report_name: res.report_name,
    retry_after_ms: res.retry_after_ms,
    attempts: res.attempts,
    total_wait_ms: res.total_wait_ms,
    message: res.message,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function handleExecutiveSummary(
  parsed: z.infer<typeof DirectAnalyticsInputSchema>,
  period: ReturnType<typeof buildPeriod>,
  warnings: string[],
) {
  const execConfig = DIRECT_ANALYTICS_PRESETS.executive_summary;
  const campaignsReportName = parsed.report_name ? `${parsed.report_name}-campaigns` : undefined;
  const dailyReportName = parsed.report_name ? `${parsed.report_name}-daily` : undefined;

  const [campaignsRes, dailyRes] = await Promise.all([
    runDirectReport({
      report_type: execConfig.report_type,
      date_range_type: parsed.date_range_type,
      date_from: parsed.date_from,
      date_to: parsed.date_to,
      field_names: [...execConfig.field_names],
      campaign_ids: parsed.campaign_ids,
      goals: parsed.goals,
      attribution_models: parsed.attribution_models,
      include_vat: parsed.include_vat,
      report_name: campaignsReportName,
      report_prefix: "analytics-exec-campaigns",
      account: parsed.account,
      client_login: parsed.client_login,
    }),
    runDirectReport({
      report_type: execConfig.report_type,
      date_range_type: parsed.date_range_type,
      date_from: parsed.date_from,
      date_to: parsed.date_to,
      field_names: [...execConfig.daily_field_names],
      campaign_ids: parsed.campaign_ids,
      goals: parsed.goals,
      attribution_models: parsed.attribution_models,
      include_vat: parsed.include_vat,
      report_name: dailyReportName,
      report_prefix: "analytics-exec-daily",
      account: parsed.account,
      client_login: parsed.client_login,
    }),
  ]);

  if (!campaignsRes.ok && !campaignsRes.pending) {
    logger.error("Executive summary campaigns report failed", {
      status: campaignsRes.status,
      error_code: campaignsRes.error_code,
      report_name: campaignsRes.report_name,
    });
    return jsonTextResult(
      buildFailedReportPayload("executive_summary", execConfig.report_type, period, campaignsRes, warnings),
      true,
    );
  }

  if (!dailyRes.ok && !dailyRes.pending) {
    logger.error("Executive summary daily report failed", {
      status: dailyRes.status,
      error_code: dailyRes.error_code,
      report_name: dailyRes.report_name,
    });
    return jsonTextResult(
      buildFailedReportPayload("executive_summary", execConfig.report_type, period, dailyRes, warnings),
      true,
    );
  }

  const pendingReports: Array<{
    section: "campaigns" | "daily_trend";
    report_name: string;
    retry_after_ms: number;
    message: string;
  }> = [];

  if (!campaignsRes.ok && campaignsRes.pending) {
    pendingReports.push({
      section: "campaigns",
      report_name: campaignsRes.report_name,
      retry_after_ms: campaignsRes.retry_after_ms,
      message: campaignsRes.message,
    });
  }
  if (!dailyRes.ok && dailyRes.pending) {
    pendingReports.push({
      section: "daily_trend",
      report_name: dailyRes.report_name,
      retry_after_ms: dailyRes.retry_after_ms,
      message: dailyRes.message,
    });
  }

  if (pendingReports.length > 0) {
    const primaryPending = pendingReports[0]!;
    const maxRetryAfter = Math.max(...pendingReports.map((p) => p.retry_after_ms));
    logger.info("Executive summary pending", {
      pending_count: pendingReports.length,
      retry_after_ms: maxRetryAfter,
    });
    return jsonTextResult({
      ok: false,
      pending: true,
      preset: "executive_summary",
      report_type: execConfig.report_type,
      period,
      report_name: primaryPending.report_name,
      retry_after_ms: maxRetryAfter,
      pending_reports: pendingReports,
      message: primaryPending.message,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  }

  const okCampaigns = campaignsRes as Extract<DirectReportResult, { ok: true }>;
  const okDaily = dailyRes as Extract<DirectReportResult, { ok: true }>;

  const campaignsAgg = aggregateReportRows(okCampaigns.rows, {
    group_by: [...execConfig.group_by],
    goals: parsed.goals,
    currency_units: true,
    filters: parsed.filters,
    sort_by: parsed.sort_by,
    sort_dir: parsed.sort_dir,
    top_n: parsed.top_n,
  });

  const dailyAgg = aggregateReportRows(okDaily.rows, {
    group_by: ["Date"],
    goals: parsed.goals,
    currency_units: true,
    sort_by: "date",
    sort_dir: "asc",
    top_n: 0,
  });

  logger.info("Executive summary ready", {
    total_campaigns: campaignsAgg.total_rows,
    returned_campaigns: campaignsAgg.returned_rows,
    daily_points: dailyAgg.total_rows,
  });

  return jsonTextResult({
    ok: true,
    preset: "executive_summary",
    report_type: execConfig.report_type,
    period,
    summary: campaignsAgg.summary,
    top_campaigns: campaignsAgg.rows,
    daily_trend: dailyAgg.rows,
    by_goal: campaignsAgg.summary.by_goal,
    total_rows: campaignsAgg.total_rows,
    returned_rows: campaignsAgg.returned_rows,
    truncated_count: campaignsAgg.truncated_count,
    report_name: okCampaigns.report_name,
    daily_report_name: okDaily.report_name,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

export async function runDirectAnalytics(input: DirectAnalyticsInput) {
  const parsed = DirectAnalyticsInputSchema.parse(input);
  const period = buildPeriod(parsed);

  if (parsed.date_range_type === "CUSTOM_DATE" && (!parsed.date_from || !parsed.date_to)) {
    return jsonTextResult(
      {
        ok: false,
        pending: false,
        status: 400,
        preset: parsed.preset,
        period,
        error: "date_from and date_to are required when date_range_type is CUSTOM_DATE",
      },
      true,
    );
  }

  const warnings: string[] = [];
  if (parsed.preset === "goals" && (!parsed.goals || parsed.goals.length === 0)) {
    warnings.push(
      "Preset 'goals' was called without 'goals' (Metrika goal IDs); returning aggregate Conversions/Revenue only.",
    );
  }

  logger.debug("Running Direct analytics preset", {
    preset: parsed.preset,
    date_range_type: parsed.date_range_type,
    campaign_count: parsed.campaign_ids?.length ?? 0,
    goals_count: parsed.goals?.length ?? 0,
    top_n: parsed.top_n,
  });

  try {
    if (parsed.preset === "executive_summary") {
      return await handleExecutiveSummary(parsed, period, warnings);
    }

    const presetConfig: DirectAnalyticsPresetConfig = DIRECT_ANALYTICS_PRESETS[parsed.preset];
    const reportRes = await runDirectReport({
      report_type: presetConfig.report_type,
      date_range_type: parsed.date_range_type,
      date_from: parsed.date_from,
      date_to: parsed.date_to,
      field_names: [...presetConfig.field_names],
      campaign_ids: parsed.campaign_ids,
      selection_criteria: presetConfig.selection_criteria,
      goals: parsed.goals,
      attribution_models: parsed.attribution_models,
      include_vat: parsed.include_vat,
      report_name: parsed.report_name,
      report_prefix: `analytics-${parsed.preset}`,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!reportRes.ok) {
      if (reportRes.pending) {
        logger.info("Direct analytics report pending", {
          preset: parsed.preset,
          report_name: reportRes.report_name,
          retry_after_ms: reportRes.retry_after_ms,
        });
        return jsonTextResult(
          buildPendingReportPayload(parsed.preset, presetConfig.report_type, period, reportRes, warnings),
        );
      }
      logger.error("Direct analytics report failed", {
        preset: parsed.preset,
        status: reportRes.status,
        error_code: reportRes.error_code,
        report_name: reportRes.report_name,
      });
      return jsonTextResult(
        buildFailedReportPayload(parsed.preset, presetConfig.report_type, period, reportRes, warnings),
        true,
      );
    }

    if (parsed.preset === "day_of_week") {
      const dow = aggregateDayOfWeek(reportRes.rows, parsed);
      logger.info("Direct analytics day_of_week ready", {
        report_name: reportRes.report_name,
        total_rows: dow.total_rows,
        returned_rows: dow.returned_rows,
      });
      return jsonTextResult({
        ok: true,
        preset: parsed.preset,
        report_type: presetConfig.report_type,
        period,
        summary: dow.summary,
        rows: dow.rows,
        total_rows: dow.total_rows,
        returned_rows: dow.returned_rows,
        truncated_count: dow.truncated_count,
        report_name: reportRes.report_name,
        attempts: reportRes.attempts,
        total_wait_ms: reportRes.total_wait_ms,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }

    if (parsed.preset === "slots_devices") {
      const fullAgg = aggregateReportRows(reportRes.rows, {
        group_by: [...presetConfig.group_by],
        goals: parsed.goals,
        currency_units: true,
        filters: parsed.filters,
        sort_by: parsed.sort_by,
        sort_dir: parsed.sort_dir,
        top_n: 0,
      });
      const premium_share_pct = computePremiumSharePct(fullAgg.rows, fullAgg.summary);
      const slicedRows = fullAgg.rows.slice(0, parsed.top_n);
      const totalRows = fullAgg.rows.length;
      const returnedRows = slicedRows.length;

      logger.info("Direct analytics slots_devices ready", {
        report_name: reportRes.report_name,
        total_rows: totalRows,
        returned_rows: returnedRows,
        premium_share_pct,
      });

      return jsonTextResult({
        ok: true,
        preset: parsed.preset,
        report_type: presetConfig.report_type,
        period,
        summary: {
          ...fullAgg.summary,
          premium_share_pct,
        },
        rows: slicedRows,
        total_rows: totalRows,
        returned_rows: returnedRows,
        truncated_count: totalRows - returnedRows,
        report_name: reportRes.report_name,
        attempts: reportRes.attempts,
        total_wait_ms: reportRes.total_wait_ms,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }

    const agg = aggregateReportRows(reportRes.rows, {
      group_by: [...presetConfig.group_by],
      goals: parsed.goals,
      currency_units: true,
      filters: parsed.filters,
      sort_by: parsed.sort_by,
      sort_dir: parsed.sort_dir,
      top_n: parsed.top_n,
    });

    logger.info("Direct analytics preset ready", {
      preset: parsed.preset,
      report_name: reportRes.report_name,
      total_rows: agg.total_rows,
      returned_rows: agg.returned_rows,
      truncated_count: agg.truncated_count,
    });

    return jsonTextResult({
      ok: true,
      preset: parsed.preset,
      report_type: presetConfig.report_type,
      period,
      summary: agg.summary,
      rows: agg.rows,
      total_rows: agg.total_rows,
      returned_rows: agg.returned_rows,
      truncated_count: agg.truncated_count,
      report_name: reportRes.report_name,
      attempts: reportRes.attempts,
      total_wait_ms: reportRes.total_wait_ms,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  } catch (e) {
    logger.error("Direct analytics request threw error", {
      preset: parsed.preset,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
