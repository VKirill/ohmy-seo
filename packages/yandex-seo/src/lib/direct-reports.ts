import { createHash } from "node:crypto";
import { pollReport } from "./api/reports-polling.js";

export type DirectDateRangeType =
  | "TODAY"
  | "YESTERDAY"
  | "LAST_7_DAYS"
  | "LAST_30_DAYS"
  | "CUSTOM_DATE";

export type DirectReportType =
  | "CAMPAIGN_PERFORMANCE_REPORT"
  | "ADGROUP_PERFORMANCE_REPORT"
  | "AD_PERFORMANCE_REPORT"
  | "CRITERIA_PERFORMANCE_REPORT"
  | "SEARCH_QUERY_PERFORMANCE_REPORT"
  | "REACH_AND_FREQUENCY_PERFORMANCE_REPORT"
  | "CUSTOM_REPORT"
  | (string & {});

export interface RunDirectReportOpts {
  report_type: DirectReportType;
  date_range_type: DirectDateRangeType;
  date_from?: string;
  date_to?: string;
  field_names: string[];
  campaign_ids?: number[];
  selection_criteria?: Record<string, unknown>;
  goals?: number[];
  attribution_models?: string[];
  include_vat?: "YES" | "NO";
  include_discount?: "YES" | "NO";
  report_name?: string;
  report_prefix?: string;
  account?: string;
  client_login?: string;
  max_wait_ms?: number;
  processing_mode?: "auto" | "online" | "offline";
  force_recheck?: boolean;
}

export type DirectReportResult =
  | {
      ok: true;
      rows: Array<Record<string, string>>;
      tsv: string;
      report_name: string;
      attempts: number;
      total_wait_ms: number;
    }
  | {
      ok: false;
      pending: true;
      retry_after_ms: number;
      report_name: string;
      attempts: number;
      total_wait_ms: number;
      message: string;
    }
  | {
      ok: false;
      pending: false;
      status: number;
      error_code?: number;
      error: unknown;
      skipped?: boolean;
      report_name: string;
      attempts: number;
      total_wait_ms: number;
    };

export interface GoalMetricEntry {
  conversions: number;
  revenue: number;
}

export interface ParsedGoalMetrics {
  conversions: number;
  revenue: number;
  by_goal: Record<string, GoalMetricEntry>;
}

export interface AggregateFilters {
  zero_conversions_only?: boolean;
  min_impressions?: number;
  min_clicks?: number;
  min_cost?: number;
  min_position?: number;
}

export type AggregateSortBy =
  | "cost"
  | "clicks"
  | "impressions"
  | "conversions"
  | "ctr"
  | "avg_cpc"
  | "cpa"
  | "avg_impression_position"
  | "date";

export interface AggregateReportOpts {
  group_by: string[];
  goals?: number[];
  currency_units?: boolean;
  filters?: AggregateFilters;
  sort_by?: AggregateSortBy;
  sort_dir?: "asc" | "desc";
  top_n?: number;
}

export interface AggregatedMetrics {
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
  avg_click_position: number | null;
  by_goal: Record<string, GoalMetricEntry>;
}

export type AggregatedReportRow = AggregatedMetrics & Record<string, unknown>;

export interface AggregatedReportResult {
  summary: AggregatedMetrics;
  rows: AggregatedReportRow[];
  total_rows: number;
  returned_rows: number;
  truncated_count: number;
}

type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const MICROS_PER_UNIT = 1_000_000;
const DEFAULT_TOP_N = 30;
const MAX_TOP_N = 500;
const DEFAULT_RETRY_AFTER_MS = 10_000;
const CONVERSIONS_GOAL_RE = /^Conversions_(\d+)(?:_(.+))?$/;
const REVENUE_GOAL_RE = /^Revenue_(\d+)(?:_(.+))?$/;

function getMinLogPriority(): number {
  const raw = (process.env.LOG_LEVEL ?? "").trim().toLowerCase();
  if (raw === "silent" || raw === "off" || raw === "none") return Number.POSITIVE_INFINITY;
  if (raw in LOG_PRIORITY) return LOG_PRIORITY[raw as LogLevel];
  const debug = (process.env.DEBUG ?? "").trim().toLowerCase();
  if (debug === "1" || debug === "true" || debug.includes("direct-reports") || debug === "*") {
    return LOG_PRIORITY.debug;
  }
  return LOG_PRIORITY.warn;
}

