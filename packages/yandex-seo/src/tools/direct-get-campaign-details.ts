import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";
import { isDirectAccessDenied } from "../lib/api/direct-access.js";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";

const logger = createStderrLogger("direct-read");

/**
 * Read campaign-level settings that no other read tool exposes: bidding strategy,
 * linked Metrika counters, optimisation goals (PriorityGoals) and attribution model.
 *
 * yandex_direct_list_campaigns deliberately returns a narrow field set, and the
 * generic yandex_direct_api gateway requires the caller to hand-build the payload —
 * which is exactly where clients that stringify `body` used to fail. This wrapper
 * builds the campaigns.get payload server-side, so it works from any client.
 */
const DEFAULT_FIELD_NAMES = [
  "Id",
  "Name",
  "Type",
  "Status",
  "State",
  "StatusPayment",
  "StatusClarification",
  "StartDate",
  "EndDate",
  "Currency",
  "DailyBudget",
  "Funds",
  "TimeTargeting",
  "TimeZone",
];

const DEFAULT_TYPED_FIELD_NAMES = [
  "BiddingStrategy",
  "Settings",
  "CounterIds",
  "PriorityGoals",
  "AttributionModel",
];

const V5_PLACEMENT_FIELD_NAMES = ["SearchResults", "ProductGallery", "DynamicPlaces"];
const V501_PLACEMENT_FIELD_NAMES = [
  "SearchResults",
  "ProductGallery",
  "DynamicPlaces",
  "Maps",
  "SearchOrganizationList",
];

const InputSchema = z.object({
  ids: z.array(z.number()).optional(),
  states: z
    .array(z.enum(["ON", "OFF", "SUSPENDED", "ENDED", "CONVERTED", "ARCHIVED"]))
    .optional(),
  types: z.array(z.string()).optional(),
  limit: z.number().int().positive().max(1000).default(100),
  api_version: z.enum(["auto", "v5", "v501"]).default("v5"),
  field_names: z.array(z.string()).optional(),
  typed_field_names: z.array(z.string()).optional(),
  include_negative_keywords: z.boolean().optional(),
  include_excluded_sites: z.boolean().optional(),
  account: z.string().min(1).optional(),
  client_login: z.string().min(1).optional(),
});

function resolveFieldNames(parsed: z.infer<typeof InputSchema>): string[] {
  if (parsed.field_names) return parsed.field_names;

  const fields = [...DEFAULT_FIELD_NAMES];
  const isSingleCampaign = parsed.ids?.length === 1;
  const includeExcluded =
    parsed.include_excluded_sites === true ||
    (parsed.include_excluded_sites === undefined && isSingleCampaign);
  const includeNegatives =
    parsed.include_negative_keywords === true ||
    (parsed.include_negative_keywords === undefined && isSingleCampaign);

  if (includeExcluded) fields.push("ExcludedSites");
  if (includeNegatives) fields.push("NegativeKeywords");
  return fields;
}

function buildCampaignParams(
  mode: "v5" | "v501" | "auto",
  fieldNames: string[],
  typedFieldNames: string[],
): Record<string, unknown> {
  if (mode === "v5") {
    return {
      FieldNames: fieldNames,
      TextCampaignFieldNames: typedFieldNames,
      TextCampaignSearchStrategyPlacementTypesFieldNames: V5_PLACEMENT_FIELD_NAMES,
    };
  }
  if (mode === "v501") {
    return {
      FieldNames: fieldNames,
      UnifiedCampaignFieldNames: typedFieldNames,
      UnifiedCampaignSearchStrategyPlacementTypesFieldNames: V501_PLACEMENT_FIELD_NAMES,
    };
  }
  return {
    FieldNames: fieldNames,
    UnifiedCampaignFieldNames: typedFieldNames,
    UnifiedCampaignSearchStrategyPlacementTypesFieldNames: V501_PLACEMENT_FIELD_NAMES,
    TextCampaignFieldNames: typedFieldNames,
    TextCampaignSearchStrategyPlacementTypesFieldNames: V5_PLACEMENT_FIELD_NAMES,
  };
}

function shouldFallbackToV5(status: number, error: unknown): boolean {
  if (status === 403 || status >= 500) return false;
  if (error && typeof error === "object" && "error_code" in error) {
    const code = Number((error as { error_code?: unknown }).error_code);
    if (isDirectAccessDenied(code)) return false;
  }
  return true;
}

export async function runDirectGetCampaignDetails(input: z.input<typeof InputSchema>) {
  const parsed = InputSchema.parse(input);

  const selectionCriteria: Record<string, unknown> = {};
  if (parsed.ids) selectionCriteria.Ids = parsed.ids;
  if (parsed.states) selectionCriteria.States = parsed.states;
  if (parsed.types) selectionCriteria.Types = parsed.types;

  const fieldNames = resolveFieldNames(parsed);
  const typedFieldNames = parsed.typed_field_names ?? DEFAULT_TYPED_FIELD_NAMES;

  logger.debug("get_campaign_details starting", {
    idCount: parsed.ids?.length ?? 0,
    stateCount: parsed.states?.length ?? 0,
    typeCount: parsed.types?.length ?? 0,
    limit: parsed.limit,
    api_version: parsed.api_version,
    includeNegativeKeywords: fieldNames.includes("NegativeKeywords"),
    includeExcludedSites: fieldNames.includes("ExcludedSites"),
  });

  try {
    const initialEndpoint = parsed.api_version === "v5" ? "/json/v5/campaigns" : "/json/v501/campaigns";
    let res = await fetchDirectPaginated({
      endpoint: initialEndpoint,
      resultKey: "Campaigns",
      selectionCriteria,
      params: buildCampaignParams(parsed.api_version, fieldNames, typedFieldNames),
      maxTotal: parsed.limit,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    let effectiveVersion: "v5" | "v501" = parsed.api_version === "v5" ? "v5" : "v501";
    let fallbackUsed = false;

    if (!res.ok && parsed.api_version === "auto" && shouldFallbackToV5(res.status, res.error)) {
      logger.warn("get_campaign_details v501 auto query rejected, falling back to v5", {
        status: res.status,
      });
      fallbackUsed = true;
      effectiveVersion = "v5";
      res = await fetchDirectPaginated({
        endpoint: "/json/v5/campaigns",
        resultKey: "Campaigns",
        selectionCriteria,
        params: buildCampaignParams("v5", fieldNames, typedFieldNames),
        maxTotal: parsed.limit,
        account: parsed.account,
        client_login: parsed.client_login,
      });
    }

    if (!res.ok) {
      logger.error("get_campaign_details failed", {
        status: res.status,
        api_version: effectiveVersion,
        fallbackUsed,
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

    logger.info("get_campaign_details completed", {
      totalFetched: res.totalFetched,
      chunks: res.chunks,
      truncated: res.truncated,
      api_version: effectiveVersion,
      fallbackUsed,
    });

    const payload = {
      ok: true,
      status: 200,
      data: { result: { Campaigns: res.items } },
      meta: {
        api_version: effectiveVersion,
        chunks: res.chunks,
        total_fetched: res.totalFetched,
        truncated: res.truncated,
        ...(fallbackUsed ? { fallback_used: true, fallback_from: "v501" } : {}),
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  } catch (e) {
    logger.error("get_campaign_details threw error", {
      api_version: parsed.api_version,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
