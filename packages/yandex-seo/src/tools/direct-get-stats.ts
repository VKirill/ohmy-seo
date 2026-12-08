import { pollReport } from "../lib/api/reports-polling.js";
import { createStderrLogger, microsToCurrency } from "../lib/direct-batch.js";
import { buildStableReportName } from "../lib/direct-reports.js";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";

const logger = createStderrLogger("direct-stats");
const MONEY_COL_RE = /^(?:Cost|AvgCpc|Revenue(?:_.+)?)$/;

function convertRowMicros(row: Record<string, string>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = MONEY_COL_RE.test(key) ? microsToCurrency(value) : value;
  }
  return out;
}

const InputSchema = z.object({
  report_name: z
    .string()
    .min(1)
    .optional()
    .describe("Unique report name (used by Yandex to cache results server-side). Omit to derive a stable name from the request."),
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
    .default(["Date", "CampaignId", "Impressions", "Clicks", "Cost", "Conversions", "Ctr", "AvgCpc"])
    .describe("List of field names to include in the report"),
  report_type: z
    .string()
    .default("CUSTOM_REPORT")
    .describe("Report type, e.g. CUSTOM_REPORT, CAMPAIGN_PERFORMANCE_REPORT"),
  include_vat: z
    .enum(["YES", "NO"])
    .default("YES")
    .describe("Whether to include VAT in monetary metrics"),
  selection_criteria: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional selection criteria, e.g. { CampaignIds: [123], Filter: [...] }"),
  goals: z
    .array(z.number().int().positive())
    .optional()
    .describe("Metrika goal IDs for per-goal Conversions_<goalId> and Revenue_<goalId> columns"),
  attribution_models: z
    .array(z.string().min(1))
    .optional()
    .describe("Attribution models (e.g. ['LSC', 'FC', 'AUTO'])"),
  include_tsv: z
    .boolean()
    .default(false)
    .describe("Include raw TSV string in the response (default false to reduce payload size)"),
  currency_units: z
    .boolean()
    .default(false)
    .describe("Convert Cost, AvgCpc, Revenue, and Revenue_* columns from micros to rounded currency units"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Account label from list_accounts (optional if a default account is configured)"),
  client_login: z
    .string()
    .min(1)
    .optional()
    .describe("Yandex Direct agency sub-client login, sent as the Client-Login header (e.g. 'agency-client-login'). Required to pull reports for an agency sub-client rather than the token owner's own account."),
});

export async function runDirectGetStats(input: z.input<typeof InputSchema>) {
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

  const selectionCriteria: Record<string, unknown> = parsed.selection_criteria
    ? { ...parsed.selection_criteria }
    : {};

  if (parsed.date_range_type === "CUSTOM_DATE") {
    // Reports API expects DateFrom/DateTo inside SelectionCriteria, not at the
    // top level of params (top-level → error 8000 "unknown field DateFrom").
    selectionCriteria.DateFrom = parsed.date_from;
    selectionCriteria.DateTo = parsed.date_to;
  }

  const params: Record<string, unknown> = {
    SelectionCriteria: selectionCriteria,
    FieldNames: parsed.field_names,
    ReportType: parsed.report_type,
    DateRangeType: parsed.date_range_type,
    Format: "TSV",
    IncludeVAT: parsed.include_vat,
    IncludeDiscount: "NO",
  };

  if (parsed.goals && parsed.goals.length > 0) {
    params.Goals = parsed.goals;
  }
  if (parsed.attribution_models && parsed.attribution_models.length > 0) {
    params.AttributionModels = parsed.attribution_models;
  }

  const reportName = parsed.report_name ?? buildStableReportName("stats", params, parsed.client_login);
  params.ReportName = reportName;

  logger.debug("Requesting Direct stats report", {
    report_name: reportName,
    report_type: parsed.report_type,
    date_range_type: parsed.date_range_type,
    goals_count: parsed.goals?.length ?? 0,
    attribution_models_count: parsed.attribution_models?.length ?? 0,
    include_tsv: parsed.include_tsv,
    currency_units: parsed.currency_units,
  });

  const body = { params };

  try {
    const result = await pollReport({ body, accountLabel: parsed.account, clientLogin: parsed.client_login });

    if (result.ok) {
      const rawRows = result.rows ?? [];
      const rows = parsed.currency_units ? rawRows.map(convertRowMicros) : rawRows;
      logger.info("Direct stats report ready", {
        report_name: result.report_name ?? reportName,
        rows: rows.length,
        attempts: result.attempts,
        total_wait_ms: result.total_wait_ms,
      });
      const { tsv, ...rest } = result;
      const responsePayload = parsed.include_tsv ? { ...rest, tsv, rows } : { ...rest, rows };
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(responsePayload, null, 2),
          },
        ],
      };
    }

    if (result.pending) {
      logger.warn("Direct stats report pending", {
        report_name: result.report_name ?? reportName,
        retry_after_ms: result.retry_after_ms,
        attempts: result.attempts,
        total_wait_ms: result.total_wait_ms,
      });
    } else {
      logger.error("Direct stats report failed", {
        report_name: result.report_name ?? reportName,
        status: result.status,
        error_code: result.error_code,
        attempts: result.attempts,
        total_wait_ms: result.total_wait_ms,
      });
    }

    return {
      ...(result.pending ? {} : { isError: true as const }),
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (e) {
    logger.error("Direct stats request threw error", {
      report_name: reportName,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
