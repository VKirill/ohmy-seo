import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";

const logger = createStderrLogger("direct-read");

const KEYWORD_FIELD_NAMES = [
  "Id",
  "AdGroupId",
  "CampaignId",
  "Keyword",
  "State",
  "Status",
  "ServingStatus",
] as const;

const InputSchema = z
  .object({
    ad_group_ids: z.array(z.number()).min(1).optional(),
    campaign_ids: z.array(z.number()).min(1).optional(),
    states: z.array(z.enum(["ON", "OFF", "SUSPENDED", "ARCHIVED"])).optional(),
    statuses: z.array(z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED"])).optional(),
    ids: z.array(z.number()).optional(),
    keyword_text: z.array(z.string()).optional(),
    limit: z.number().int().positive().max(10000).default(100),
    account: z.string().optional(),
    client_login: z.string().optional().describe("Yandex Direct agency client login for sub-client access (optional)"),
  })
  .refine(
    (v) =>
      (v.ad_group_ids !== undefined && v.ad_group_ids.length > 0) ||
      (v.campaign_ids !== undefined && v.campaign_ids.length > 0) ||
      (v.ids !== undefined && v.ids.length > 0),
    {
      message: "Provide at least one filter: ad_group_ids, campaign_ids, or ids.",
    },
  );

export async function runDirectListKeywords(input: z.input<typeof InputSchema>) {
  const parsed = InputSchema.parse(input);
  const selectionCriteria: Record<string, unknown> = {};
  if (parsed.ad_group_ids && parsed.ad_group_ids.length > 0) selectionCriteria.AdGroupIds = parsed.ad_group_ids;
  if (parsed.campaign_ids && parsed.campaign_ids.length > 0) selectionCriteria.CampaignIds = parsed.campaign_ids;
  if (parsed.states) selectionCriteria.States = parsed.states;
  if (parsed.statuses) selectionCriteria.Statuses = parsed.statuses;
  if (parsed.ids && parsed.ids.length > 0) selectionCriteria.Ids = parsed.ids;
  if (parsed.keyword_text) selectionCriteria.KeywordTexts = parsed.keyword_text;

  logger.debug("list_keywords starting", {
    adGroupCount: parsed.ad_group_ids?.length ?? 0,
    campaignCount: parsed.campaign_ids?.length ?? 0,
    idCount: parsed.ids?.length ?? 0,
    limit: parsed.limit,
    api_version: "v5",
  });

  try {
    const res = await fetchDirectPaginated({
      endpoint: "/json/v5/keywords",
      resultKey: "Keywords",
      selectionCriteria,
      params: { FieldNames: [...KEYWORD_FIELD_NAMES] },
      maxTotal: parsed.limit,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok) {
      logger.error("list_keywords failed", {
        status: res.status,
        chunks: res.chunks,
        totalFetched: res.totalFetched,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ ok: false, status: res.status, body: res.error }, null, 2),
          },
        ],
      };
    }

    logger.info("list_keywords completed", {
      totalFetched: res.totalFetched,
      chunks: res.chunks,
      truncated: res.truncated,
    });

    const payload = {
      ok: true,
      status: 200,
      data: { result: { Keywords: res.items } },
      meta: {
        chunks: res.chunks,
        total_fetched: res.totalFetched,
        truncated: res.truncated,
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  } catch (e) {
    logger.error("list_keywords threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
