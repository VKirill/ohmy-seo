import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";
import {
  aggregateReportRows,
  runDirectReport,
  type AggregatedReportRow,
  type DirectReportResult,
} from "../lib/direct-reports.js";

const logger = createStderrLogger("direct-waste-audit");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIRECT_MAX_EXCLUDED_SITES = 1000;

export type WasteBucketName = "search_queries" | "placements" | "keywords" | "segments";

export interface PendingAuditReport {
  bucket: WasteBucketName;
  report_name: string;
  retry_after_ms: number;
  attempts: number;
  total_wait_ms: number;
  message: string;
}

export interface CampaignExcludedSitesCapacity {
  campaign_id: number;
  campaign_name: string;
  state?: string;
  status?: string;
  excluded_sites_count: number;
  max_excluded_sites: number;
  remaining_capacity: number;
}

export interface RarelyServedAdGroup {
  ad_group_id: number;
  ad_group_name: string;
  campaign_id: number;
  status?: string;
  type?: string;
  serving_status: string;
}

export const DirectWasteAuditInputSchema = z.object({
  date_range_type: z
    .enum(["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_30_DAYS", "CUSTOM_DATE"])
    .default("LAST_30_DAYS")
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
    .describe("Limit audit to specific campaign IDs"),
  goals: z
    .array(z.number().int().positive())
    .optional()
    .describe("Metrika goal IDs used to evaluate zero-conversion spend"),
  attribution_models: z
    .array(z.string().min(1))
    .optional()
    .describe("Attribution models (e.g. ['LSC', 'FC', 'AUTO'])"),
  min_waste_cost: z
    .number()
    .nonnegative()
    .default(500)
    .describe("Minimum spend in currency units with 0 conversions to flag as waste (default 500)"),
  min_clicks: z
    .number()
    .int()
    .nonnegative()
    .default(3)
    .describe("Minimum clicks for search query negative-keyword candidates (default 3)"),
  top_n: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum candidates returned per leakage bucket (1..100, default 20)"),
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

export type DirectWasteAuditInput = z.input<typeof DirectWasteAuditInputSchema>;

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

function extractExcludedSites(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }
  if (raw && typeof raw === "object") {
    const items = (raw as { Items?: unknown }).Items;
    if (Array.isArray(items)) {
      return items.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    }
  }
  return [];
}

function formatErrorBrief(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const nested = (error as { error?: unknown }).error;
    const obj = (nested && typeof nested === "object" ? nested : error) as Record<string, unknown>;
    const code = obj.error_code !== undefined ? `code ${String(obj.error_code)}` : "";
    const msg =
      typeof obj.error_string === "string"
        ? obj.error_string
        : typeof obj.message === "string"
          ? obj.message
          : "";
    if (code && msg) return `${code}: ${msg}`;
    if (msg) return msg;
    if (code) return code;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

interface DirectCampaignRecord {
  Id?: number | string;
  Name?: string;
  State?: string;
  Status?: string;
  ExcludedSites?: unknown;
}

interface DirectAdGroupRecord {
  Id?: number | string;
  Name?: string;
  CampaignId?: number | string;
  Status?: string;
  Type?: string;
  ServingStatus?: string;
}

interface BucketOutcome {
  status: "ok" | "pending" | "error";
  cost: number | null;
  candidates: AggregatedReportRow[] | null;
}

function processReportBucket(
  bucket: WasteBucketName,
  report: DirectReportResult,
  groupBy: string[],
  parsed: z.infer<typeof DirectWasteAuditInputSchema>,
  minClicks: number | undefined,
  pendingReports: PendingAuditReport[],
  warnings: string[],
): BucketOutcome {
  if (report.ok) {
    const agg = aggregateReportRows(report.rows, {
      group_by: groupBy,
      goals: parsed.goals,
      currency_units: true,
      filters: {
        zero_conversions_only: true,
        min_cost: parsed.min_waste_cost,
        ...(minClicks !== undefined ? { min_clicks: minClicks } : {}),
      },
      sort_by: "cost",
      sort_dir: "desc",
      top_n: parsed.top_n,
    });
    return {
      status: "ok",
      cost: agg.summary.cost,
      candidates: agg.rows,
    };
  }

  if (report.pending) {
    pendingReports.push({
      bucket,
      report_name: report.report_name,
      retry_after_ms: report.retry_after_ms,
      attempts: report.attempts,
      total_wait_ms: report.total_wait_ms,
      message: report.message,
    });
    warnings.push(
      `Report for '${bucket}' is still pending (report_name='${report.report_name}', retry_after_ms=${report.retry_after_ms}).`,
    );
    return { status: "pending", cost: null, candidates: null };
  }

  warnings.push(
    `Report for '${bucket}' failed (status=${report.status}): ${formatErrorBrief(report.error)}.`,
  );
  return { status: "error", cost: null, candidates: null };
}

export async function runDirectWasteAudit(input: DirectWasteAuditInput) {
  const parsed = DirectWasteAuditInputSchema.parse(input);
  const period = {
    date_range_type: parsed.date_range_type,
    ...(parsed.date_from ? { date_from: parsed.date_from } : {}),
    ...(parsed.date_to ? { date_to: parsed.date_to } : {}),
  };

  if (parsed.date_range_type === "CUSTOM_DATE" && (!parsed.date_from || !parsed.date_to)) {
    return jsonTextResult(
      {
        ok: false,
        status: 400,
        period,
        error: "date_from and date_to are required when date_range_type is CUSTOM_DATE",
      },
      true,
    );
  }

  logger.debug("Running Direct waste audit", {
    date_range_type: parsed.date_range_type,
    campaign_count: parsed.campaign_ids?.length ?? 0,
    min_waste_cost: parsed.min_waste_cost,
    min_clicks: parsed.min_clicks,
    top_n: parsed.top_n,
  });

  const warnings: string[] = [];
  const pendingReports: PendingAuditReport[] = [];

  try {
    const baseReportOpts = {
      date_range_type: parsed.date_range_type,
      date_from: parsed.date_from,
      date_to: parsed.date_to,
      campaign_ids: parsed.campaign_ids,
      goals: parsed.goals,
      attribution_models: parsed.attribution_models,
      account: parsed.account,
      client_login: parsed.client_login,
    };

    const campaignSelectionCriteria: Record<string, unknown> =
      parsed.campaign_ids && parsed.campaign_ids.length > 0 ? { Ids: parsed.campaign_ids } : {};

    const campaignsPromise = fetchDirectPaginated<DirectCampaignRecord>({
      endpoint: "/json/v5/campaigns",
      resultKey: "Campaigns",
      selectionCriteria: campaignSelectionCriteria,
      params: {
        FieldNames: ["Id", "Name", "State", "Status", "ExcludedSites"],
      },
      maxTotal: 1000,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    const adGroupsPromise =
      parsed.campaign_ids && parsed.campaign_ids.length > 0
        ? fetchDirectPaginated<DirectAdGroupRecord>({
            endpoint: "/json/v5/adgroups",
            resultKey: "AdGroups",
            selectionCriteria: {
              CampaignIds: parsed.campaign_ids,
              ServingStatuses: ["RARELY_SERVED"],
            },
            params: {
              FieldNames: ["Id", "Name", "CampaignId", "Status", "Type", "ServingStatus"],
            },
            maxTotal: 1000,
            account: parsed.account,
            client_login: parsed.client_login,
          })
        : null;

    const [queriesRes, placementsRes, keywordsRes, segmentsRes, campaignsRes, preAdGroupsRes] =
      await Promise.all([
        runDirectReport({
          ...baseReportOpts,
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
          report_prefix: "waste-queries",
        }),
        runDirectReport({
          ...baseReportOpts,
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
          report_prefix: "waste-placements",
        }),
        runDirectReport({
          ...baseReportOpts,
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
          report_prefix: "waste-keywords",
        }),
        runDirectReport({
          ...baseReportOpts,
          report_type: "CUSTOM_REPORT",
          field_names: ["Device", "Gender", "Age", "Impressions", "Clicks", "Cost", "Conversions"],
          report_prefix: "waste-segments",
        }),
        campaignsPromise,
        adGroupsPromise ?? Promise.resolve(null),
      ]);

    const queriesOutcome = processReportBucket(
      "search_queries",
      queriesRes,
      ["Query", "CampaignId", "CampaignName"],
      parsed,
      parsed.min_clicks,
      pendingReports,
      warnings,
    );
    const placementsOutcome = processReportBucket(
      "placements",
      placementsRes,
      ["Placement", "CampaignId", "CampaignName"],
      parsed,
      undefined,
      pendingReports,
      warnings,
    );
    const keywordsOutcome = processReportBucket(
      "keywords",
      keywordsRes,
      ["CampaignId", "CampaignName", "CriterionId", "Criterion"],
      parsed,
      undefined,
      pendingReports,
      warnings,
    );
    const segmentsOutcome = processReportBucket(
      "segments",
      segmentsRes,
      ["Device", "Gender", "Age"],
      parsed,
      undefined,
      pendingReports,
      warnings,
    );

    const campaignExcludedSitesCapacity: CampaignExcludedSitesCapacity[] = [];
    const discoveredCampaignIds = new Set<number>();

    if (campaignsRes.ok) {
      warnings.push(...campaignsRes.warnings);
      for (const camp of campaignsRes.items) {
        const idNum = Number(camp.Id);
        if (Number.isInteger(idNum) && idNum > 0) {
          discoveredCampaignIds.add(idNum);
        }
        const excludedItems = extractExcludedSites(camp.ExcludedSites);
        const count = excludedItems.length;
        campaignExcludedSitesCapacity.push({
          campaign_id: Number.isFinite(idNum) ? idNum : 0,
          campaign_name: typeof camp.Name === "string" ? camp.Name : String(camp.Id ?? ""),
          ...(typeof camp.State === "string" ? { state: camp.State } : {}),
          ...(typeof camp.Status === "string" ? { status: camp.Status } : {}),
          excluded_sites_count: count,
          max_excluded_sites: DIRECT_MAX_EXCLUDED_SITES,
          remaining_capacity: Math.max(0, DIRECT_MAX_EXCLUDED_SITES - count),
        });
      }
    } else {
      warnings.push(
        `Failed to fetch campaign ExcludedSites (status=${campaignsRes.status}): ${formatErrorBrief(campaignsRes.error)}.`,
      );
      for (const outcome of [queriesOutcome, placementsOutcome, keywordsOutcome]) {
        if (outcome.candidates) {
          for (const row of outcome.candidates) {
            const idNum = Number(row.CampaignId);
            if (Number.isInteger(idNum) && idNum > 0) {
              discoveredCampaignIds.add(idNum);
            }
          }
        }
      }
    }

    let adGroupsRes = preAdGroupsRes;
    if (!adGroupsRes) {
      const targetIds = Array.from(discoveredCampaignIds);
      if (targetIds.length > 0) {
        adGroupsRes = await fetchDirectPaginated<DirectAdGroupRecord>({
          endpoint: "/json/v5/adgroups",
          resultKey: "AdGroups",
          selectionCriteria: {
            CampaignIds: targetIds,
            ServingStatuses: ["RARELY_SERVED"],
          },
          params: {
            FieldNames: ["Id", "Name", "CampaignId", "Status", "Type", "ServingStatus"],
          },
          maxTotal: 1000,
          account: parsed.account,
          client_login: parsed.client_login,
        });
      } else {
        warnings.push("Skipped RARELY_SERVED ad group lookup because no campaign IDs were resolved.");
      }
    }

    const rarelyServedGroups: RarelyServedAdGroup[] = [];
    if (adGroupsRes) {
      if (adGroupsRes.ok) {
        warnings.push(...adGroupsRes.warnings);
        for (const group of adGroupsRes.items) {
          if (group.ServingStatus !== undefined && group.ServingStatus !== "RARELY_SERVED") {
            continue;
          }
          rarelyServedGroups.push({
            ad_group_id: Number(group.Id),
            ad_group_name: typeof group.Name === "string" ? group.Name : String(group.Id ?? ""),
            campaign_id: Number(group.CampaignId),
            ...(typeof group.Status === "string" ? { status: group.Status } : {}),
            ...(typeof group.Type === "string" ? { type: group.Type } : {}),
            serving_status: typeof group.ServingStatus === "string" ? group.ServingStatus : "RARELY_SERVED",
          });
        }
      } else {
        warnings.push(
          `Failed to fetch RARELY_SERVED ad groups (status=${adGroupsRes.status}): ${formatErrorBrief(adGroupsRes.error)}.`,
        );
      }
    }

    const outcomes = [queriesOutcome, placementsOutcome, keywordsOutcome, segmentsOutcome];
    const okCount = outcomes.filter((o) => o.status === "ok").length;
    const errorCount = outcomes.filter((o) => o.status === "error").length;
    const allReportsErrored = okCount === 0 && pendingReports.length === 0 && errorCount === 4;

    logger.info("Direct waste audit completed", {
      ok_buckets: okCount,
      pending_buckets: pendingReports.length,
      error_buckets: errorCount,
      campaigns_checked: campaignExcludedSitesCapacity.length,
      rarely_served_count: rarelyServedGroups.length,
    });

    const payload: Record<string, unknown> = {
      ok: !allReportsErrored,
      ...(pendingReports.length > 0 || (errorCount > 0 && !allReportsErrored) ? { partial: true } : {}),
      period,
      thresholds: {
        min_waste_cost: parsed.min_waste_cost,
        min_clicks: parsed.min_clicks,
        top_n: parsed.top_n,
      },
      estimated_waste_summary: {
        search_queries_cost: queriesOutcome.cost,
        placements_cost: placementsOutcome.cost,
        keywords_cost: keywordsOutcome.cost,
        segments_cost: segmentsOutcome.cost,
      },
      search_query_candidates: queriesOutcome.candidates,
      placement_candidates: placementsOutcome.candidates,
      campaign_excluded_sites_capacity: campaignExcludedSitesCapacity,
      keyword_candidates: keywordsOutcome.candidates,
      rarely_served_groups: rarelyServedGroups.slice(0, parsed.top_n),
      segment_candidates: segmentsOutcome.candidates,
      pending_reports: pendingReports,
      warnings,
    };

    return jsonTextResult(payload, allReportsErrored);
  } catch (e) {
    logger.error("Direct waste audit threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
