import { sanitizeForOutput } from "@ohmy-seo/mcp-core/errors";
import { executeApiCall } from "./api-gateway.js";

// ---------------------------------------------------------------------------
// Level-gated stderr logger (never console.log, never tokens or raw bodies)
// ---------------------------------------------------------------------------

type LogLevel = "error" | "warn" | "info" | "debug";

const LOG_PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

function resolveLogThreshold(): number {
  const rawLevel = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (rawLevel) {
    if (rawLevel === "silent" || rawLevel === "none" || rawLevel === "off") return -1;
    if (rawLevel === "trace") return LOG_PRIORITY.debug;
    if (rawLevel in LOG_PRIORITY) return LOG_PRIORITY[rawLevel as LogLevel];
  }

  const debugEnv = process.env.DEBUG?.trim().toLowerCase();
  if (debugEnv && debugEnv !== "0" && debugEnv !== "false") {
    if (debugEnv === "*" || debugEnv === "true" || debugEnv === "1" || debugEnv.includes("metrika")) {
      return LOG_PRIORITY.debug;
    }
  }

  return LOG_PRIORITY.warn;
}

function logMetrika(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  if (LOG_PRIORITY[level] > resolveLogThreshold()) return;
  const safeMsg = sanitizeForOutput(message);
  let suffix = "";
  if (meta) {
    const parts = Object.entries(meta)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${sanitizeForOutput(String(v))}`);
    if (parts.length > 0) suffix = ` ${parts.join(" ")}`;
  }
  process.stderr.write(`[metrika-analytics] [${level}] ${safeMsg}${suffix}\n`);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeCounterId(counterId: string | number): string {
  return String(counterId).trim();
}

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function extractMetrikaError(body: unknown, status: number): string {
  if (typeof body === "string") {
    const trimmed = sanitizeForOutput(body).trim();
    return trimmed ? trimmed.slice(0, 300) : `HTTP ${status}`;
  }
  if (body && typeof body === "object") {
    const obj = body as Record<string, unknown>;
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const msgs = obj.errors
        .map((e) => {
          if (!e || typeof e !== "object") return "";
          const errObj = e as Record<string, unknown>;
          const msg = typeof errObj.message === "string" ? errObj.message : "";
          const type = typeof errObj.error_type === "string" ? errObj.error_type : "";
          return msg && type ? `${type}: ${msg}` : msg || type;
        })
        .filter(Boolean);
      if (msgs.length > 0) {
        return sanitizeForOutput(msgs.join("; ")).slice(0, 300);
      }
    }
    if (typeof obj.message === "string" && obj.message.trim()) {
      return sanitizeForOutput(obj.message.trim()).slice(0, 300);
    }
  }
  return `HTTP ${status}`;
}

// ---------------------------------------------------------------------------
// 1. fetchMetrikaGoals
// ---------------------------------------------------------------------------

export interface FetchMetrikaGoalsOpts {
  counter_id: string | number;
  account?: string;
  force_refresh?: boolean;
  query?: string;
}

export interface NormalizedMetrikaGoal {
  id: number;
  name: string;
  type: string;
  is_retargeting: boolean;
  default_price: number | null;
  conditions_summary: string | null;
}

export type FetchMetrikaGoalsResult =
  | {
      ok: true;
      counter_id: string;
      total_goals: number;
      goals: NormalizedMetrikaGoal[];
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

function formatConditionsArray(conditions: unknown[]): string | null {
  const parts = conditions
    .map((c) => {
      if (!c || typeof c !== "object") return "";
      const cond = c as Record<string, unknown>;
      const type = typeof cond.type === "string" ? cond.type.trim() : "";
      const url = typeof cond.url === "string" ? cond.url.trim() : "";
      if (type && url) return `${type}: ${url}`;
      return type || url;
    })
    .filter(Boolean);
  return parts.length > 0 ? parts.join("; ") : null;
}

function summarizeGoalConditions(raw: Record<string, unknown>): string | null {
  if (Array.isArray(raw.conditions) && raw.conditions.length > 0) {
    return formatConditionsArray(raw.conditions);
  }
  if (Array.isArray(raw.steps) && raw.steps.length > 0) {
    const stepSummaries = raw.steps
      .map((s, idx) => {
        if (!s || typeof s !== "object") return "";
        const step = s as Record<string, unknown>;
        if (typeof step.name === "string" && step.name.trim()) return step.name.trim();
        if (Array.isArray(step.conditions) && step.conditions.length > 0) {
          return formatConditionsArray(step.conditions) ?? `step ${idx + 1}`;
        }
        return `step ${idx + 1}`;
      })
      .filter(Boolean);
    return stepSummaries.length > 0
      ? `steps(${raw.steps.length}): ${stepSummaries.join(" -> ")}`
      : null;
  }
  if (typeof raw.depth === "number" && Number.isFinite(raw.depth)) {
    return `depth >= ${raw.depth}`;
  }
  if (typeof raw.expression === "string" && raw.expression.trim()) {
    return raw.expression.trim();
  }
  return null;
}

function normalizeGoal(raw: unknown): NormalizedMetrikaGoal | null {
  if (!raw || typeof raw !== "object") return null;
  const g = raw as Record<string, unknown>;
  const id = Number(g.id);
  if (!Number.isFinite(id)) return null;

  return {
    id,
    name: typeof g.name === "string" ? g.name : "",
    type: typeof g.type === "string" ? g.type : "unknown",
    is_retargeting: Boolean(g.is_retargeting),
    default_price:
      typeof g.default_price === "number" && Number.isFinite(g.default_price)
        ? g.default_price
        : null,
    conditions_summary: summarizeGoalConditions(g),
  };
}

/**
 * Fetches and normalizes Yandex Metrika goals for a counter via Management v1.
 */
export async function fetchMetrikaGoals(
  opts: FetchMetrikaGoalsOpts,
): Promise<FetchMetrikaGoalsResult> {
  const counterId = normalizeCounterId(opts.counter_id);
  if (!counterId) {
    return { ok: false, status: 400, error: "counter_id is required" };
  }

  logMetrika("debug", "Fetching Metrika goals", {
    counter_id: counterId,
    account: opts.account,
    has_query: Boolean(opts.query?.trim()),
  });

  const res = await executeApiCall({
    apiName: "metrika",
    endpoint: `/management/v1/counter/${encodeURIComponent(counterId)}/goals`,
    method: "GET",
    account: opts.account,
    force_refresh: opts.force_refresh,
  });

  if (!res.ok) {
    const error = extractMetrikaError(res.body, res.status);
    logMetrika("warn", "Failed to fetch Metrika goals", {
      counter_id: counterId,
      status: res.status,
      error,
    });
    return { ok: false, status: res.status, error };
  }

  const data = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
  const rawGoals = Array.isArray(data.goals) ? data.goals : [];
  const normalized = rawGoals
    .map(normalizeGoal)
    .filter((g): g is NormalizedMetrikaGoal => g !== null);

  const q = opts.query?.trim().toLowerCase();
  const filtered = q
    ? normalized.filter(
        (g) => g.name.toLowerCase().includes(q) || g.type.toLowerCase().includes(q),
      )
    : normalized;

  logMetrika("info", "Fetched Metrika goals", {
    counter_id: counterId,
    total_goals: normalized.length,
    returned_goals: filtered.length,
  });

  return {
    ok: true,
    counter_id: counterId,
    total_goals: normalized.length,
    goals: filtered,
  };
}

// ---------------------------------------------------------------------------
// 2. fetchMetrikaDirectStats
// ---------------------------------------------------------------------------

export type MetrikaSlice =
  | "date"
  | "campaign"
  | "landing_page"
  | "device"
  | "geo"
  | "goal";

export interface FetchMetrikaDirectStatsOpts {
  counter_id: string | number;
  date_from: string;
  date_to: string;
  slice: MetrikaSlice;
  goal_ids?: number[];
  campaign_filter?: string;
  top_n?: number;
  account?: string;
  force_refresh?: boolean;
}

export interface MetrikaGoalMetricValues {
  reaches: number;
  conversion_rate: number;
}

export interface MetrikaMetricsSummary {
  visits: number;
  users: number;
  bounce_rate: number;
  page_depth: number;
  avg_visit_duration_sec: number;
  goals?: Record<string, MetrikaGoalMetricValues>;
}

export interface MetrikaDirectStatsRow extends MetrikaMetricsSummary {
  key: string;
  dimension_id: string | null;
  dimension_name: string | null;
}

export interface MetrikaQueryMeta {
  dimensions: string;
  metrics: string;
  filters: string;
  sort: string;
  limit: number;
  accuracy: "full";
  goal_ids: number[];
  sample_share: number | null;
  data_lag: number | null;
}

export type FetchMetrikaDirectStatsResult =
  | {
      ok: true;
      counter_id: string;
      slice: MetrikaSlice;
      period: { from: string; to: string };
      sampled: boolean;
      total_rows: number;
      returned_rows: number;
      summary: MetrikaMetricsSummary;
      rows: MetrikaDirectStatsRow[];
      query_meta: MetrikaQueryMeta;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

const SLICE_DIMENSION_MAP: Record<MetrikaSlice, string> = {
  date: "ym:s:date",
  campaign: "ym:s:lastsignDirectClickOrder",
  landing_page: "ym:s:startURL",
  device: "ym:s:deviceCategory",
  geo: "ym:s:regionCity",
  goal: "ym:s:goal",
};

const SLICE_SORT_MAP: Record<MetrikaSlice, string> = {
  date: "ym:s:date",
  campaign: "-ym:s:visits",
  landing_page: "-ym:s:visits",
  device: "-ym:s:visits",
  geo: "-ym:s:visits",
  goal: "-ym:s:visits",
};

const BASE_STAT_METRICS = [
  "ym:s:visits",
  "ym:s:users",
  "ym:s:bounceRate",
  "ym:s:pageDepth",
  "ym:s:avgVisitDurationSeconds",
] as const;

function buildDirectFilter(campaignFilter?: string): string {
  const base = "ym:s:lastsignTrafficSource=='ad'";
  if (!campaignFilter) return base;

  const ids = campaignFilter
    .split(/[\s,]+/)
    .map((part) => part.trim().replace(/^['"]+|['"]+$/g, ""))
    .map((part) => part.replace(/[^A-Za-z0-9_-]/g, ""))
    .filter(Boolean);

  if (ids.length === 0) return base;
  const quoted = ids.map((id) => `'${id}'`).join(",");
  return `${base} AND ym:s:lastsignDirectClickOrder=.(${quoted})`;
}

function buildMetricsList(goalIds: number[]): string {
  const goalMetrics = goalIds.flatMap((id) => [
    `ym:s:goal${id}reaches`,
    `ym:s:goal${id}conversionRate`,
  ]);
  return [...BASE_STAT_METRICS, ...goalMetrics].join(",");
}

function toFiniteNumber(val: unknown): number {
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : 0;
}

function parseMetricsArray(values: unknown, goalIds: number[]): MetrikaMetricsSummary {
  const arr = Array.isArray(values) ? values : [];
  const summary: MetrikaMetricsSummary = {
    visits: roundTo(toFiniteNumber(arr[0]), 0),
    users: roundTo(toFiniteNumber(arr[1]), 0),
    bounce_rate: roundTo(toFiniteNumber(arr[2]), 2),
    page_depth: roundTo(toFiniteNumber(arr[3]), 2),
    avg_visit_duration_sec: roundTo(toFiniteNumber(arr[4]), 1),
  };

  if (goalIds.length > 0) {
    const goals: Record<string, MetrikaGoalMetricValues> = {};
    for (let i = 0; i < goalIds.length; i++) {
      const reachesIdx = BASE_STAT_METRICS.length + i * 2;
      const crIdx = reachesIdx + 1;
      goals[String(goalIds[i])] = {
        reaches: roundTo(toFiniteNumber(arr[reachesIdx]), 0),
        conversion_rate: roundTo(toFiniteNumber(arr[crIdx]), 2),
      };
    }
    summary.goals = goals;
  }

  return summary;
}

function parseStatRow(rawRow: unknown, goalIds: number[]): MetrikaDirectStatsRow | null {
  if (!rawRow || typeof rawRow !== "object") return null;
  const row = rawRow as Record<string, unknown>;
  const dims = Array.isArray(row.dimensions) ? row.dimensions : [];
  const firstDim =
    dims[0] && typeof dims[0] === "object" ? (dims[0] as Record<string, unknown>) : undefined;

  const dimensionId =
    firstDim?.id !== undefined && firstDim?.id !== null ? String(firstDim.id) : null;
  const dimensionName =
    typeof firstDim?.name === "string"
      ? firstDim.name
      : dimensionId;
  const key = dimensionId ?? dimensionName ?? "";

  const metrics = parseMetricsArray(row.metrics, goalIds);
  return {
    key,
    dimension_id: dimensionId,
    dimension_name: dimensionName,
    ...metrics,
  };
}

/**
 * Queries Yandex Metrika Stat v1 (`/stat/v1/data`) filtered to Yandex Direct traffic
 * across one of six analytical slices (`date`, `campaign`, `landing_page`, `device`, `geo`, `goal`).
 */
export async function fetchMetrikaDirectStats(
  opts: FetchMetrikaDirectStatsOpts,
): Promise<FetchMetrikaDirectStatsResult> {
  const counterId = normalizeCounterId(opts.counter_id);
  if (!counterId) {
    return { ok: false, status: 400, error: "counter_id is required" };
  }
  if (!DATE_RE.test(opts.date_from) || !DATE_RE.test(opts.date_to)) {
    return { ok: false, status: 400, error: "date_from and date_to must use YYYY-MM-DD format" };
  }
  if (opts.date_from > opts.date_to) {
    return { ok: false, status: 400, error: "date_from must be <= date_to" };
  }

  const goalIds = Array.from(
    new Set((opts.goal_ids ?? []).filter((id) => Number.isInteger(id) && id > 0)),
  );
  const maxLimit = opts.slice === "date" ? 500 : 200;
  const defaultLimit = opts.slice === "date" ? 500 : 30;
  const requestedLimit =
    opts.top_n !== undefined && Number.isFinite(opts.top_n) ? opts.top_n : defaultLimit;
  const limit = Math.min(Math.max(1, Math.floor(requestedLimit)), maxLimit);

  const dimensions = SLICE_DIMENSION_MAP[opts.slice];
  const sort = SLICE_SORT_MAP[opts.slice];
  const filters = buildDirectFilter(opts.campaign_filter);
  const metrics = buildMetricsList(goalIds);

  const params: Record<string, unknown> = {
    ids: counterId,
    date1: opts.date_from,
    date2: opts.date_to,
    accuracy: "full",
    filters,
    dimensions,
    metrics,
    sort,
    limit,
  };

  logMetrika("debug", "Querying Metrika Stat v1", {
    counter_id: counterId,
    slice: opts.slice,
    date1: opts.date_from,
    date2: opts.date_to,
    limit,
    goals: goalIds.length,
  });

  const res = await executeApiCall({
    apiName: "metrika",
    endpoint: "/stat/v1/data",
    method: "GET",
    params,
    account: opts.account,
    force_refresh: opts.force_refresh,
  });

  if (!res.ok) {
    const error = extractMetrikaError(res.body, res.status);
    logMetrika("warn", "Failed to fetch Metrika Direct stats", {
      counter_id: counterId,
      slice: opts.slice,
      status: res.status,
      error,
    });
    return { ok: false, status: res.status, error };
  }

  const raw = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
  const rawRows = Array.isArray(raw.data) ? raw.data : [];
  const rows = rawRows
    .map((r) => parseStatRow(r, goalIds))
    .filter((r): r is MetrikaDirectStatsRow => r !== null);

  if (opts.slice === "date") {
    rows.sort((a, b) => a.key.localeCompare(b.key));
  }

  const sampled = Boolean(raw.sampled);
  const totalRows =
    typeof raw.total_rows === "number" && Number.isFinite(raw.total_rows)
      ? raw.total_rows
      : rows.length;
  const sampleShare =
    typeof raw.sample_share === "number" && Number.isFinite(raw.sample_share)
      ? raw.sample_share
      : null;
  const dataLag =
    typeof raw.data_lag === "number" && Number.isFinite(raw.data_lag) ? raw.data_lag : null;

  const summary = parseMetricsArray(raw.totals, goalIds);

  logMetrika("info", "Fetched Metrika Direct stats", {
    counter_id: counterId,
    slice: opts.slice,
    returned_rows: rows.length,
    total_rows: totalRows,
    sampled,
  });

  return {
    ok: true,
    counter_id: counterId,
    slice: opts.slice,
    period: { from: opts.date_from, to: opts.date_to },
    sampled,
    total_rows: totalRows,
    returned_rows: rows.length,
    summary,
    rows,
    query_meta: {
      dimensions,
      metrics,
      filters,
      sort,
      limit,
      accuracy: "full",
      goal_ids: goalIds,
      sample_share: sampleShare,
      data_lag: dataLag,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. detectTrackingDivergence
// ---------------------------------------------------------------------------

export interface DirectDailyPoint {
  date: string;
  clicks: number;
  impressions?: number;
  cost?: number;
  conversions?: number;
}

export interface MetrikaDailyPoint {
  date: string;
  visits: number;
  goal_reaches?: number;
}

export interface DivergenceOpts {
  minClicksPerDay?: number;
  dropThresholdPct?: number;
}

export interface DivergenceAnomaly {
  severity: "high" | "medium" | "info";
  code: string;
  date?: string;
  message: string;
}

export interface DailyTrackingComparison {
  date: string;
  direct_clicks: number;
  direct_impressions?: number;
  direct_cost?: number;
  direct_conversions: number;
  metrika_visits: number;
  metrika_goal_reaches: number;
  visit_to_click_ratio: number | null;
}

export interface TrackingDivergenceResult {
  overall: {
    direct_clicks: number;
    metrika_visits: number;
    visit_to_click_ratio: number | null;
    direct_conversions: number;
    metrika_goal_reaches: number;
  };
  baseline_ratio: number | null;
  recent_ratio: number | null;
  suspected_break_date: string | null;
  anomalies: DivergenceAnomaly[];
  daily_comparison: DailyTrackingComparison[];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function sumAbsDeviation(values: number[], center: number): number {
  let total = 0;
  for (const v of values) total += Math.abs(v - center);
  return total;
}

interface BreakCandidate {
  index: number;
  baselineRatio: number;
  recentRatio: number;
  dropPct: number;
}

/**
 * Finds the exact step-change split index `k` minimizing sum of absolute deviations
 * across `before = [0..k-1]` and `after = [k..n-1]` where `after` exhibits a
 * sustained drop of at least `dropThresholdPct` relative to `before`.
 */
function findSustainedBreak(
  activeDays: Array<DailyTrackingComparison & { visit_to_click_ratio: number }>,
  dropThresholdPct: number,
): BreakCandidate | null {
  const n = activeDays.length;
  // Require at least 2 baseline days and 2 post-break days to distinguish a cliff from single-day noise.
  if (n < 4) return null;

  const ratios = activeDays.map((d) => d.visit_to_click_ratio);
  const minBefore = n >= 6 ? 3 : 2;
  const minAfter = 2;

  let best: (BreakCandidate & { sad: number }) | null = null;

  for (let k = minBefore; k <= n - minAfter; k++) {
    const before = ratios.slice(0, k);
    const after = ratios.slice(k);
    const beforeMed = median(before);
    const afterMed = median(after);

    if (beforeMed <= 0) continue;
    const dropPct = ((beforeMed - afterMed) / beforeMed) * 100;
    if (dropPct < dropThresholdPct) continue;

    // Require the break day itself to actually be below the drop threshold so jitter
    // doesn't pull the split one day too early.
    const cutoff = beforeMed * (1 - dropThresholdPct / 100);
    if (ratios[k]! > cutoff) continue;

    // Ensure the drop is sustained: at least half (and >= 2) of the `after` window stays below cutoff.
    const lowAfterCount = after.filter((r) => r <= cutoff).length;
    if (lowAfterCount < minAfter || lowAfterCount < Math.ceil(after.length / 2)) continue;

    const sad = sumAbsDeviation(before, beforeMed) + sumAbsDeviation(after, afterMed);

    if (
      !best ||
      sad < best.sad - 1e-9 ||
      (Math.abs(sad - best.sad) <= 1e-9 && dropPct > best.dropPct)
    ) {
      best = {
        index: k,
        baselineRatio: beforeMed,
        recentRatio: afterMed,
        dropPct,
        sad,
      };
    }
  }

  return best
    ? {
        index: best.index,
        baselineRatio: best.baselineRatio,
        recentRatio: best.recentRatio,
        dropPct: best.dropPct,
      }
    : null;
}

/**
 * Compares daily Yandex Direct clicks/conversions against Yandex Metrika Direct visits/goals
 * to surface tracking breaks, sudden visit-to-click cliffs (e.g. cookie-banner/tag regressions),
 * and single-day tracking blackouts.
 */
export function detectTrackingDivergence(
  directDaily: DirectDailyPoint[],
  metrikaDaily: MetrikaDailyPoint[],
  opts?: DivergenceOpts,
): TrackingDivergenceResult {
  const minClicksPerDay = opts?.minClicksPerDay ?? 10;
  const dropThresholdPct = opts?.dropThresholdPct ?? 50;

  const hasImpressions = directDaily.some((d) => d.impressions !== undefined);
  const hasCost = directDaily.some((d) => d.cost !== undefined);
  const hasDirectConversions = directDaily.some((d) => d.conversions !== undefined);
  const hasMetrikaGoals = metrikaDaily.some((d) => d.goal_reaches !== undefined);

  const directByDate = new Map<
    string,
    { clicks: number; impressions: number; cost: number; conversions: number }
  >();
  for (const row of directDaily) {
    const prev = directByDate.get(row.date) ?? { clicks: 0, impressions: 0, cost: 0, conversions: 0 };
    prev.clicks += toFiniteNumber(row.clicks);
    prev.impressions += toFiniteNumber(row.impressions);
    prev.cost += toFiniteNumber(row.cost);
    prev.conversions += toFiniteNumber(row.conversions);
    directByDate.set(row.date, prev);
  }

  const metrikaByDate = new Map<string, { visits: number; goal_reaches: number }>();
  for (const row of metrikaDaily) {
    const prev = metrikaByDate.get(row.date) ?? { visits: 0, goal_reaches: 0 };
    prev.visits += toFiniteNumber(row.visits);
    prev.goal_reaches += toFiniteNumber(row.goal_reaches);
    metrikaByDate.set(row.date, prev);
  }

  const allDates = Array.from(new Set([...directByDate.keys(), ...metrikaByDate.keys()])).sort(
    (a, b) => a.localeCompare(b),
  );

  let totalClicks = 0;
  let totalVisits = 0;
  let totalDirectConversions = 0;
  let totalMetrikaGoalReaches = 0;

  const dailyComparison: DailyTrackingComparison[] = allDates.map((date) => {
    const d = directByDate.get(date);
    const m = metrikaByDate.get(date);
    const directClicks = d?.clicks ?? 0;
    const directConversions = d?.conversions ?? 0;
    const metrikaVisits = m?.visits ?? 0;
    const metrikaGoalReaches = m?.goal_reaches ?? 0;

    totalClicks += directClicks;
    totalVisits += metrikaVisits;
    totalDirectConversions += directConversions;
    totalMetrikaGoalReaches += metrikaGoalReaches;

    return {
      date,
      direct_clicks: directClicks,
      ...(hasImpressions ? { direct_impressions: d?.impressions ?? 0 } : {}),
      ...(hasCost ? { direct_cost: roundTo(d?.cost ?? 0, 2) } : {}),
      direct_conversions: directConversions,
      metrika_visits: metrikaVisits,
      metrika_goal_reaches: metrikaGoalReaches,
      visit_to_click_ratio:
        directClicks > 0 ? roundTo(metrikaVisits / directClicks, 3) : null,
    };
  });

  const overallRatio = totalClicks > 0 ? roundTo(totalVisits / totalClicks, 3) : null;
  const overall = {
    direct_clicks: totalClicks,
    metrika_visits: totalVisits,
    visit_to_click_ratio: overallRatio,
    direct_conversions: totalDirectConversions,
    metrika_goal_reaches: totalMetrikaGoalReaches,
  };

  const activeDays = dailyComparison.filter(
    (d): d is DailyTrackingComparison & { visit_to_click_ratio: number } =>
      d.direct_clicks >= minClicksPerDay && d.visit_to_click_ratio !== null,
  );

  const anomalies: DivergenceAnomaly[] = [];
  let baselineRatio: number | null = null;
  let recentRatio: number | null = null;
  let suspectedBreakDate: string | null = null;

  if (totalClicks >= minClicksPerDay && totalVisits === 0) {
    anomalies.push({
      severity: "high",
      code: "ZERO_METRIKA_VISITS",
      message: `Direct recorded ${totalClicks} clicks across ${allDates.length} day(s), but Metrika recorded 0 ad visits. Check counter ID, tag installation, or UTM/yclid preservation.`,
    });
  }

  const breakMatch = findSustainedBreak(activeDays, dropThresholdPct);
  if (breakMatch) {
    baselineRatio = roundTo(breakMatch.baselineRatio, 3);
    recentRatio = roundTo(breakMatch.recentRatio, 3);
    suspectedBreakDate = activeDays[breakMatch.index]!.date;

    const dropRounded = roundTo(breakMatch.dropPct, 1);
    anomalies.push({
      severity: "high",
      code: "TRACKING_CLIFF_DETECTED",
      date: suspectedBreakDate,
      message: `Sustained ${dropRounded}% drop in Metrika visit-to-click ratio starting ${suspectedBreakDate} (baseline ${baselineRatio} -> recent ${recentRatio}) while Direct clicks remained active (>= ${minClicksPerDay}/day). Likely counter/cookie-banner/redirect regression.`,
    });
  } else {
    if (activeDays.length >= 2) {
      const split = Math.floor(activeDays.length / 2);
      const earlier = activeDays.slice(0, split).map((d) => d.visit_to_click_ratio);
      const later = activeDays.slice(split).map((d) => d.visit_to_click_ratio);
      baselineRatio = roundTo(median(earlier), 3);
      recentRatio = roundTo(median(later), 3);
    } else if (activeDays.length === 1) {
      baselineRatio = activeDays[0]!.visit_to_click_ratio;
      recentRatio = activeDays[0]!.visit_to_click_ratio;
    } else {
      baselineRatio = overallRatio;
      recentRatio = overallRatio;
    }

    if (
      totalClicks >= minClicksPerDay * 2 &&
      totalVisits > 0 &&
      overallRatio !== null &&
      overallRatio < 0.25
    ) {
      anomalies.push({
        severity: "high",
        code: "CHRONIC_LOW_VISIT_RATIO",
        message: `Overall Metrika visit-to-click ratio is critically low (${overallRatio}: ${totalVisits} visits for ${totalClicks} Direct clicks). Tracking may have been impaired across the entire period.`,
      });
    }

    // Surface isolated zero-visit blackout days or a sharp drop on the final active day
    for (let i = 0; i < activeDays.length; i++) {
      const day = activeDays[i]!;
      if (day.metrika_visits === 0 && totalVisits > 0) {
        anomalies.push({
          severity: "medium",
          code: "DAY_TRACKING_GAP",
          date: day.date,
          message: `Metrika recorded 0 ad visits on ${day.date} despite ${day.direct_clicks} Direct clicks.`,
        });
      } else if (
        i === activeDays.length - 1 &&
        activeDays.length >= 3 &&
        baselineRatio !== null &&
        baselineRatio > 0
      ) {
        const lastDropPct = ((baselineRatio - day.visit_to_click_ratio) / baselineRatio) * 100;
        if (lastDropPct >= dropThresholdPct) {
          anomalies.push({
            severity: "medium",
            code: "RECENT_DAY_RATIO_DROP",
            date: day.date,
            message: `Latest active day ${day.date} shows a ${roundTo(lastDropPct, 1)}% drop in visit-to-click ratio (${day.visit_to_click_ratio} vs baseline ${baselineRatio}). Monitor for sustained tracking break.`,
          });
        }
      }
    }
  }

  if (hasDirectConversions && hasMetrikaGoals) {
    if (totalDirectConversions >= 5 && totalMetrikaGoalReaches === 0) {
      anomalies.push({
        severity: "medium",
        code: "CONVERSION_TRACKING_MISMATCH",
        message: `Direct reported ${totalDirectConversions} conversions while Metrika reported 0 goal reaches for the selected goals.`,
      });
    } else if (totalMetrikaGoalReaches >= 5 && totalDirectConversions === 0) {
      anomalies.push({
        severity: "info",
        code: "DIRECT_CONVERSIONS_UNLINKED",
        message: `Metrika recorded ${totalMetrikaGoalReaches} goal reaches while Direct reported 0 conversions — verify PriorityGoals / CounterIds linkage in Direct.`,
      });
    }
  }

  logMetrika("debug", "Computed tracking divergence", {
    days: dailyComparison.length,
    active_days: activeDays.length,
    suspected_break_date: suspectedBreakDate ?? "none",
    anomalies: anomalies.length,
  });

  return {
    overall,
    baseline_ratio: baselineRatio,
    recent_ratio: recentRatio,
    suspected_break_date: suspectedBreakDate,
    anomalies,
    daily_comparison: dailyComparison,
  };
}
