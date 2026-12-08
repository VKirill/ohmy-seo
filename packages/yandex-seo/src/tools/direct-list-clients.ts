import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { executeApiCall } from "../lib/api-gateway.js";
import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-refs");

const AGENCY_CLIENT_FIELD_NAMES = [
  "Login",
  "ClientInfo",
  "Currency",
  "Archived",
  "Type",
  "CreatedAt",
] as const;

const DIRECT_CLIENT_FIELD_NAMES = [
  "Login",
  "ClientInfo",
  "Currency",
  "Archived",
  "Type",
] as const;

// Direct error codes returned by AgencyClients.get when the token belongs to
// a standalone advertiser rather than an agency account:
// 53 = Authorization error / not an agency, 58 = Incomplete registration / wrong account type,
// 152 = Insufficient rights / not an agency representative.
const NON_AGENCY_ERROR_CODES = new Set([53, 58, 152]);

export const DirectListClientsInputSchema = z.object({
  archived: z
    .enum(["YES", "NO"])
    .optional()
    .describe("Filter clients by archived status ('YES' or 'NO', optional)"),
  query: z
    .string()
    .min(1)
    .optional()
    .describe("Optional case-insensitive substring filter on Login or ClientInfo"),
  limit: z
    .number()
    .int()
    .positive()
    .max(10000)
    .default(100)
    .describe("Maximum number of clients to return (default 100, max 10000)"),
  account: z.string().min(1).optional().describe("Account label from list_accounts (optional if default is configured)"),
});

interface DirectClientItem {
  Login?: string;
  ClientInfo?: string;
  Currency?: string;
  Archived?: string;
  Type?: string;
  CreatedAt?: string;
  [key: string]: unknown;
}

function mcpJson(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true as const } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function extractErrorCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("error_code" in error)) return undefined;
  const code = Number((error as { error_code?: unknown }).error_code);
  return Number.isFinite(code) ? code : undefined;
}

function filterClients(
  clients: DirectClientItem[],
  archived?: "YES" | "NO",
  query?: string,
): DirectClientItem[] {
  let result = clients;
  if (archived) {
    result = result.filter((c) => c.Archived === undefined || c.Archived === archived);
  }
  if (query) {
    const needle = query.trim().toLowerCase();
    if (needle.length > 0) {
      result = result.filter((c) => {
        const login = typeof c.Login === "string" ? c.Login.toLowerCase() : "";
        const info = typeof c.ClientInfo === "string" ? c.ClientInfo.toLowerCase() : "";
        return login.includes(needle) || info.includes(needle);
      });
    }
  }
  return result;
}

export async function runDirectListClients(input: z.input<typeof DirectListClientsInputSchema>) {
  const parsed = DirectListClientsInputSchema.parse(input);
  const warnings: string[] = [];

  logger.debug("list_clients starting", {
    archived: parsed.archived ?? null,
    hasQuery: Boolean(parsed.query),
    limit: parsed.limit,
  });

  try {
    const selectionCriteria: Record<string, unknown> = {};
    if (parsed.archived) {
      selectionCriteria.Archived = parsed.archived;
    }

    const agencyRes = await fetchDirectPaginated<DirectClientItem>({
      endpoint: "/json/v5/agencyclients",
      resultKey: "Clients",
      ...(Object.keys(selectionCriteria).length > 0 ? { selectionCriteria } : {}),
      params: { FieldNames: [...AGENCY_CLIENT_FIELD_NAMES] },
      maxTotal: parsed.query ? 10000 : parsed.limit,
      account: parsed.account,
    });
    warnings.push(...agencyRes.warnings);

    const agencyErrCode = agencyRes.ok ? undefined : extractErrorCode(agencyRes.error);
    const shouldFallback =
      (agencyRes.ok && agencyRes.items.length === 0) ||
      (!agencyRes.ok && agencyErrCode !== undefined && NON_AGENCY_ERROR_CODES.has(agencyErrCode));

    if (!agencyRes.ok && !shouldFallback) {
      logger.error("list_clients agencyclients.get failed", {
        status: agencyRes.status,
        error: agencyRes.error,
      });
      return mcpJson(
        { ok: false, status: agencyRes.status, body: agencyRes.error, warnings },
        true,
      );
    }

    if (!shouldFallback && agencyRes.ok) {
      const filtered = filterClients(agencyRes.items, parsed.archived, parsed.query).slice(0, parsed.limit);
      logger.info("list_clients completed (agency)", {
        totalFetched: agencyRes.items.length,
        returned: filtered.length,
      });
      return mcpJson({
        ok: true,
        account_kind: "agency",
        count: filtered.length,
        clients: filtered,
        warnings,
      });
    }

    if (agencyRes.ok) {
      warnings.push("AgencyClients.get returned an empty list; fell back to /json/v5/clients.");
    } else {
      warnings.push(
        `AgencyClients.get returned error code ${agencyErrCode} (non-agency account); fell back to /json/v5/clients.`,
      );
    }

    // Clients.get takes FieldNames only (no SelectionCriteria or Page in Direct v5).
    const clientsRes = await executeApiCall({
      apiName: "direct",
      endpoint: "/json/v5/clients",
      method: "POST",
      body: {
        method: "get",
        params: { FieldNames: [...DIRECT_CLIENT_FIELD_NAMES] },
      },
      account: parsed.account,
    });

    if (!clientsRes.ok) {
      logger.error("list_clients fallback /json/v5/clients failed", {
        status: clientsRes.status,
      });
      const errBody =
        clientsRes.body && typeof clientsRes.body === "object" && "error" in clientsRes.body
          ? (clientsRes.body as { error: unknown }).error
          : clientsRes.body;
      return mcpJson({ ok: false, status: clientsRes.status, body: errBody, warnings }, true);
    }

    const dataObj = clientsRes.data as { error?: unknown; result?: { Clients?: DirectClientItem[] } } | undefined;
    if (dataObj?.error) {
      return mcpJson({ ok: false, status: clientsRes.status, body: dataObj.error, warnings }, true);
    }

    const rawClients = Array.isArray(dataObj?.result?.Clients) ? dataObj.result.Clients : [];
    const filtered = filterClients(rawClients, parsed.archived, parsed.query).slice(0, parsed.limit);

    logger.info("list_clients completed (direct)", {
      totalFetched: rawClients.length,
      returned: filtered.length,
    });

    return mcpJson({
      ok: true,
      account_kind: "direct",
      count: filtered.length,
      clients: filtered,
      warnings,
    });
  } catch (e) {
    logger.error("list_clients threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
