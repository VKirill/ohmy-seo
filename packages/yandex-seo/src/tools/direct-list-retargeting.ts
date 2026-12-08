import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-refs");

const RETARGETING_FIELD_NAMES = [
  "Id",
  "Name",
  "Type",
  "Description",
  "Rules",
  "AvailableForTargetsInAdGroupTypes",
] as const;

export const DirectListRetargetingInputSchema = z.object({
  ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Filter by specific retargeting list IDs (optional)"),
  types: z
    .array(z.enum(["RETARGETING", "AUDIENCE"]))
    .min(1)
    .optional()
    .describe("Filter by retargeting list type: RETARGETING or AUDIENCE (optional)"),
  limit: z
    .number()
    .int()
    .positive()
    .max(10000)
    .default(100)
    .describe("Maximum number of retargeting lists to return (default 100, max 10000)"),
  account: z.string().min(1).optional().describe("Account label from list_accounts (optional if default is configured)"),
  client_login: z.string().min(1).optional().describe("Yandex Direct agency client login for sub-client access (optional)"),
});

function mcpJson(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true as const } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

export async function runDirectListRetargeting(input: z.input<typeof DirectListRetargetingInputSchema>) {
  const parsed = DirectListRetargetingInputSchema.parse(input);

  const selectionCriteria: Record<string, unknown> = {};
  if (parsed.ids && parsed.ids.length > 0) selectionCriteria.Ids = parsed.ids;
  if (parsed.types && parsed.types.length > 0) selectionCriteria.Types = parsed.types;

  logger.debug("list_retargeting starting", {
    idCount: parsed.ids?.length ?? 0,
    types: parsed.types ?? null,
    limit: parsed.limit,
  });

  try {
    const res = await fetchDirectPaginated<Record<string, unknown>>({
      endpoint: "/json/v5/retargetinglists",
      resultKey: "RetargetingLists",
      ...(Object.keys(selectionCriteria).length > 0 ? { selectionCriteria } : {}),
      params: { FieldNames: [...RETARGETING_FIELD_NAMES] },
      maxTotal: parsed.limit,
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok) {
      logger.error("list_retargeting failed", {
        status: res.status,
        chunks: res.chunks,
        error: res.error,
      });
      return mcpJson(
        {
          ok: false,
          status: res.status,
          body: res.error,
          ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
        },
        true,
      );
    }

    logger.info("list_retargeting completed", {
      count: res.items.length,
      truncated: res.truncated,
    });

    return mcpJson({
      ok: true,
      count: res.items.length,
      truncated: res.truncated,
      retargeting_lists: res.items,
      ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
    });
  } catch (e) {
    logger.error("list_retargeting threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
