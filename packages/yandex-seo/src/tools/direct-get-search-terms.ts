import { createHash } from "node:crypto";
import { pollReport } from "../lib/api/reports-polling.js";
import { createStderrLogger } from "../lib/direct-batch.js";
import { aggregateReportRows } from "../lib/direct-reports.js";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";

const logger = createStderrLogger("direct-stats");

const DEFAULT_FIELDS = ["Query", "CampaignId", "AdGroupId", "Impressions", "Clicks", "Cost", "Conversions", "Ctr", "AvgCpc"];

const InputSchema = z.object({
  campaign_ids: z
    .array(z.number())
    .min(1)
    .describe("Campaign IDs to filter search query performance by (required)"),
  date_range_type: z
    .enum(["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_30_DAYS", "CUSTOM_DATE"])
    .default("LAST_7_DAYS")
    .describe("Predefined date range or CUSTOM_DATE (requires date_from and date_to)"),
  date_from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "date_from must be YYYY-MM-DD" })
    .optional()
    .describe("Start date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
  date_to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "date_to must be YYYY-MM-DD" })
    .optional()
    .describe("End date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
  field_names: z
    .array(z.string())
    .default(DEFAULT_FIELDS)
    .describe("List of field names to include in the report"),
  goals: z
    .array(z.number().int().positive())
    .optional()
    .describe("Metrika goal IDs for per-goal Conversions_<goalId> and Revenue_<goalId> columns"),
  attribution_models: z
    .array(z.string().min(1))
    .optional()
    .describe("Attribution models (e.g. ['LSC', 'FC', 'AUTO'])"),
  aggregate: z
    .boolean()
    .default(false)
    .describe("Collapse rows by Query + CampaignId, convert micros to currency units, and compute summary/rates"),
  zero_conversions_only: z
    .boolean()
    .optional()
    .describe("When aggregating/filtering, keep only rows with 0 conversions"),
  min_impressions: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Minimum impressions filter (activates aggregated output)"),
  min_clicks: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Minimum clicks filter (activates aggregated output)"),
  min_cost: z
    .number()
    .nonnegative()
    .optional()
    .describe("Minimum cost filter in currency units (activates aggregated output)"),
  sort_by: z
    .enum(["cost", "clicks", "impressions", "conversions", "ctr", "avg_cpc", "cpa", "avg_impression_position"])
    .optional()
    .describe("Sort field for aggregated rows (default: cost)"),
  limit: z
    .number()
    .int()
    .positive()
    .max(500)
    .optional()
    .describe("Max aggregated rows to return (default 100 when aggregate or filters are active)"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Account label from list_accounts (optional if a default account is configured)"),
  client_login: z
    .string()
    .min(1)
    .optional()
    .describe("Yandex Direct agency sub-client login, sent as the Client-Login header (e.g. 'agency-client-login'). Required to pull search-term reports for an agency sub-client rather than the token owner's own account."),
  report_name: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe("Report name to fetch again (from a previous `pending` response). Omit to derive a stable name from the request."),
});

/**
 * Stable ReportName for a request: a repeated call fetches the report Direct is
 * already building instead of queueing a new one (and hitting error 56 again).
 * The Moscow day — plus the hour for TODAY — keeps cached reports from going stale.
 */
export function searchTermsReportName(params: Record<string, unknown>, clientLogin?: string, now = new Date()): string {
  const moscow = new Date(now.getTime() + 3 * 3600_000).toISOString();
  const bucket = params.DateRangeType === "TODAY" ? moscow.slice(0, 13) : moscow.slice(0, 10);
  const hash = createHash("sha256")
    .update(JSON.stringify({ params, clientLogin: clientLogin ?? null, bucket }))
    .digest("hex")
    .slice(0, 16);
  return `search-terms-${hash}`;
}

