import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { createStderrLogger } from "../lib/direct-batch.js";
import { fetchMetrikaGoals } from "../lib/metrika-analytics.js";

const logger = createStderrLogger("metrika-tools");

export const MetrikaListGoalsInputSchema = z.object({
  counter_id: z
    .union([z.string().min(1), z.number().int().positive()])
    .describe("Yandex Metrika counter ID (e.g. 54918634)"),
  query: z
    .string()
    .optional()
    .describe("Optional case-insensitive filter matched against goal name or type"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe("Account label from list_accounts (optional if a default account is configured)"),
  force_refresh: z
    .boolean()
    .optional()
    .describe("Bypass cached API responses and fetch fresh goals from Metrika"),
});

export type MetrikaListGoalsInput = z.input<typeof MetrikaListGoalsInputSchema>;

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
 * List and optionally filter Yandex Metrika goals for a counter via Management v1.
 */
export async function runMetrikaListGoals(input: z.input<typeof MetrikaListGoalsInputSchema>) {
  const parsed = MetrikaListGoalsInputSchema.parse(input);

  logger.debug("Listing Metrika goals", {
    counter_id: String(parsed.counter_id),
    has_query: Boolean(parsed.query?.trim()),
    account: parsed.account,
    force_refresh: parsed.force_refresh,
  });

  try {
    const res = await fetchMetrikaGoals({
      counter_id: parsed.counter_id,
      query: parsed.query,
      account: parsed.account,
      force_refresh: parsed.force_refresh,
    });

    if (!res.ok) {
      logger.warn("Failed to list Metrika goals", {
        counter_id: String(parsed.counter_id),
        status: res.status,
        error: res.error,
      });
      return jsonTextResult(res, true);
    }

    logger.info("Listed Metrika goals", {
      counter_id: res.counter_id,
      total_goals: res.total_goals,
      returned_goals: res.goals.length,
    });
    return jsonTextResult(res);
  } catch (e) {
    logger.error("Metrika list_goals threw error", {
      counter_id: String(parsed.counter_id),
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