function logDiag(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  if (LOG_PRIORITY[level] < getMinLogPriority()) return;
  const suffix = meta ? ` ${JSON.stringify(meta)}` : "";
  process.stderr.write(`[direct-reports] ${level.toUpperCase()} ${message}${suffix}\n`);
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sortJsonValue(item)));
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = sortJsonValue(val);
      }
    }
    return sorted;
  }
  return value;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Deterministic Reports v5 `ReportName` so repeated calls reuse Direct's
 * queued/cached report instead of spawning duplicates or triggering error 56.
 * Uses Moscow time (UTC+3): hourly bucket for `TODAY`, daily bucket otherwise.
 */
export function buildStableReportName(
  prefix: string,
  params: Record<string, unknown>,
  clientLogin?: string,
  now = new Date(),
): string {
  const moscow = new Date(now.getTime() + 3 * 3600_000).toISOString();
  const bucket = params.DateRangeType === "TODAY" ? moscow.slice(0, 13) : moscow.slice(0, 10);
  const canonicalPayload = sortJsonValue({
    params,
    clientLogin: clientLogin ?? null,
    bucket,
  });
  const hash = createHash("sha256").update(JSON.stringify(canonicalPayload)).digest("hex").slice(0, 16);
  return `${prefix}-${hash}`;
}

/**
 * Build a Yandex Direct Reports v5 request body and poll until completion,
 * pending timeout, or failure. Never collapses pending or failed responses into empty rows.
 */
export async function runDirectReport(opts: RunDirectReportOpts): Promise<DirectReportResult> {
  const selectionCriteria: Record<string, unknown> = opts.selection_criteria
    ? { ...opts.selection_criteria }
    : {};

  if (opts.date_range_type === "CUSTOM_DATE") {
    if (opts.date_from) selectionCriteria.DateFrom = opts.date_from;
    if (opts.date_to) selectionCriteria.DateTo = opts.date_to;

    if (!selectionCriteria.DateFrom || !selectionCriteria.DateTo) {
      return {
        ok: false,
        pending: false,
        status: 400,
        error: "date_from and date_to are required when date_range_type is CUSTOM_DATE",
        report_name: opts.report_name ?? "",
        attempts: 0,
        total_wait_ms: 0,
      };
    }
  }

  if (opts.campaign_ids && opts.campaign_ids.length > 0) {
    const existingFilter = Array.isArray(selectionCriteria.Filter)
      ? [...(selectionCriteria.Filter as unknown[])]
      : [];
    existingFilter.push({
      Field: "CampaignId",
      Operator: "IN",
      Values: opts.campaign_ids.map(String),
    });
    selectionCriteria.Filter = existingFilter;
  }

  const params: Record<string, unknown> = {
    SelectionCriteria: selectionCriteria,
    FieldNames: opts.field_names,
    ReportType: opts.report_type,
    DateRangeType: opts.date_range_type,
    Format: "TSV",
    IncludeVAT: opts.include_vat ?? "YES",
    IncludeDiscount: opts.include_discount ?? "NO",
  };

  if (opts.goals && opts.goals.length > 0) {
    params.Goals = opts.goals;
  }
  if (opts.attribution_models && opts.attribution_models.length > 0) {
    params.AttributionModels = opts.attribution_models;
  }

  const reportName =
    opts.report_name ?? buildStableReportName(opts.report_prefix ?? "report", params, opts.client_login);
  params.ReportName = reportName;

  logDiag("debug", "requesting report", {
    report_type: opts.report_type,
    date_range_type: opts.date_range_type,
    report_name: reportName,
    campaign_count: opts.campaign_ids?.length ?? 0,
    goals_count: opts.goals?.length ?? 0,
  });

  const result = await pollReport({
    body: { params },
    accountLabel: opts.account,
    clientLogin: opts.client_login,
    ...(opts.max_wait_ms !== undefined ? { maxWaitMs: opts.max_wait_ms } : {}),
    ...(opts.processing_mode !== undefined ? { processingMode: opts.processing_mode } : {}),
    ...(opts.force_recheck !== undefined ? { forceRecheck: opts.force_recheck } : {}),
  });

  if (result.ok) {
    const rows = result.rows ?? [];
    logDiag("debug", "report ready", {
      report_name: result.report_name ?? reportName,
      attempts: result.attempts,
      total_wait_ms: result.total_wait_ms,
      row_count: rows.length,
    });
    return {
      ok: true,
      rows,
      tsv: result.tsv ?? "",
      report_name: result.report_name ?? reportName,
      attempts: result.attempts,
      total_wait_ms: result.total_wait_ms,
    };
  }

  if (result.pending) {
    logDiag("info", "report pending", {
      report_name: result.report_name ?? reportName,
      retry_after_ms: result.retry_after_ms ?? DEFAULT_RETRY_AFTER_MS,
      attempts: result.attempts,
      total_wait_ms: result.total_wait_ms,
    });
    return {
      ok: false,
      pending: true,
      retry_after_ms: result.retry_after_ms ?? DEFAULT_RETRY_AFTER_MS,
      report_name: result.report_name ?? reportName,
      attempts: result.attempts,
      total_wait_ms: result.total_wait_ms,
      message: "Report is still being built. Repeat the call with the same report_name after retry_after_ms.",
    };
  }

  logDiag("warn", "report failed", {
    report_name: result.report_name ?? reportName,
    status: result.status,
    error_code: result.error_code,
    skipped: result.skipped,
    attempts: result.attempts,
    total_wait_ms: result.total_wait_ms,
  });

  return {
    ok: false,
    pending: false,
    status: result.status,
    ...(result.error_code !== undefined ? { error_code: result.error_code } : {}),
    error: result.error,
    ...(result.skipped !== undefined ? { skipped: result.skipped } : {}),
    report_name: result.report_name ?? reportName,
    attempts: result.attempts,
    total_wait_ms: result.total_wait_ms,
  };
}