export async function runDirectGetSearchTerms(input: z.input<typeof InputSchema>) {
  const parsed = InputSchema.parse(input);

  if (parsed.date_range_type === "CUSTOM_DATE" && (!parsed.date_from || !parsed.date_to)) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ error: "date_from and date_to are required when date_range_type is CUSTOM_DATE" }),
        },
      ],
    };
  }

  const selectionCriteria: Record<string, unknown> = {
    Filter: [
      {
        Field: "CampaignId",
        Operator: "IN",
        Values: parsed.campaign_ids.map(String),
      },
    ],
  };

  if (parsed.date_range_type === "CUSTOM_DATE") {
    // Reports API expects DateFrom/DateTo inside SelectionCriteria, not at the
    // top level of params (top-level → error 8000 "unknown field DateFrom").
    selectionCriteria.DateFrom = parsed.date_from;
    selectionCriteria.DateTo = parsed.date_to;
  }

  const params: Record<string, unknown> = {
    SelectionCriteria: selectionCriteria,
    FieldNames: parsed.field_names,
    ReportType: "SEARCH_QUERY_PERFORMANCE_REPORT",
    DateRangeType: parsed.date_range_type,
    Format: "TSV",
    IncludeVAT: "YES",
    IncludeDiscount: "NO",
  };

  if (parsed.goals && parsed.goals.length > 0) {
    params.Goals = parsed.goals;
  }
  if (parsed.attribution_models && parsed.attribution_models.length > 0) {
    params.AttributionModels = parsed.attribution_models;
  }

  const reportName = parsed.report_name ?? searchTermsReportName(params, parsed.client_login);
  params.ReportName = reportName;

  const hasFilters =
    parsed.zero_conversions_only === true ||
    parsed.min_impressions !== undefined ||
    parsed.min_clicks !== undefined ||
    parsed.min_cost !== undefined;
  const shouldAggregate =
    parsed.aggregate || hasFilters || parsed.sort_by !== undefined || parsed.limit !== undefined;

  logger.debug("Requesting Direct search terms report", {
    report_name: reportName,
    campaign_count: parsed.campaign_ids.length,
    date_range_type: parsed.date_range_type,
    goals_count: parsed.goals?.length ?? 0,
    attribution_models_count: parsed.attribution_models?.length ?? 0,
    aggregate: shouldAggregate,
  });

  const body = { params };

  try {
    const result = await pollReport({ body, accountLabel: parsed.account, clientLogin: parsed.client_login });
    const meta = { report_name: result.report_name, attempts: result.attempts, total_wait_ms: result.total_wait_ms };

    let payload: Record<string, unknown>;
    if (result.ok) {
      const rawRows = result.rows ?? [];
      if (shouldAggregate) {
        const agg = aggregateReportRows(rawRows, {
          group_by: ["Query", "CampaignId"],
          goals: parsed.goals,
          currency_units: true,
          filters: {
            zero_conversions_only: parsed.zero_conversions_only,
            min_impressions: parsed.min_impressions,
            min_clicks: parsed.min_clicks,
            min_cost: parsed.min_cost,
          },
          sort_by: parsed.sort_by,
          top_n: parsed.limit ?? 100,
        });
        logger.info("Direct search terms report aggregated", {
          report_name: result.report_name ?? reportName,
          raw_rows: rawRows.length,
          total_rows: agg.total_rows,
          returned_rows: agg.returned_rows,
          truncated_count: agg.truncated_count,
        });
        payload = {
          ok: true,
          aggregated: true,
          summary: agg.summary,
          search_terms: agg.rows,
          total_rows: agg.total_rows,
          truncated_count: agg.truncated_count,
          ...meta,
        };
      } else {
        logger.info("Direct search terms report ready", {
          report_name: result.report_name ?? reportName,
          rows: rawRows.length,
          attempts: result.attempts,
        });
        payload = { search_terms: rawRows, ok: true, ...meta };
      }
    } else if (result.pending) {
      logger.warn("Direct search terms report pending", {
        report_name: result.report_name ?? reportName,
        retry_after_ms: result.retry_after_ms,
        attempts: result.attempts,
      });
      // No search_terms key: a report still being built must not read as an empty one.
      payload = {
        ok: false,
        pending: true,
        retry_after_ms: result.retry_after_ms,
        message: "Report is still being built. Repeat the call with the same report_name after retry_after_ms.",
        ...meta,
      };
    } else {
      logger.error("Direct search terms report failed", {
        report_name: result.report_name ?? reportName,
        status: result.status,
        error_code: result.error_code,
      });
      // Keep Direct's status and error body so a failed report never reads as an empty one.
      payload = { search_terms: [], ok: false, status: result.status, error_code: result.error_code, error: result.error, ...meta };
    }

    return {
      ...(result.ok || result.pending ? {} : { isError: true as const }),
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  } catch (e) {
    logger.error("Direct search terms request threw error", {
      report_name: reportName,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
