import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { executeApiCall } from "../lib/api-gateway.js";
import { ConfirmGateError, requireConfirmGate } from "../lib/api/confirm-gate.js";
import {
  DIRECT_MAX_CAMPAIGN_IDS,
  chunkArray,
  createStderrLogger,
  fetchDirectPaginated,
} from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-excluded-sites");

export const DIRECT_MAX_EXCLUDED_SITES = 1000;

export const DirectExcludedSitesInputSchema = z.object({
  mode: z
    .enum(["get", "append", "remove", "replace"])
    .describe(
      "Operation mode: 'get' (read-only), 'append' (add sites without overwriting), 'remove' (delete specific sites), 'replace' (overwrite entire ExcludedSites list)",
    ),
  campaign_ids: z
    .array(z.number().int().positive())
    .min(1)
    .describe("Target campaign IDs (supports both ЕПК UNIFIED_CAMPAIGN and classic campaigns)"),
  sites: z
    .array(z.string())
    .optional()
    .describe("Domains or SSP/network site identifiers (required for 'append', 'remove', 'replace'; trimmed and lowercased)"),
  confirm: z
    .boolean()
    .default(false)
    .describe("Must be true to execute live mutations; false/omitted returns a dry-run preview"),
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
});

export type DirectExcludedSitesInput = z.input<typeof DirectExcludedSitesInputSchema>;
type ParsedInput = z.infer<typeof DirectExcludedSitesInputSchema>;

type DirectCampaignEndpoint = "/json/v501/campaigns" | "/json/v5/campaigns";

interface DirectCampaignRecord {
  Id?: number | string;
  Name?: string;
  Type?: string;
  ExcludedSites?: unknown;
}

interface NormalizedCampaign {
  campaign_id: number;
  name: string;
  type: string;
  sites: string[];
}

interface CampaignPlan {
  campaign_id: number;
  name: string;
  type: string;
  endpoint: DirectCampaignEndpoint;
  before_sites: string[];
  after_sites: string[];
  before_count: number;
  added: string[];
  removed: string[];
  after_count: number;
  remaining_capacity: number;
}

interface DirectNotice {
  Code?: number;
  Message?: string;
  Details?: string;
}

