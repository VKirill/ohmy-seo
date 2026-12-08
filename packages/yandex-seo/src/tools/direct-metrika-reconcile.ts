import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { isDirectAccessDenied } from "../lib/api/direct-access.js";
import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";
import { aggregateReportRows, runDirectReport } from "../lib/direct-reports.js";
import {
  detectTrackingDivergence,
  fetchMetrikaDirectStats,
  type DirectDailyPoint,
  type MetrikaDailyPoint,
} from "../lib/metrika-analytics.js";

const logger = createStderrLogger("direct-metrika-reconcile");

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

export const DirectMetrikaReconcileInputSchema = z.object({
  counter_id: z
    .union([z.string().min(1), z.number().int().positive()])
    .optional()
    .describe(
      "Optional Yandex Metrika counter ID. When omitted, automatically resolves linked CounterIds from Direct campaigns.",
    ),
  date_from: DateStringSchema.describe("Start date in YYYY-MM-DD format (inclusive)"),
  date_to: DateStringSchema.describe("End date in YYYY-MM-DD format (inclusive)"),
  campaign_ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Optional Yandex Direct campaign IDs to filter both Direct and Metrika queries"),
  goal_ids: z
    .array(z.number().int().positive())
    .optional()
    .describe("Optional Metrika goal IDs to compare Direct conversions against Metrika goal reaches"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Default account label for both Direct and Metrika (overridden by direct_account / metrika_account)"),
  direct_account: z
    .string()
    .min(1)
    .optional()
    .describe("Optional account label override for Yandex Direct API calls"),
  metrika_account: z
    .string()
    .min(1)
    .optional()
    .describe("Optional account label override for Yandex Metrika API calls"),
  client_login: z
    .string()
    .min(1)
    .optional()
    .describe("Yandex Direct agency sub-client login sent in the Client-Login header"),
  drop_threshold_pct: z
    .number()
    .min(1)
    .max(99)
    .default(50)
    .describe("Percentage drop in visit-to-click ratio required to flag a tracking cliff (default 50)"),
  min_clicks_per_day: z
    .number()
    .int()
    .nonnegative()
    .default(10)
    .describe("Minimum Direct clicks/day required for a day to count as active for cliff detection (default 10)"),
});

export type DirectMetrikaReconcileInput = z.input<typeof DirectMetrikaReconcileInputSchema>;

interface CounterIdsContainer {
  CounterIds?: { Items?: unknown } | unknown[];
}

interface DirectCampaignCounterRecord extends Record<string, unknown> {
  Id?: number;
  Name?: string;
  State?: string;
  CounterIds?: { Items?: unknown } | unknown[];
  UnifiedCampaign?: CounterIdsContainer;
  TextCampaign?: CounterIdsContainer;
  DynamicTextCampaign?: CounterIdsContainer;
  SmartCampaign?: CounterIdsContainer;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

function shouldFallbackToV5(status: number, error: unknown): boolean {
  if (status === 403 || status >= 500) return false;
  if (isPlainObject(error) && "error_code" in error) {
    const code = Number(error.error_code);
    if (isDirectAccessDenied(code)) return false;
  }
  return true;
}

function extractItemsArray(container: unknown): number[] {
  let rawItems: unknown[] = [];
  if (Array.isArray(container)) {
    rawItems = container;
  } else if (isPlainObject(container) && Array.isArray(container.Items)) {
    rawItems = container.Items;
  }

  const ids: number[] = [];
  for (const item of rawItems) {
    const n = typeof item === "number" ? item : Number(String(item).trim());
    if (Number.isInteger(n) && n > 0) {
      ids.push(n);
    }
  }
  return ids;
}

function extractCounterIdsFromCampaign(campaign: DirectCampaignCounterRecord): number[] {
  const seen = new Set<number>();
  const containers: unknown[] = [
    campaign.UnifiedCampaign?.CounterIds,
    campaign.TextCampaign?.CounterIds,
    campaign.DynamicTextCampaign?.CounterIds,
    campaign.SmartCampaign?.CounterIds,
    campaign.CounterIds,
  ];

  for (const container of containers) {
    for (const id of extractItemsArray(container)) {
      seen.add(id);
    }
  }

  return Array.from(seen);
}

interface CounterResolutionSuccess {
  ok: true;
  counter_id: string;
  warnings: string[];
}

interface CounterResolutionFailure {
  ok: false;
  status: number;
  error: unknown;
  found_counters: number[];
  warnings: string[];
}

async function resolvePrimaryCounterFromDirect(opts: {
  campaign_ids?: number[];
  account?: string;
  client_login?: string;
}): Promise<CounterResolutionSuccess | CounterResolutionFailure> {
  const warnings: string[] = [];
  const selectionCriteria: Record<string, unknown> =
    opts.campaign_ids && opts.campaign_ids.length > 0 ? { Ids: opts.campaign_ids } : {};

  let campaignsRes = await fetchDirectPaginated<DirectCampaignCounterRecord>({
    endpoint: "/json/v501/campaigns",
    resultKey: "Campaigns",
    selectionCriteria,
    params: {
      FieldNames: ["Id", "Name", "State"],
      UnifiedCampaignFieldNames: ["CounterIds"],
      TextCampaignFieldNames: ["CounterIds"],
    },
    account: opts.account,
    client_login: opts.client_login,
  });

  if (!campaignsRes.ok && shouldFallbackToV5(campaignsRes.status, campaignsRes.error)) {
    logger.warn("v501 campaigns.get failed during counter resolution; falling back to v5", {
      status: campaignsRes.status,
    });
    warnings.push("v501 campaigns.get rejected combined fields; fell back to /json/v5/campaigns.");
    campaignsRes = await fetchDirectPaginated<DirectCampaignCounterRecord>({
      endpoint: "/json/v5/campaigns",
      resultKey: "Campaigns",
      selectionCriteria,
      params: {
        FieldNames: ["Id", "Name", "State"],
        TextCampaignFieldNames: ["CounterIds"],
      },
      account: opts.account,
      client_login: opts.client_login,
    });
  }

  warnings.push(...campaignsRes.warnings);

  if (!campaignsRes.ok) {
    return {
      ok: false,
      status: campaignsRes.status,
      error: campaignsRes.error,
      found_counters: [],
      warnings,
    };
  }

  const stats = new Map<number, { totalCount: number; activeCount: number }>();
  let campaignsWithCounters = 0;

  for (const camp of campaignsRes.items) {
    const ids = extractCounterIdsFromCampaign(camp);
    if (ids.length === 0) continue;
    campaignsWithCounters++;
    const isActive = camp.State === "ON";
    for (const id of ids) {
      const entry = stats.get(id) ?? { totalCount: 0, activeCount: 0 };
      entry.totalCount++;
      if (isActive) entry.activeCount++;
      stats.set(id, entry);
    }
  }

  const foundCounters = Array.from(stats.keys()).sort((a, b) => a - b);

  if (foundCounters.length === 0) {
    return {
      ok: false,
      status: 404,
      error:
        "Could not resolve counter_id from Direct campaigns: no linked Metrika CounterIds found. Pass counter_id explicitly.",
      found_counters: [],
      warnings,
    };
  }

  if (foundCounters.length === 1) {
    return {
      ok: true,
      counter_id: String(foundCounters[0]),
      warnings,
    };
  }

  const activeCounters = foundCounters.filter((id) => (stats.get(id)?.activeCount ?? 0) > 0);
  if (activeCounters.length === 1) {
    const chosen = activeCounters[0]!;
    const others = foundCounters.filter((id) => id !== chosen);
    warnings.push(
      `Resolved primary Metrika counter ${chosen} from active (ON) Direct campaigns; inactive campaigns also referenced: ${others.join(", ")}.`,
    );
    return {
      ok: true,
      counter_id: String(chosen),
      warnings,
    };
  }

  const ranked = [...foundCounters].sort((a, b) => {
    const sa = stats.get(a)!;
    const sb = stats.get(b)!;
    if (sb.activeCount !== sa.activeCount) return sb.activeCount - sa.activeCount;
    if (sb.totalCount !== sa.totalCount) return sb.totalCount - sa.totalCount;
    return a - b;
  });

  const topId = ranked[0]!;
  const secondId = ranked[1]!;
  const topStats = stats.get(topId)!;
  const secondStats = stats.get(secondId)!;

  if (topStats.totalCount > secondStats.totalCount && topStats.totalCount > campaignsWithCounters / 2) {
    const others = foundCounters.filter((id) => id !== topId);
    warnings.push(
      `Resolved primary Metrika counter ${topId} (used in ${topStats.totalCount}/${campaignsWithCounters} campaigns); other counters found: ${others.join(", ")}.`,
    );
    return {
      ok: true,
      counter_id: String(topId),
      warnings,
    };
  }

  return {
    ok: false,
    status: 400,
    error: `Ambiguous Metrika CounterIds on Direct campaigns; pass counter_id explicitly. Found counters: ${foundCounters.join(", ")}`,
    found_counters: foundCounters,
    warnings,
  };
}

/**
 * Cross-platform Direct <-> Metrika tracking reconciliation tool.
 * Compares daily Direct clicks/conversions against Metrika Direct visits/goals
 * to surface tracking cliffs, counter regressions, and conversion mismatches.
 */
export async function runDirectMetrikaReconcile(
  input: z.input<typeof DirectMetrikaReconcileInputSchema>,
) {
  const parsed = DirectMetrikaReconcileInputSchema.parse(input);

  if (parsed.date_from > parsed.date_to) {
    return jsonTextResult(
      {
        ok: false,
        status: 400,
        error: "date_from must be <= date_to",
      },
      true,
    );
  }

  const directAccount = parsed.direct_account ?? parsed.account;
  const metrikaAccount = parsed.metrika_account ?? parsed.account;
  const warnings: string[] = [];

  logger.debug("Starting Direct <-> Metrika reconciliation", {
    counter_id: parsed.counter_id !== undefined ? String(parsed.counter_id) : "auto",
    date_from: parsed.date_from,
    date_to: parsed.date_to,
    direct_account: directAccount,
    metrika_account: metrikaAccount,
    campaign_ids_count: parsed.campaign_ids?.length ?? 0,
    goal_ids_count: parsed.goal_ids?.length ?? 0,
  });

  try {
    let resolvedCounterId: string;
    let counterResolvedFromDirect = false;

    if (parsed.counter_id !== undefined) {
      resolvedCounterId = String(parsed.counter_id).trim();
    } else {
      const resolution = await resolvePrimaryCounterFromDirect({
        campaign_ids: parsed.campaign_ids,
        account: directAccount,
        client_login: parsed.client_login,
      });
      warnings.push(...resolution.warnings);

      if (!resolution.ok) {
        logger.warn("Failed to resolve Metrika counter_id from Direct campaigns", {
          status: resolution.status,
          found_counters: resolution.found_counters,
        });
        return jsonTextResult(
          {
            ok: false,
            status: resolution.status,
            error: resolution.error,
            found_counters: resolution.found_counters,
            warnings,
          },
          true,
        );
      }

      resolvedCounterId = resolution.counter_id;
      counterResolvedFromDirect = true;
    }

    const [directReportRes, metrikaRes] = await Promise.all([
      runDirectReport({
        report_type: "CAMPAIGN_PERFORMANCE_REPORT",
        date_range_type: "CUSTOM_DATE",
        date_from: parsed.date_from,
        date_to: parsed.date_to,
        field_names: ["Date", "Impressions", "Clicks", "Cost", "Conversions"],
        campaign_ids: parsed.campaign_ids,
        goals: parsed.goal_ids,
        report_prefix: "reconcile",
        account: directAccount,
        client_login: parsed.client_login,
      }),
      fetchMetrikaDirectStats({
        counter_id: resolvedCounterId,
        date_from: parsed.date_from,
        date_to: parsed.date_to,
        slice: "date",
        ...(parsed.goal_ids && parsed.goal_ids.length > 0 ? { goal_ids: parsed.goal_ids } : {}),
        ...(parsed.campaign_ids && parsed.campaign_ids.length > 0
          ? { campaign_filter: parsed.campaign_ids.join(",") }
          : {}),
        account: metrikaAccount,
      }),
    ]);

    if (!directReportRes.ok) {
      if (directReportRes.pending) {
        logger.info("Direct report pending during reconcile", {
          report_name: directReportRes.report_name,
          retry_after_ms: directReportRes.retry_after_ms,
        });
        return jsonTextResult({
          ok: false,
          pending: true,
          report_name: directReportRes.report_name,
          retry_after_ms: directReportRes.retry_after_ms,
          message: directReportRes.message,
        });
      }

      logger.error("Direct report failed during reconcile", {
        status: directReportRes.status,
        error_code: directReportRes.error_code,
        report_name: directReportRes.report_name,
      });
      return jsonTextResult(
        {
          ok: false,
          pending: false,
          status: directReportRes.status,
          ...(directReportRes.error_code !== undefined
            ? { error_code: directReportRes.error_code }
            : {}),
          error: directReportRes.error,
          report_name: directReportRes.report_name,
          warnings,
        },
        true,
      );
    }

    if (!metrikaRes.ok) {
      logger.warn("Metrika report failed during reconcile", {
        counter_id: resolvedCounterId,
        status: metrikaRes.status,
        error: metrikaRes.error,
      });
      return jsonTextResult(
        {
          ok: false,
          status: metrikaRes.status,
          error: metrikaRes.error,
          counter_id: resolvedCounterId,
          warnings,
        },
        true,
      );
    }

    if (metrikaRes.sampled) {
      warnings.push(
        "Metrika response was sampled (sampled=true); visit-to-click ratios may be approximate.",
      );
    }

    const directAgg = aggregateReportRows(directReportRes.rows, {
      group_by: ["Date"],
      goals: parsed.goal_ids,
      currency_units: true,
      sort_by: "date",
      sort_dir: "asc",
      top_n: 0,
    });

    const directDaily: DirectDailyPoint[] = directAgg.rows.map((row) => ({
      date: String(row.Date ?? ""),
      clicks: row.clicks,
      impressions: row.impressions,
      cost: row.cost,
      conversions: row.conversions,
    }));

    const metrikaDaily: MetrikaDailyPoint[] = metrikaRes.rows.map((row) => {
      let goalReaches: number | undefined;
      if (row.goals) {
        goalReaches = Object.values(row.goals).reduce((sum, g) => sum + g.reaches, 0);
      }
      return {
        date: row.key || row.dimension_id || row.dimension_name || "",
        visits: row.visits,
        ...(goalReaches !== undefined ? { goal_reaches: goalReaches } : {}),
      };
    });

    const divergence = detectTrackingDivergence(directDaily, metrikaDaily, {
      dropThresholdPct: parsed.drop_threshold_pct,
      minClicksPerDay: parsed.min_clicks_per_day,
    });

    logger.info("Completed Direct <-> Metrika reconciliation", {
      counter_id: resolvedCounterId,
      counter_resolved_from_direct: counterResolvedFromDirect,
      suspected_break_date: divergence.suspected_break_date ?? "none",
      anomalies: divergence.anomalies.length,
      metrika_sampled: metrikaRes.sampled,
    });

    return jsonTextResult({
      ok: true,
      counter_id: resolvedCounterId,
      counter_resolved_from_direct: counterResolvedFromDirect,
      period: {
        from: parsed.date_from,
        to: parsed.date_to,
      },
      overall: divergence.overall,
      baseline_ratio: divergence.baseline_ratio,
      recent_ratio: divergence.recent_ratio,
      suspected_break_date: divergence.suspected_break_date,
      anomalies: divergence.anomalies,
      daily_comparison: divergence.daily_comparison,
      metrika_sampled: metrikaRes.sampled,
      warnings,
    });
  } catch (e) {
    logger.error("Direct <-> Metrika reconciliation threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
