import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { executeApiCall } from "../lib/api-gateway.js";
import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-refs");

const DICTIONARY_VALUES = [
  "Currencies",
  "GeoRegions",
  "TimeZones",
  "Interests",
  "AudienceCriteriaTypes",
  "Sitelinks",
  "AdExtensions",
] as const;

type DictionaryChoice = (typeof DICTIONARY_VALUES)[number];

const STANDARD_DICTIONARIES = new Set<DictionaryChoice>([
  "Currencies",
  "GeoRegions",
  "TimeZones",
  "Interests",
  "AudienceCriteriaTypes",
]);

export const DirectDictionariesInputSchema = z.object({
  dictionary: z
    .enum(DICTIONARY_VALUES)
    .describe(
      "Dictionary or reference set to query: Currencies, GeoRegions, TimeZones, Interests, AudienceCriteriaTypes, Sitelinks, or AdExtensions",
    ),
  query: z
    .string()
    .min(1)
    .optional()
    .describe("Case-insensitive substring search (e.g. 'Ижевск' or 'Поволжье' for GeoRegions)"),
  ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Filter Sitelinks/AdExtensions (or standard items by ID) by specific IDs"),
  limit: z
    .number()
    .int()
    .positive()
    .max(500)
    .default(50)
    .describe("Maximum number of items to return (default 50, max 500)"),
  account: z.string().min(1).optional().describe("Account label from list_accounts (optional if default is configured)"),
  client_login: z.string().min(1).optional().describe("Yandex Direct agency client login for sub-client access (optional)"),
});

interface GeoRegionRecord {
  GeoRegionId: number;
  GeoRegionName?: string;
  GeoRegionType?: string;
  ParentId?: number | null;
  [key: string]: unknown;
}

interface GeoParentNode {
  GeoRegionId: number;
  GeoRegionName?: string;
  GeoRegionType?: string;
}

function mcpJson(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true as const } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function valueContainsQuery(value: unknown, needleLower: string): boolean {
  if (typeof value === "string") {
    return value.toLowerCase().includes(needleLower);
  }
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsQuery(item, needleLower));
  }
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      valueContainsQuery(v, needleLower),
    );
  }
  return false;
}

