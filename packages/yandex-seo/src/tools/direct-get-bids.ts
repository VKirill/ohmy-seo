import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { createStderrLogger } from "../lib/direct-batch.js";
import { analyzeAuctionCoverage, fetchKeywordBidsWithMeta } from "../lib/direct-bids.js";

const logger = createStderrLogger("direct-get-bids");

export const DirectGetBidsInputSchema = z
  .object({
    campaign_ids: z
      .array(z.number().int().positive())
      .min(1)
      .optional()
      .describe("Filter keyword bids by campaign IDs (auto-chunked in batches of 10)"),
    ad_group_ids: z
      .array(z.number().int().positive())
      .min(1)
      .optional()
      .describe("Filter keyword bids by ad group IDs (auto-chunked in batches of 1000)"),
    keyword_ids: z
      .array(z.number().int().positive())
      .min(1)
      .optional()
      .describe("Filter keyword bids by keyword IDs (auto-chunked in batches of 10000)"),
    serving_statuses: z
      .array(z.enum(["ELIGIBLE", "RARELY_SERVED"]))
      .min(1)
      .optional()
      .describe("Optional serving status filter (e.g. ['ELIGIBLE'])"),
    include_forecast: z
      .boolean()
      .default(true)
      .describe("Include AuctionBids traffic-volume forecast tiers (default true)"),
    include_keyword_text: z
      .boolean()
      .default(true)
      .describe("Join keyword text and status metadata from Keywords.get (default true)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(100)
      .describe("Maximum number of keyword bid records to return (1..1000, default 100)"),
    account: z
      .string()
      .min(1)
      .optional()
      .describe("Account label from list_accounts (optional if default account is configured)"),
    client_login: z
      .string()
      .min(1)
      .optional()
      .describe("Yandex Direct agency sub-client login, sent as the Client-Login header"),
  })
  .refine(
    (v) =>
      (v.campaign_ids !== undefined && v.campaign_ids.length > 0) ||
      (v.ad_group_ids !== undefined && v.ad_group_ids.length > 0) ||
      (v.keyword_ids !== undefined && v.keyword_ids.length > 0),
    {
      message: "Provide at least one filter: campaign_ids, ad_group_ids, or keyword_ids.",
    },
  );

/**
 * Fetch live keyword bids enriched with auction forecast tiers (`need100`, `need95`,
 * `need85`, `current_volume_pct`) and optional keyword text. Read-only.
 */
export async function runDirectGetBids(input: z.input<typeof DirectGetBidsInputSchema>) {
  const parsed = DirectGetBidsInputSchema.parse(input);

  logger.debug("Fetching keyword bids", {
    campaignCount: parsed.campaign_ids?.length ?? 0,
    adGroupCount: parsed.ad_group_ids?.length ?? 0,
    keywordCount: parsed.keyword_ids?.length ?? 0,
    includeForecast: parsed.include_forecast,
    includeKeywordText: parsed.include_keyword_text,
    limit: parsed.limit,
  });

  try {
    const res = await fetchKeywordBidsWithMeta({
      campaign_ids: parsed.campaign_ids,
      ad_group_ids: parsed.ad_group_ids,
      keyword_ids: parsed.keyword_ids,
      serving_statuses: parsed.serving_statuses,
      include_forecast: parsed.include_forecast,
      include_keyword_text: parsed.include_keyword_text,
      max_total: parsed.limit,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok) {
      logger.error("direct-get-bids failed", {
        status: res.status,
        warnings: res.warnings.length,
      });
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: false,
                status: res.status,
                error: res.error,
                warnings: res.warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    const bids = res.records.map((record) => analyzeAuctionCoverage(record));

    logger.info("direct-get-bids completed", {
      count: bids.length,
      truncated: res.truncated,
      warnings: res.warnings.length,
    });

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              ok: true,
              count: bids.length,
              truncated: res.truncated,
              bids,
              warnings: res.warnings,
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (err) {
    logger.error("direct-get-bids threw error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return errorToMcpContent(err);
  }
}