/** Parse a Direct TSV numeric string, treating missing / "--" / non-finite values as 0. */
export function parseNumber(val: string | undefined): number {
  if (val === undefined) return 0;
  const trimmed = val.trim();
  if (trimmed === "" || trimmed === "--") return 0;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Extract total and per-goal conversions & revenue from a Reports v5 TSV row.
 * Supports suffixed columns (`Conversions_<goalId>_<model>`, `Conversions_<goalId>`,
 * `Revenue_<goalId>_<model>`, `Revenue_<goalId>`) as well as base `Conversions` / `Revenue`.
 */
export function parseGoalMetrics(row: Record<string, string>, goals?: number[]): ParsedGoalMetrics {
  const allowedGoals = goals && goals.length > 0 ? new Set(goals.map(String)) : undefined;
  const byGoal: Record<string, GoalMetricEntry> = {};
  const conversionExactSeen = new Set<string>();
  const revenueExactSeen = new Set<string>();
  const conversionSeen = new Set<string>();
  const revenueSeen = new Set<string>();

  if (allowedGoals) {
    for (const goalId of allowedGoals) {
      byGoal[goalId] = { conversions: 0, revenue: 0 };
    }
  }

  for (const key of Object.keys(row)) {
    const convMatch = CONVERSIONS_GOAL_RE.exec(key);
    if (convMatch) {
      const goalId = convMatch[1]!;
      const isExact = convMatch[2] === undefined;
      if (!allowedGoals || allowedGoals.has(goalId)) {
        if (!byGoal[goalId]) byGoal[goalId] = { conversions: 0, revenue: 0 };
        if (isExact || (!conversionSeen.has(goalId) && !conversionExactSeen.has(goalId))) {
          byGoal[goalId].conversions = parseNumber(row[key]);
          conversionSeen.add(goalId);
          if (isExact) conversionExactSeen.add(goalId);
        }
      }
      continue;
    }

    const revMatch = REVENUE_GOAL_RE.exec(key);
    if (revMatch) {
      const goalId = revMatch[1]!;
      const isExact = revMatch[2] === undefined;
      if (!allowedGoals || allowedGoals.has(goalId)) {
        if (!byGoal[goalId]) byGoal[goalId] = { conversions: 0, revenue: 0 };
        if (isExact || (!revenueSeen.has(goalId) && !revenueExactSeen.has(goalId))) {
          byGoal[goalId].revenue = parseNumber(row[key]);
          revenueSeen.add(goalId);
          if (isExact) revenueExactSeen.add(goalId);
        }
      }
    }
  }

  const hasBaseConversions = Object.prototype.hasOwnProperty.call(row, "Conversions");
  const hasBaseRevenue = Object.prototype.hasOwnProperty.call(row, "Revenue");

  let conversions = 0;
  if (hasBaseConversions) {
    conversions = parseNumber(row.Conversions);
  } else {
    for (const entry of Object.values(byGoal)) {
      conversions += entry.conversions;
    }
  }

  let revenue = 0;
  if (hasBaseRevenue) {
    revenue = parseNumber(row.Revenue);
  } else {
    for (const entry of Object.values(byGoal)) {
      revenue += entry.revenue;
    }
  }

  return {
    conversions,
    revenue,
    by_goal: byGoal,
  };
}

interface MetricAccumulator {
  dimensions: Record<string, string>;
  impressions: number;
  clicks: number;
  rawCost: number;
  conversions: number;
  rawRevenue: number;
  weightedImpPos: number;
  impWithPos: number;
  weightedClkPos: number;
  clkWithPos: number;
  byGoal: Record<string, { conversions: number; rawRevenue: number }>;
}

function createAccumulator(dimensions: Record<string, string>, goals?: number[]): MetricAccumulator {
  const byGoal: Record<string, { conversions: number; rawRevenue: number }> = {};
  if (goals && goals.length > 0) {
    for (const goalId of goals) {
      byGoal[String(goalId)] = { conversions: 0, rawRevenue: 0 };
    }
  }
  return {
    dimensions,
    impressions: 0,
    clicks: 0,
    rawCost: 0,
    conversions: 0,
    rawRevenue: 0,
    weightedImpPos: 0,
    impWithPos: 0,
    weightedClkPos: 0,
    clkWithPos: 0,
    byGoal,
  };
}

function mergeAccumulator(target: MetricAccumulator, source: MetricAccumulator): void {
  target.impressions += source.impressions;
  target.clicks += source.clicks;
  target.rawCost += source.rawCost;
  target.conversions += source.conversions;
  target.rawRevenue += source.rawRevenue;
  target.weightedImpPos += source.weightedImpPos;
  target.impWithPos += source.impWithPos;
  target.weightedClkPos += source.weightedClkPos;
  target.clkWithPos += source.clkWithPos;
  for (const [goalId, entry] of Object.entries(source.byGoal)) {
    if (!target.byGoal[goalId]) {
      target.byGoal[goalId] = { conversions: 0, rawRevenue: 0 };
    }
    target.byGoal[goalId].conversions += entry.conversions;
    target.byGoal[goalId].rawRevenue += entry.rawRevenue;
  }
}

function materializeMetrics(acc: MetricAccumulator, moneyDivisor: number): AggregatedMetrics {
  const cost = roundTo(acc.rawCost / moneyDivisor, 6);
  const revenue = roundTo(acc.rawRevenue / moneyDivisor, 6);
  const byGoal: Record<string, GoalMetricEntry> = {};
  for (const [goalId, entry] of Object.entries(acc.byGoal)) {
    byGoal[goalId] = {
      conversions: entry.conversions,
      revenue: roundTo(entry.rawRevenue / moneyDivisor, 6),
    };
  }

  return {
    impressions: acc.impressions,
    clicks: acc.clicks,
    cost,
    conversions: acc.conversions,
    revenue,
    ctr: acc.impressions > 0 ? roundTo((acc.clicks / acc.impressions) * 100, 4) : 0,
    avg_cpc: acc.clicks > 0 ? roundTo(cost / acc.clicks, 4) : 0,
    conversion_rate: acc.clicks > 0 ? roundTo((acc.conversions / acc.clicks) * 100, 4) : 0,
    cpa: acc.conversions > 0 ? roundTo(cost / acc.conversions, 4) : null,
    avg_impression_position:
      acc.impWithPos > 0 ? roundTo(acc.weightedImpPos / acc.impWithPos, 4) : null,
    avg_click_position:
      acc.clkWithPos > 0 ? roundTo(acc.weightedClkPos / acc.clkWithPos, 4) : null,
    by_goal: byGoal,
  };
}

function matchesFilters(metrics: AggregatedMetrics, filters?: AggregateFilters): boolean {
  if (!filters) return true;
  if (filters.zero_conversions_only && metrics.conversions !== 0) return false;
  if (filters.min_impressions !== undefined && metrics.impressions < filters.min_impressions) {
    return false;
  }
  if (filters.min_clicks !== undefined && metrics.clicks < filters.min_clicks) return false;
  if (filters.min_cost !== undefined && metrics.cost < filters.min_cost) return false;
  if (
    filters.min_position !== undefined &&
    (metrics.avg_impression_position === null || metrics.avg_impression_position < filters.min_position)
  ) {
    return false;
  }
  return true;
}

function compareRows(
  a: AggregatedReportRow,
  b: AggregatedReportRow,
  sortBy: AggregateSortBy,
  sortDir: "asc" | "desc",
): number {
  const dir = sortDir === "asc" ? 1 : -1;

  if (sortBy === "date") {
    const aDate = String(a.Date ?? a.date ?? "");
    const bDate = String(b.Date ?? b.date ?? "");
    return aDate.localeCompare(bDate) * dir;
  }

  const aVal = a[sortBy] as number | null | undefined;
  const bVal = b[sortBy] as number | null | undefined;

  if ((aVal === null || aVal === undefined) && (bVal === null || bVal === undefined)) return 0;
  if (aVal === null || aVal === undefined) return 1;
  if (bVal === null || bVal === undefined) return -1;
  return (aVal - bVal) * dir;
}

/**
 * Group, aggregate, filter, sort, and slice Direct report rows server-side.
 * `summary` is always computed over the full filtered set before `top_n` slicing.
 */
export function aggregateReportRows(
  rows: Array<Record<string, string>>,
  opts: AggregateReportOpts,
): AggregatedReportResult {
  const moneyDivisor = opts.currency_units === false ? 1 : MICROS_PER_UNIT;
  const groups = new Map<string, MetricAccumulator>();

  for (const row of rows) {
    const keyParts = opts.group_by.map((field) => row[field] ?? "");
    const groupKey = JSON.stringify(keyParts);

    let acc = groups.get(groupKey);
    if (!acc) {
      const dimensions: Record<string, string> = {};
      for (let i = 0; i < opts.group_by.length; i++) {
        dimensions[opts.group_by[i]!] = keyParts[i]!;
      }
      acc = createAccumulator(dimensions, opts.goals);
      groups.set(groupKey, acc);
    }

    const impressions = parseNumber(row.Impressions);
    const clicks = parseNumber(row.Clicks);
    const rawCost = parseNumber(row.Cost);
    const impPos = parseNumber(row.AvgImpressionPosition);
    const clkPos = parseNumber(row.AvgClickPosition);
    const goalMetrics = parseGoalMetrics(row, opts.goals);

    acc.impressions += impressions;
    acc.clicks += clicks;
    acc.rawCost += rawCost;
    acc.conversions += goalMetrics.conversions;
    acc.rawRevenue += goalMetrics.revenue;

    if (impPos > 0 && impressions > 0) {
      acc.weightedImpPos += impPos * impressions;
      acc.impWithPos += impressions;
    }
    if (clkPos > 0 && clicks > 0) {
      acc.weightedClkPos += clkPos * clicks;
      acc.clkWithPos += clicks;
    }

    for (const [goalId, entry] of Object.entries(goalMetrics.by_goal)) {
      if (!acc.byGoal[goalId]) {
        acc.byGoal[goalId] = { conversions: 0, rawRevenue: 0 };
      }
      acc.byGoal[goalId].conversions += entry.conversions;
      acc.byGoal[goalId].rawRevenue += entry.revenue;
    }
  }

  const summaryAcc = createAccumulator({}, opts.goals);
  const filteredRows: AggregatedReportRow[] = [];

  for (const acc of groups.values()) {
    const metrics = materializeMetrics(acc, moneyDivisor);
    if (!matchesFilters(metrics, opts.filters)) continue;

    mergeAccumulator(summaryAcc, acc);
    filteredRows.push({
      ...acc.dimensions,
      ...metrics,
    });
  }

  const sortBy: AggregateSortBy = opts.sort_by ?? "cost";
  const sortDir: "asc" | "desc" = opts.sort_dir ?? (sortBy === "date" ? "asc" : "desc");
  filteredRows.sort((a, b) => compareRows(a, b, sortBy, sortDir));

  const isUnbounded = opts.top_n === 0 || opts.top_n === Infinity;
  const limit = isUnbounded
    ? filteredRows.length
    : Math.min(Math.max(1, Math.floor(opts.top_n ?? DEFAULT_TOP_N)), MAX_TOP_N);

  const slicedRows = filteredRows.slice(0, limit);
  const totalRows = filteredRows.length;
  const returnedRows = slicedRows.length;
  const truncatedCount = totalRows - returnedRows;

  logDiag("debug", "aggregated report rows", {
    input_rows: rows.length,
    total_rows: totalRows,
    returned_rows: returnedRows,
    truncated_count: truncatedCount,
  });

  return {
    summary: materializeMetrics(summaryAcc, moneyDivisor),
    rows: slicedRows,
    total_rows: totalRows,
    returned_rows: returnedRows,
    truncated_count: truncatedCount,
  };
}
