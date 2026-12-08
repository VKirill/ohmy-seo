import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { createStderrLogger } from "../lib/direct-batch.js";
import { fetchMetrikaDirectStats } from "../lib/metrika-analytics.js";

const logger = createStderrLogger("metrika-tools");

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

export const MetrikaDirectReportInputSchema = z.object({
  counter_id: z
    .union([z.string().min(1), z.number().int().positive()])
    .describe("Yandex Metrika counter ID (e.g. 54918634)"),
  date_from: DateStringSchema.describe("Start date in YYYY-MM-DD format (inclusive)"),
  date_to: DateStringSchema.describe("End date in YYYY-MM-DD format (inclusive)"),
  slice: z
    .enum(["date", "campaign", "landing_page", "device", "geo", "goal"])
    .default("campaign")
    .describe("Analytical breakdown slice over Yandex Direct traffic in Metrika"),
  goal_ids: z
    .array(z.number().int().positive())
    .optional()
    .describe("Optional Metrika goal IDs to include reaches and conversion_rate per goal"),
  campaign_ids: z
    .array(z.number().int().positive())
    .optional()
    .describe("Optional Yandex Direct campaign IDs to filter Metrika Direct traffic"),
  top_n: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(30)
    .describe("Maximum rows to return (1..200, default 30)"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Account label from list_accounts (optional if a default account is configured)"),
  force_refresh: z
    .boolean()
    .optional()
    .describe("Bypass cached API responses and query Metrika Stat v1 directly"),
});

export type MetrikaDirectReportInput = z.input<typeof MetrikaDirectReportInputSchema>;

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

/**
 * Query Yandex Metrika Stat v1 behavioral & conversion metrics for Yandex Direct traffic.
 */
export async function runMetrikaDirectReport(input: z.input<typeof MetrikaDirectReportInputSchema>) {
  const parsed = MetrikaDirectReportInputSchema.parse(input);
  const campaignFilter =
    parsed.campaign_ids && parsed.campaign_ids.length > 0
      ? parsed.campaign_ids.join(",")
      : undefined;

  logger.debug("Running Metrika Direct report", {
    counter_id: String(parsed.counter_id),
    date_from: parsed.date_from,
    date_to: parsed.date_to,
    slice: parsed.slice,
    goals_count: parsed.goal_ids?.length ?? 0,
    campaigns_count: parsed.campaign_ids?.length ?? 0,
    top_n: parsed.top_n,
  });

  try {
    const res = await fetchMetrikaDirectStats({
      counter_id: parsed.counter_id,
      date_from: parsed.date_from,
      date_to: parsed.date_to,
      slice: parsed.slice,
      goal_ids: parsed.goal_ids,
      ...(campaignFilter !== undefined ? { campaign_filter: campaignFilter } : {}),
      top_n: parsed.top_n,
      account: parsed.account,
      force_refresh: parsed.force_refresh,
    });

    if (!res.ok) {
      logger.warn("Metrika Direct report failed", {
        counter_id: String(parsed.counter_id),
        slice: parsed.slice,
        status: res.status,
        error: res.error,
      });
      return jsonTextResult(res, true);
    }

    logger.info("Metrika Direct report ready", {
      counter_id: res.counter_id,
      slice: res.slice,
      returned_rows: res.returned_rows,
      total_rows: res.total_rows,
      sampled: res.sampled,
    });
    return jsonTextResult(res);
  } catch (e) {
    logger.error("Metrika direct_report threw error", {
      counter_id: String(parsed.counter_id),
      slice: parsed.slice,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