function extractItemId(item: Record<string, unknown>): number | undefined {
  const raw = item.GeoRegionId ?? item.InterestId ?? item.Id;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function resolveGeoParentChain(
  region: GeoRegionRecord,
  byId: Map<number, GeoRegionRecord>,
): GeoParentNode[] {
  const chain: GeoParentNode[] = [];
  const visited = new Set<number>([region.GeoRegionId]);
  let currentParentId = region.ParentId;

  for (let depth = 0; depth < 25; depth++) {
    if (typeof currentParentId !== "number" || !Number.isFinite(currentParentId)) {
      break;
    }
    if (visited.has(currentParentId)) {
      break;
    }
    visited.add(currentParentId);
    const parent = byId.get(currentParentId);
    if (!parent) {
      break;
    }
    chain.push({
      GeoRegionId: parent.GeoRegionId,
      GeoRegionName: parent.GeoRegionName,
      GeoRegionType: parent.GeoRegionType,
    });
    currentParentId = parent.ParentId;
  }

  return chain.reverse();
}

export async function runDirectDictionaries(input: z.input<typeof DirectDictionariesInputSchema>) {
  const parsed = DirectDictionariesInputSchema.parse(input);
  const warnings: string[] = [];

  logger.debug("dictionaries starting", {
    dictionary: parsed.dictionary,
    hasQuery: Boolean(parsed.query),
    idCount: parsed.ids?.length ?? 0,
    limit: parsed.limit,
  });

  try {
    if (STANDARD_DICTIONARIES.has(parsed.dictionary)) {
      const res = await executeApiCall({
        apiName: "direct",
        endpoint: "/json/v5/dictionaries",
        method: "POST",
        body: {
          method: "get",
          params: { DictionaryNames: [parsed.dictionary] },
        },
        account: parsed.account,
        client_login: parsed.client_login,
      });

      if (!res.ok) {
        const errBody =
          res.body && typeof res.body === "object" && "error" in res.body
            ? (res.body as { error: unknown }).error
            : res.body;
        return mcpJson({ ok: false, status: res.status, body: errBody, warnings }, true);
      }

      const dataObj = res.data as {
        error?: unknown;
        result?: Record<string, unknown>;
      } | undefined;

      if (dataObj?.error) {
        return mcpJson({ ok: false, status: res.status, body: dataObj.error, warnings }, true);
      }

      const rawList = dataObj?.result?.[parsed.dictionary];
      const allItems = Array.isArray(rawList)
        ? (rawList as Array<Record<string, unknown>>)
        : [];

      const geoMap = new Map<number, GeoRegionRecord>();
      if (parsed.dictionary === "GeoRegions") {
        for (const item of allItems) {
          const geo = item as GeoRegionRecord;
          if (typeof geo.GeoRegionId === "number") {
            geoMap.set(geo.GeoRegionId, geo);
          }
        }
      }

      let matched = allItems;
      if (parsed.ids && parsed.ids.length > 0) {
        const idSet = new Set(parsed.ids);
        matched = matched.filter((item) => {
          const itemId = extractItemId(item);
          return itemId !== undefined && idSet.has(itemId);
        });
      }
      if (parsed.query) {
        const needle = parsed.query.trim().toLowerCase();
        if (needle.length > 0) {
          matched = matched.filter((item) => valueContainsQuery(item, needle));
        }
      }

      const sliced = matched.slice(0, parsed.limit);
      const outputItems =
        parsed.dictionary === "GeoRegions"
          ? sliced.map((item) => {
              const geo = item as GeoRegionRecord;
              return {
                ...geo,
                parent_chain: resolveGeoParentChain(geo, geoMap),
              };
            })
          : sliced;

      logger.info("dictionaries completed", {
        dictionary: parsed.dictionary,
        totalMatched: matched.length,
        returned: outputItems.length,
      });

      return mcpJson({
        ok: true,
        dictionary: parsed.dictionary,
        total_matched: matched.length,
        returned: outputItems.length,
        items: outputItems,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }

    // Sitelinks or AdExtensions via fetchDirectPaginated
    const isSitelinks = parsed.dictionary === "Sitelinks";
    const selectionCriteria =
      parsed.ids && parsed.ids.length > 0 ? { Ids: parsed.ids } : undefined;

    const res = await fetchDirectPaginated<Record<string, unknown>>({
      endpoint: isSitelinks ? "/json/v5/sitelinks" : "/json/v5/adextensions",
      resultKey: isSitelinks ? "SitelinksSets" : "AdExtensions",
      ...(selectionCriteria ? { selectionCriteria } : {}),
      params: isSitelinks
        ? { FieldNames: ["Id", "Sitelinks"] }
        : {
            FieldNames: ["Id", "Type", "State", "Status", "StatusClarification"],
            CalloutFieldNames: ["CalloutText"],
          },
      maxTotal: parsed.query ? 10000 : parsed.limit,
      account: parsed.account,
      client_login: parsed.client_login,
    });
    warnings.push(...res.warnings);

    if (!res.ok) {
      logger.error("dictionaries reference fetch failed", {
        dictionary: parsed.dictionary,
        status: res.status,
        error: res.error,
      });
      return mcpJson({ ok: false, status: res.status, body: res.error, warnings }, true);
    }

    let matched = res.items;
    if (parsed.query) {
      const needle = parsed.query.trim().toLowerCase();
      if (needle.length > 0) {
        matched = matched.filter((item) => valueContainsQuery(item, needle));
      }
    }

    const outputItems = matched.slice(0, parsed.limit);

    logger.info("dictionaries reference completed", {
      dictionary: parsed.dictionary,
      totalMatched: matched.length,
      returned: outputItems.length,
    });

    return mcpJson({
      ok: true,
      dictionary: parsed.dictionary,
      total_matched: matched.length,
      returned: outputItems.length,
      items: outputItems,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  } catch (e) {
    logger.error("dictionaries threw error", {
      dictionary: parsed.dictionary,
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
