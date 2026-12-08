import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";

const logger = createStderrLogger("direct-read");

const ADGROUP_FIELD_NAMES = [
  "Id",
  "Name",
  "CampaignId",
  "Status",
  "Type",
  "RegionIds",
  "ServingStatus",
] as const;

const InputSchema = z.object({
  campaign_ids: z.array(z.number()).min(1),
  states: z.array(z.enum(["ON", "OFF", "SUSPENDED", "ENDED", "CONVERTED", "ARCHIVED"])).optional(),
  types: z.array(z.string()).optional(),
  statuses: z.array(z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED"])).optional(),
  ids: z.array(z.number()).optional(),
  limit: z.number().int().positive().max(10000).default(100),
  account: z.string().optional(),
  client_login: z.string().optional().describe("Yandex Direct agency client login for sub-client access (optional)"),
});

export async function runDirectListAdGroups(input: z.input<typeof InputSchema>) {
  const parsed = InputSchema.parse(input);
  const selectionCriteria: Record<string, unknown> = {
    CampaignIds: parsed.campaign_ids,
  };
  if (parsed.states) selectionCriteria.States = parsed.states;
  if (parsed.types) selectionCriteria.Types = parsed.types;
  if (parsed.statuses) selectionCriteria.Statuses = parsed.statuses;
  if (parsed.ids) selectionCriteria.Ids = parsed.ids;

  logger.debug("list_adgroups starting", {
    campaignCount: parsed.campaign_ids.length,
    idCount: parsed.ids?.length ?? 0,
    limit: parsed.limit,
    api_version: "v5",
  });

  try {
    const res = await fetchDirectPaginated({
      endpoint: "/json/v5/adgroups",
      resultKey: "AdGroups",
      selectionCriteria,
      params: { FieldNames: [...ADGROUP_FIELD_NAMES] },
      maxTotal: parsed.limit,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok) {
      logger.error("list_adgroups failed", {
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

    logger.info("list_adgroups completed", {
      totalFetched: res.totalFetched,
      chunks: res.chunks,
      truncated: res.truncated,
    });

    const payload = {
      ok: true,
      status: 200,
      data: { result: { AdGroups: res.items } },
      meta: {
        chunks: res.chunks,
        total_fetched: res.totalFetched,
        truncated: res.truncated,
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  } catch (e) {
    logger.error("list_adgroups threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
