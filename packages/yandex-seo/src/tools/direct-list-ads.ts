import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";
import { AdIds } from "../lib/ad-id.js";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";

const logger = createStderrLogger("direct-read");

const BASE_AD_FIELD_NAMES = [
  "Id",
  "AdGroupId",
  "CampaignId",
  "Status",
  "State",
  "Type",
  "StatusClarification",
] as const;

const TEXT_AD_FIELD_NAMES = ["Title", "Title2", "Text", "Href", "DisplayUrlPath"] as const;
const TEXT_IMAGE_AD_FIELD_NAMES = ["Title", "Title2", "Text", "Href", "AdImageHash"] as const;
const RESPONSIVE_AD_FIELD_NAMES = [
  "Titles",
  "Texts",
  "Href",
  "AdImageHashes",
  "SitelinkSetId",
  "AdExtensionIds",
  "VideoExtensionIds",
  "BusinessId",
] as const;

const InputSchema = z
  .object({
    ad_group_ids: z.array(z.number()).min(1).optional(),
    campaign_ids: z.array(z.number()).min(1).optional(),
    states: z.array(z.string()).optional(),
    statuses: z.array(z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED"])).optional(),
    types: z.array(z.string()).optional(),
    ids: AdIds.optional(),
    api_version: z.enum(["v5", "v501"]).default("v5"),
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

function normalizeAdIds(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return items.map((ad) => {
    if ("Id" in ad && ad.Id !== undefined && ad.Id !== null && typeof ad.Id !== "string") {
      return { ...ad, Id: String(ad.Id) };
    }
    return ad;
  });
}

export async function runDirectListAds(input: z.input<typeof InputSchema>) {
  const parsed = InputSchema.parse(input);
  const selectionCriteria: Record<string, unknown> = {};
  if (parsed.ad_group_ids && parsed.ad_group_ids.length > 0) selectionCriteria.AdGroupIds = parsed.ad_group_ids;
  if (parsed.campaign_ids && parsed.campaign_ids.length > 0) selectionCriteria.CampaignIds = parsed.campaign_ids;
  if (parsed.states) selectionCriteria.States = parsed.states;
  if (parsed.statuses) selectionCriteria.Statuses = parsed.statuses;
  if (parsed.types) selectionCriteria.Types = parsed.types;
  if (parsed.ids && parsed.ids.length > 0) selectionCriteria.Ids = parsed.ids;

  const isV501 = parsed.api_version === "v501";
  const endpoint = isV501 ? "/json/v501/ads" : "/json/v5/ads";
  const params: Record<string, unknown> = isV501
    ? {
        FieldNames: [...BASE_AD_FIELD_NAMES],
        ResponsiveAdFieldNames: [...RESPONSIVE_AD_FIELD_NAMES],
      }
    : {
        FieldNames: [...BASE_AD_FIELD_NAMES],
        TextAdFieldNames: [...TEXT_AD_FIELD_NAMES],
        TextImageAdFieldNames: [...TEXT_IMAGE_AD_FIELD_NAMES],
      };

  logger.debug("list_ads starting", {
    adGroupCount: parsed.ad_group_ids?.length ?? 0,
    campaignCount: parsed.campaign_ids?.length ?? 0,
    idCount: parsed.ids?.length ?? 0,
    limit: parsed.limit,
    api_version: parsed.api_version,
  });

  try {
    const res = await fetchDirectPaginated({
      endpoint,
      resultKey: "Ads",
      selectionCriteria,
      params,
      maxTotal: parsed.limit,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok) {
      logger.error("list_ads failed", {
        status: res.status,
        chunks: res.chunks,
        totalFetched: res.totalFetched,
        api_version: parsed.api_version,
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

    const ads = normalizeAdIds(res.items);

    logger.info("list_ads completed", {
      totalFetched: res.totalFetched,
      chunks: res.chunks,
      truncated: res.truncated,
      api_version: parsed.api_version,
    });

    const payload = {
      ok: true,
      status: 200,
      data: { result: { Ads: ads } },
      meta: {
        api_version: parsed.api_version,
        chunks: res.chunks,
        total_fetched: res.totalFetched,
        truncated: res.truncated,
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  } catch (e) {
    logger.error("list_ads threw error", {
      api_version: parsed.api_version,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