function mcpJson(payload: Record<string, unknown>, isError = false) {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function dedupeNumbers(values: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

function extractExcludedSites(raw: unknown): string[] {
  const arr = Array.isArray(raw)
    ? raw
    : isPlainObject(raw) && Array.isArray(raw.Items)
      ? raw.Items
      : [];
  const out: string[] = [];
  for (const item of arr) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length > 0) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

function normalizeSitesInput(rawSites: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const site of rawSites) {
    const normalized = site.trim().toLowerCase();
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function resolveUpdateEndpoint(campaignType: string): DirectCampaignEndpoint {
  const upper = campaignType.trim().toUpperCase();
  if (upper === "UNIFIED_CAMPAIGN" || upper === "UNIFIED_PERFORMANCE_CAMPAIGN") {
    return "/json/v501/campaigns";
  }
  return "/json/v5/campaigns";
}

async function fetchCampaignsWithFallback(
  parsed: ParsedInput,
  campaignIds: readonly number[],
): Promise<
  | { ok: true; campaigns: NormalizedCampaign[]; warnings: string[] }
  | { ok: false; error: unknown; warnings: string[] }
> {
  const warnings: string[] = [];
  const byId = new Map<number, NormalizedCampaign>();

  const recordItems = (items: readonly DirectCampaignRecord[]) => {
    for (const item of items) {
      const id = Number(item.Id);
      if (Number.isInteger(id) && id > 0) {
        byId.set(id, {
          campaign_id: id,
          name: typeof item.Name === "string" ? item.Name : String(item.Id ?? ""),
          type: typeof item.Type === "string" ? item.Type : "UNKNOWN",
          sites: extractExcludedSites(item.ExcludedSites),
        });
      }
    }
  };

  const primaryRes = await fetchDirectPaginated<DirectCampaignRecord>({
    endpoint: "/json/v501/campaigns",
    resultKey: "Campaigns",
    selectionCriteria: { Ids: [...campaignIds] },
    params: { FieldNames: ["Id", "Name", "Type", "ExcludedSites"] },
    account: parsed.account,
    client_login: parsed.client_login,
  });
  warnings.push(...primaryRes.warnings);

  if (primaryRes.ok) {
    recordItems(primaryRes.items);
  } else {
    logger.warn("Primary /json/v501/campaigns read failed; falling back to /json/v5/campaigns", {
      status: primaryRes.status,
    });
  }

  const missingIds = campaignIds.filter((id) => !byId.has(id));
  if (!primaryRes.ok || missingIds.length > 0) {
    const fallbackIds = primaryRes.ok ? missingIds : [...campaignIds];
    const fallbackRes = await fetchDirectPaginated<DirectCampaignRecord>({
      endpoint: "/json/v5/campaigns",
      resultKey: "Campaigns",
      selectionCriteria: { Ids: fallbackIds },
      params: { FieldNames: ["Id", "Name", "Type", "ExcludedSites"] },
      account: parsed.account,
      client_login: parsed.client_login,
    });
    warnings.push(...fallbackRes.warnings);

    if (fallbackRes.ok) {
      recordItems(fallbackRes.items);
    } else if (!primaryRes.ok) {
      return {
        ok: false,
        error: fallbackRes.error,
        warnings,
      };
    }
  }

  const campaigns: NormalizedCampaign[] = [];
  for (const id of campaignIds) {
    const camp = byId.get(id);
    if (camp) {
      campaigns.push(camp);
    }
  }

  return { ok: true, campaigns, warnings };
}

function buildCampaignPlan(
  camp: NormalizedCampaign,
  mode: "append" | "remove" | "replace",
  normalizedSites: readonly string[],
): CampaignPlan {
  const beforeSites = camp.sites;
  const beforeLower = new Set(beforeSites.map((s) => s.trim().toLowerCase()));
  const inputSet = new Set(normalizedSites);

  let afterSites: string[];
  if (mode === "append") {
    const seen = new Set(beforeLower);
    const additions: string[] = [];
    for (const site of normalizedSites) {
      if (!seen.has(site)) {
        seen.add(site);
        additions.push(site);
      }
    }
    afterSites = [...beforeSites, ...additions];
  } else if (mode === "remove") {
    afterSites = beforeSites.filter((s) => !inputSet.has(s.trim().toLowerCase()));
  } else {
    afterSites = [...normalizedSites];
  }

  const afterLower = new Set(afterSites.map((s) => s.trim().toLowerCase()));
  const added = afterSites.filter((s) => !beforeLower.has(s.trim().toLowerCase()));
  const removed = beforeSites.filter((s) => !afterLower.has(s.trim().toLowerCase()));

  return {
    campaign_id: camp.campaign_id,
    name: camp.name,
    type: camp.type,
    endpoint: resolveUpdateEndpoint(camp.type),
    before_sites: beforeSites,
    after_sites: afterSites,
    before_count: beforeSites.length,
    added,
    removed,
    after_count: afterSites.length,
    remaining_capacity: Math.max(0, DIRECT_MAX_EXCLUDED_SITES - afterSites.length),
  };
}

async function executeEndpointUpdates(
  endpoint: DirectCampaignEndpoint,
  plans: readonly CampaignPlan[],
  parsed: ParsedInput,
): Promise<Map<number, Record<string, unknown>>> {
  const resultMap = new Map<number, Record<string, unknown>>();

  for (const chunk of chunkArray(plans, DIRECT_MAX_CAMPAIGN_IDS)) {
    const res = await executeApiCall({
      apiName: "direct",
      endpoint,
      method: "POST",
      body: {
        method: "update",
        params: {
          Campaigns: chunk.map((plan) => ({
            Id: plan.campaign_id,
            ExcludedSites: { Items: plan.after_sites },
          })),
        },
      },
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok || (isPlainObject(res.data) && res.data.error != null)) {
      const details = !res.ok ? res.body : (res.data as Record<string, unknown>).error;
      logger.error("Campaigns.update ExcludedSites failed", {
        endpoint,
        status: res.status,
        details,
      });
      for (const plan of chunk) {
        resultMap.set(plan.campaign_id, {
          campaign_id: plan.campaign_id,
          name: plan.name,
          type: plan.type,
          endpoint,
          ok: false,
          before_count: plan.before_count,
          after_count: plan.after_count,
          remaining_capacity: plan.remaining_capacity,
          Errors: [{ Message: "Campaigns.update request failed", Details: details }],
          Warnings: [],
        });
      }
      continue;
    }

    const resultObj =
      isPlainObject(res.data) && isPlainObject(res.data.result) ? res.data.result : undefined;
    const rawUpdateResults = Array.isArray(resultObj?.UpdateResults)
      ? (resultObj.UpdateResults as Array<Record<string, unknown>>)
      : [];

    for (let idx = 0; idx < chunk.length; idx++) {
      const plan = chunk[idx];
      const matched =
        rawUpdateResults.find((entry) => Number(entry?.Id) === plan.campaign_id) ??
        (rawUpdateResults.length === chunk.length ? rawUpdateResults[idx] : undefined);

      const itemErrors = Array.isArray(matched?.Errors) ? (matched.Errors as DirectNotice[]) : [];
      const itemWarnings = Array.isArray(matched?.Warnings)
        ? (matched.Warnings as DirectNotice[])
        : [];

      resultMap.set(plan.campaign_id, {
        campaign_id: plan.campaign_id,
        name: plan.name,
        type: plan.type,
        endpoint,
        ok: matched !== undefined && itemErrors.length === 0,
        before_count: plan.before_count,
        after_count: plan.after_count,
        added_count: plan.added.length,
        removed_count: plan.removed.length,
        remaining_capacity: plan.remaining_capacity,
        Errors: itemErrors,
        Warnings: itemWarnings,
      });
    }
  }

  return resultMap;
}

/**
 * Safely read and mutate RSYA `ExcludedSites` across one or more Direct campaigns.
 * Enforces the 1,000-site per-campaign cap, previews changes when `confirm !== true`,
 * and routes `UNIFIED_CAMPAIGN` vs classic campaign updates to `/json/v501/campaigns`
 * or `/json/v5/campaigns`.
 */
export async function runDirectExcludedSites(input: DirectExcludedSitesInput) {
  const parsed = DirectExcludedSitesInputSchema.parse(input);
  const campaignIds = dedupeNumbers(parsed.campaign_ids);

  try {
    const readRes = await fetchCampaignsWithFallback(parsed, campaignIds);
    if (!readRes.ok) {
      return mcpJson(
        {
          mode: parsed.mode,
          ok: false,
          error: "CAMPAIGNS_READ_FAILED",
          details: readRes.error,
          warnings: readRes.warnings,
        },
        true,
      );
    }

    const warnings = [...readRes.warnings];
    const foundIds = new Set(readRes.campaigns.map((c) => c.campaign_id));
    const missingIds = campaignIds.filter((id) => !foundIds.has(id));

    if (parsed.mode === "get") {
      if (missingIds.length > 0) {
        warnings.push(`Campaign IDs not found: ${missingIds.join(", ")}.`);
      }
      return mcpJson({
        mode: "get",
        ok: true,
        max_sites_per_campaign: DIRECT_MAX_EXCLUDED_SITES,
        campaigns: readRes.campaigns.map((c) => ({
          campaign_id: c.campaign_id,
          name: c.name,
          type: c.type,
          count: c.sites.length,
          remaining_capacity: Math.max(0, DIRECT_MAX_EXCLUDED_SITES - c.sites.length),
          sites: c.sites,
        })),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }

    if (missingIds.length > 0) {
      return mcpJson(
        {
          mode: parsed.mode,
          ok: false,
          error: "CAMPAIGNS_NOT_FOUND",
          missing_campaign_ids: missingIds,
          warnings,
        },
        true,
      );
    }

    if (parsed.sites === undefined) {
      throw new Error(`mode='${parsed.mode}' requires a 'sites' array.`);
    }

    const normalizedSites = normalizeSitesInput(parsed.sites);
    if ((parsed.mode === "append" || parsed.mode === "remove") && normalizedSites.length === 0) {
      return mcpJson(
        {
          mode: parsed.mode,
          ok: false,
          error: "NO_VALID_SITES",
          message: `mode='${parsed.mode}' requires at least one non-empty site entry.`,
          warnings,
        },
        true,
      );
    }

    const plans = readRes.campaigns.map((camp) =>
      buildCampaignPlan(camp, parsed.mode as "append" | "remove" | "replace", normalizedSites),
    );

    const offendingCampaigns = plans.filter((p) => p.after_count > DIRECT_MAX_EXCLUDED_SITES);
    if (offendingCampaigns.length > 0) {
      logger.warn("ExcludedSites cap exceeded; blocking write", {
        offendingIds: offendingCampaigns.map((c) => c.campaign_id),
      });
      return mcpJson(
        {
          ok: false,
          error: "EXCLUDED_SITES_CAP_EXCEEDED",
          max_sites: DIRECT_MAX_EXCLUDED_SITES,
          offending_campaigns: offendingCampaigns.map((c) => ({
            campaign_id: c.campaign_id,
            name: c.name,
            type: c.type,
            before_count: c.before_count,
            after_count: c.after_count,
            excess: c.after_count - DIRECT_MAX_EXCLUDED_SITES,
          })),
          warnings,
        },
        true,
      );
    }

    if (parsed.confirm !== true) {
      return mcpJson({
        dry_run: true,
        mode: parsed.mode,
        max_sites_per_campaign: DIRECT_MAX_EXCLUDED_SITES,
        preview: plans.map((p) => ({
          campaign_id: p.campaign_id,
          name: p.name,
          type: p.type,
          endpoint: p.endpoint,
          before_count: p.before_count,
          added: p.added,
          removed: p.removed,
          after_count: p.after_count,
          remaining_capacity: p.remaining_capacity,
        })),
        warnings,
      });
    }

    try {
      requireConfirmGate({ confirm: parsed.confirm, acknowledge_live: "" }, { expectedAck: "" });
    } catch (err) {
      if (err instanceof ConfirmGateError) {
        return mcpJson({
          ok: false,
          error: err.code,
          message: err.message,
        });
      }
      throw err;
    }

    const v501Plans = plans.filter((p) => p.endpoint === "/json/v501/campaigns");
    const v5Plans = plans.filter((p) => p.endpoint === "/json/v5/campaigns");

    const resultsById = new Map<number, Record<string, unknown>>();
    if (v501Plans.length > 0) {
      const v501Res = await executeEndpointUpdates("/json/v501/campaigns", v501Plans, parsed);
      for (const [id, entry] of v501Res) resultsById.set(id, entry);
    }
    if (v5Plans.length > 0) {
      const v5Res = await executeEndpointUpdates("/json/v5/campaigns", v5Plans, parsed);
      for (const [id, entry] of v5Res) resultsById.set(id, entry);
    }

    const results = plans.map((p) => resultsById.get(p.campaign_id)!);
    const allOk = results.every((r) => r.ok === true);

    return mcpJson(
      {
        mode: parsed.mode,
        ok: allOk,
        max_sites_per_campaign: DIRECT_MAX_EXCLUDED_SITES,
        results,
        warnings,
      },
      !allOk,
    );
  } catch (err) {
    logger.error("direct-excluded-sites failed", {
      mode: parsed.mode,
      error: err instanceof Error ? err.message : String(err),
    });
    return errorToMcpContent(err);
  }
}
