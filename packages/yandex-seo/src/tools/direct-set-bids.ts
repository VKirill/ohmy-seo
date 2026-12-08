import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { executeApiCall } from "../lib/api-gateway.js";
import { ConfirmGateError, requireConfirmGate } from "../lib/api/confirm-gate.js";
import {
  DIRECT_MAX_OBJECT_IDS,
  chunkArray,
  createStderrLogger,
  currencyToMicros,
  fetchAccountCurrencyAndMinimums,
  microsToCurrency,
} from "../lib/direct-batch.js";
import {
  buildKeywordBidSetAutoPayload,
  buildKeywordBidSetPayload,
  fetchKeywordBidsWithMeta,
  validateBidSafety,
  type BidSafetyEntry,
  type KeywordBidRecord,
  type KeywordBidSetAutoInput,
  type KeywordBidSetInput,
} from "../lib/direct-bids.js";

const logger = createStderrLogger("direct-set-bids");

const MAX_UPDATES = 1000;

const BidUpdateItemSchema = z
  .object({
    keyword_id: z.number().int().positive().optional().describe("Target keyword ID"),
    ad_group_id: z.number().int().positive().optional().describe("Target ad group ID"),
    campaign_id: z.number().int().positive().optional().describe("Target campaign ID"),
    search_bid: z
      .number()
      .nonnegative()
      .optional()
      .describe("Manual Search bid in account currency units (mode='set')"),
    search_bid_micros: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Manual Search bid in account-currency micros (mode='set')"),
    network_bid: z
      .number()
      .nonnegative()
      .optional()
      .describe("Manual Network (RSYa) bid in account currency units (mode='set')"),
    network_bid_micros: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Manual Network (RSYa) bid in account-currency micros (mode='set')"),
    target_volume: z
      .number()
      .int()
      .min(5)
      .max(100)
      .optional()
      .describe("Target Search traffic volume percentage 5..100 (required for mode='set_auto')"),
    increase_percent: z
      .number()
      .int()
      .min(0)
      .max(1000)
      .optional()
      .describe("Optional bid markup percentage 0..1000 above auction price (mode='set_auto')"),
    max_bid: z
      .number()
      .nonnegative()
      .optional()
      .describe("Optional bid ceiling in account currency units (mode='set_auto')"),
    max_bid_micros: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Optional bid ceiling in account-currency micros (mode='set_auto')"),
  })
  .superRefine((item, ctx) => {
    const scopeCount =
      (item.keyword_id !== undefined ? 1 : 0) +
      (item.ad_group_id !== undefined ? 1 : 0) +
      (item.campaign_id !== undefined ? 1 : 0);
    if (scopeCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Each update must specify exactly one of keyword_id, ad_group_id, or campaign_id.",
      });
    }
    if (item.search_bid !== undefined && item.search_bid_micros !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Specify either search_bid or search_bid_micros, not both.",
      });
    }
    if (item.network_bid !== undefined && item.network_bid_micros !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Specify either network_bid or network_bid_micros, not both.",
      });
    }
    if (item.max_bid !== undefined && item.max_bid_micros !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Specify either max_bid or max_bid_micros, not both.",
      });
    }
  });

export const DirectSetBidsInputSchema = z
  .object({
    mode: z
      .enum(["set", "set_auto"])
      .default("set")
      .describe("set=manual Search/Network bids; set_auto=auto-bidding by Search traffic volume"),
    updates: z
      .array(BidUpdateItemSchema)
      .min(1)
      .max(MAX_UPDATES)
      .describe("Bid updates to preview or apply (1..1000 items)"),
    max_increase_factor: z
      .number()
      .positive()
      .default(3.0)
      .describe("Safety multiplier ceiling vs current bid (default 3.0x); prevents accidental 10x jumps"),
    confirm: z
      .boolean()
      .default(false)
      .describe("Must be true alongside matching acknowledge_live to mutate live Direct bids"),
    acknowledge_live: z
      .string()
      .optional()
      .describe("Exact ack string: I-UNDERSTAND-BIDS-LIVE:<account>:<count>:<max_bid_micros>"),
    account: z
      .string()
      .min(1)
      .optional()
      .describe("Account label from list_accounts (optional if a default account is configured)"),
    client_login: z
      .string()
      .min(1)
      .optional()
      .describe("Yandex Direct agency sub-client login, sent as the Client-Login header"),
  })
  .superRefine((data, ctx) => {
    data.updates.forEach((item, index) => {
      if (data.mode === "set") {
        const hasSearch = item.search_bid !== undefined || item.search_bid_micros !== undefined;
        const hasNetwork = item.network_bid !== undefined || item.network_bid_micros !== undefined;
        if (!hasSearch && !hasNetwork) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["updates", index],
            message:
              "mode='set' requires at least one of search_bid, search_bid_micros, network_bid, or network_bid_micros.",
          });
        }
      } else if (item.target_volume === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["updates", index, "target_volume"],
          message: "mode='set_auto' requires target_volume (5..100) on every update item.",
        });
      }
    });
  });

type BidUpdateItem = z.infer<typeof BidUpdateItemSchema>;
type BidScope = "keyword" | "ad_group" | "campaign";

interface DirectApiNotice {
  Code?: number;
  Message?: string;
  Details?: string;
  [key: string]: unknown;
}

interface NormalizedBidUpdate {
  index: number;
  id: number;
  scope: BidScope;
  keyword_id?: number;
  ad_group_id?: number;
  campaign_id?: number;
  search_bid_micros?: number;
  network_bid_micros?: number;
  target_volume?: number;
  increase_percent?: number;
  max_bid_micros?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveOptionalMicros(micros?: number, currency?: number): number | undefined {
  if (micros !== undefined) return Math.round(micros);
  if (currency !== undefined) return currencyToMicros(currency);
  return undefined;
}

function normalizeUpdateItem(item: BidUpdateItem, index: number): NormalizedBidUpdate {
  let scope: BidScope;
  let id: number;
  if (item.keyword_id !== undefined) {
    scope = "keyword";
    id = item.keyword_id;
  } else if (item.ad_group_id !== undefined) {
    scope = "ad_group";
    id = item.ad_group_id;
  } else {
    scope = "campaign";
    id = item.campaign_id!;
  }

  return {
    index,
    id,
    scope,
    ...(item.keyword_id !== undefined ? { keyword_id: item.keyword_id } : {}),
    ...(item.ad_group_id !== undefined ? { ad_group_id: item.ad_group_id } : {}),
    ...(item.campaign_id !== undefined ? { campaign_id: item.campaign_id } : {}),
    search_bid_micros: resolveOptionalMicros(item.search_bid_micros, item.search_bid),
    network_bid_micros: resolveOptionalMicros(item.network_bid_micros, item.network_bid),
    target_volume: item.target_volume,
    increase_percent: item.increase_percent,
    max_bid_micros: resolveOptionalMicros(item.max_bid_micros, item.max_bid),
  };
}

function computeMaxProposedBidMicros(
  mode: "set" | "set_auto",
  updates: NormalizedBidUpdate[],
): number {
  let max = 0;
  for (const u of updates) {
    if (mode === "set") {
      if (u.search_bid_micros !== undefined && u.search_bid_micros > max) {
        max = u.search_bid_micros;
      }
      if (u.network_bid_micros !== undefined && u.network_bid_micros > max) {
        max = u.network_bid_micros;
      }
    } else if (u.max_bid_micros !== undefined && u.max_bid_micros > max) {
      max = u.max_bid_micros;
    }
  }
  return max;
}

function readBidMicros(raw: number | null | undefined): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw);
  }
  return null;
}

function computeDelta(currentMicros: number | null, newMicros: number): number | null {
  if (currentMicros === null) return null;
  const delta = Number((microsToCurrency(newMicros) - microsToCurrency(currentMicros)).toFixed(2));
  return delta === 0 ? 0 : delta;
}

function formatNotice(id: number | undefined, notice: DirectApiNotice): string {
  const codePart = notice.Code !== undefined ? `Code ${notice.Code}` : "Notice";
  const msgPart = notice.Message ?? "Unknown Direct notice";
  const detailsPart = notice.Details ? ` (${notice.Details})` : "";
  const idPart = id !== undefined ? `[id=${id}] ` : "";
  return `${idPart}${codePart}: ${msgPart}${detailsPart}`;
}

function mcpJson(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Preview or apply manual (`set`) or automatic traffic-volume (`set_auto`)
 * keyword/ad-group/campaign bid updates with currency-floor and multiplier safety
 * guardrails and confirm-gate protection.
 */
export async function runDirectSetBids(input: z.input<typeof DirectSetBidsInputSchema>) {
  const parsed = DirectSetBidsInputSchema.parse(input);
  const normalized = parsed.updates.map((u, idx) => normalizeUpdateItem(u, idx));

  const accountLabel = parsed.account ?? "default";
  const maxProposedBidMicros = computeMaxProposedBidMicros(parsed.mode, normalized);
  const expectedAck = `I-UNDERSTAND-BIDS-LIVE:${accountLabel}:${normalized.length}:${maxProposedBidMicros}`;

  logger.info("Bid update request", {
    execution: parsed.confirm ? "live" : "dry_run",
    mode: parsed.mode,
    count: normalized.length,
    maxProposedBidMicros,
    account: accountLabel,
  });

  if (parsed.confirm === true) {
    try {
      requireConfirmGate(
        { confirm: parsed.confirm, acknowledge_live: parsed.acknowledge_live },
        { expectedAck },
      );
    } catch (err) {
      if (err instanceof ConfirmGateError) {
        logger.warn("Confirm gate blocked bid update", { code: err.code });
        return mcpJson({
          error: err.code,
          message: err.message,
          expected_ack: expectedAck,
        });
      }
      throw err;
    }
  }

  try {
    const warnings: string[] = [];

    const uniqueKeywordIds = Array.from(
      new Set(normalized.map((u) => u.keyword_id).filter((id): id is number => id !== undefined)),
    );

    const currentBidsMap = new Map<number, KeywordBidRecord>();

    const [bidsRes, currencyInfo] = await Promise.all([
      uniqueKeywordIds.length > 0
        ? fetchKeywordBidsWithMeta({
            keyword_ids: uniqueKeywordIds,
            include_forecast: false,
            include_keyword_text: true,
            max_total: uniqueKeywordIds.length,
            account: parsed.account,
            client_login: parsed.client_login,
          })
        : Promise.resolve(null),
      fetchAccountCurrencyAndMinimums({
        account: parsed.account,
        client_login: parsed.client_login,
      }),
    ]);

    warnings.push(...currencyInfo.warnings);

    if (bidsRes) {
      warnings.push(...bidsRes.warnings);
      if (!bidsRes.ok) {
        warnings.push(
          `Failed to read current keyword bids (status ${bidsRes.status}); multiplier check skipped for missing current bids.`,
        );
        logger.warn("Current keyword bids lookup failed", { status: bidsRes.status });
      } else {
        for (const rec of bidsRes.records) {
          currentBidsMap.set(rec.KeywordId, rec);
        }
      }
    }

    const safetyEntries: BidSafetyEntry[] = [];
    for (const u of normalized) {
      const rec = u.keyword_id !== undefined ? currentBidsMap.get(u.keyword_id) : undefined;
      const currentSearchMicros = readBidMicros(rec?.Search?.Bid);
      const currentNetworkMicros = readBidMicros(rec?.Network?.Bid);
      const baseLabel = rec?.Keyword ?? `${u.scope} #${u.id}`;

      if (parsed.mode === "set") {
        if (u.search_bid_micros !== undefined) {
          safetyEntries.push({
            id: u.id,
            current_bid_micros: currentSearchMicros ?? undefined,
            new_bid_micros: u.search_bid_micros,
            label: `${baseLabel} [search]`,
          });
        }
        if (u.network_bid_micros !== undefined) {
          safetyEntries.push({
            id: u.id,
            current_bid_micros: currentNetworkMicros ?? undefined,
            new_bid_micros: u.network_bid_micros,
            label: `${baseLabel} [network]`,
          });
        }
      } else if (u.max_bid_micros !== undefined) {
        safetyEntries.push({
          id: u.id,
          current_bid_micros: currentSearchMicros ?? undefined,
          new_bid_micros: u.max_bid_micros,
          label: `${baseLabel} [set_auto max_bid]`,
        });
      } else {
        warnings.push(
          `Item ${u.id} (${baseLabel}): set_auto without max_bid/max_bid_micros; skipped currency floor and multiplier checks.`,
        );
      }
    }

    const safety = validateBidSafety(safetyEntries, {
      minBidMicros: currencyInfo.minimums.bid?.micros,
      maxBidMicros: currencyInfo.minimums.maximumBid?.micros,
      maxIncreaseFactor: parsed.max_increase_factor,
    });
    warnings.push(...safety.warnings);

    const preview = normalized.map((u) => {
      const rec = u.keyword_id !== undefined ? currentBidsMap.get(u.keyword_id) : undefined;
      const currentSearchMicros = readBidMicros(rec?.Search?.Bid);
      const currentNetworkMicros = readBidMicros(rec?.Network?.Bid);
      const currentSearchBid =
        currentSearchMicros !== null ? microsToCurrency(currentSearchMicros) : null;
      const currentNetworkBid =
        currentNetworkMicros !== null ? microsToCurrency(currentNetworkMicros) : null;

      if (parsed.mode === "set") {
        const primaryNewMicros = u.search_bid_micros ?? u.network_bid_micros!;
        const primaryCurrentMicros =
          u.search_bid_micros !== undefined ? currentSearchMicros : currentNetworkMicros;
        return {
          id: u.id,
          scope: u.scope,
          ...(rec?.Keyword !== undefined ? { keyword: rec.Keyword } : {}),
          current_bid:
            primaryCurrentMicros !== null ? microsToCurrency(primaryCurrentMicros) : null,
          new_bid: microsToCurrency(primaryNewMicros),
          delta: computeDelta(primaryCurrentMicros, primaryNewMicros),
          ...(u.search_bid_micros !== undefined
            ? {
                search_bid: {
                  current: currentSearchBid,
                  new: microsToCurrency(u.search_bid_micros),
                  current_micros: currentSearchMicros,
                  new_micros: u.search_bid_micros,
                  delta: computeDelta(currentSearchMicros, u.search_bid_micros),
                },
              }
            : {}),
          ...(u.network_bid_micros !== undefined
            ? {
                network_bid: {
                  current: currentNetworkBid,
                  new: microsToCurrency(u.network_bid_micros),
                  current_micros: currentNetworkMicros,
                  new_micros: u.network_bid_micros,
                  delta: computeDelta(currentNetworkMicros, u.network_bid_micros),
                },
              }
            : {}),
        };
      }

      return {
        id: u.id,
        scope: u.scope,
        ...(rec?.Keyword !== undefined ? { keyword: rec.Keyword } : {}),
        target_volume: u.target_volume,
        ...(u.increase_percent !== undefined ? { increase_percent: u.increase_percent } : {}),
        current_bid: currentSearchBid,
        new_bid: u.max_bid_micros !== undefined ? microsToCurrency(u.max_bid_micros) : null,
        delta:
          u.max_bid_micros !== undefined
            ? computeDelta(currentSearchMicros, u.max_bid_micros)
            : null,
        ...(u.max_bid_micros !== undefined ? { max_bid_micros: u.max_bid_micros } : {}),
      };
    });

    if (parsed.confirm !== true) {
      return mcpJson({
        dry_run: true,
        mode: parsed.mode,
        count: normalized.length,
        currency: currencyInfo.currency,
        preview,
        safety,
        expected_ack: expectedAck,
        warnings,
      });
    }

    if (!safety.safe) {
      logger.warn("Bid update refused due to safety violations", {
        violations: safety.violations.length,
      });
      return mcpJson({
        error: "BID_SAFETY_VIOLATION",
        message: safety.violations[0]?.message ?? "Proposed bids failed safety validation.",
        currency: currencyInfo.currency,
        violations: safety.violations,
        expected_ack: expectedAck,
        warnings,
      });
    }

    const results: Array<Record<string, unknown>> = [];
    const errors: unknown[] = [];

    const chunks = chunkArray(normalized, DIRECT_MAX_OBJECT_IDS);
    for (const chunk of chunks) {
      const body =
        parsed.mode === "set"
          ? buildKeywordBidSetPayload(
              chunk.map((u): KeywordBidSetInput => ({
                ...(u.keyword_id !== undefined ? { keyword_id: u.keyword_id } : {}),
                ...(u.ad_group_id !== undefined ? { ad_group_id: u.ad_group_id } : {}),
                ...(u.campaign_id !== undefined ? { campaign_id: u.campaign_id } : {}),
                ...(u.search_bid_micros !== undefined
                  ? { search_bid_micros: u.search_bid_micros }
                  : {}),
                ...(u.network_bid_micros !== undefined
                  ? { network_bid_micros: u.network_bid_micros }
                  : {}),
              })),
            )
          : buildKeywordBidSetAutoPayload(
              chunk.map((u): KeywordBidSetAutoInput => ({
                ...(u.keyword_id !== undefined ? { keyword_id: u.keyword_id } : {}),
                ...(u.ad_group_id !== undefined ? { ad_group_id: u.ad_group_id } : {}),
                ...(u.campaign_id !== undefined ? { campaign_id: u.campaign_id } : {}),
                target_traffic_volume: u.target_volume!,
                ...(u.increase_percent !== undefined
                  ? { increase_percent: u.increase_percent }
                  : {}),
                ...(u.max_bid_micros !== undefined ? { bid_ceiling_micros: u.max_bid_micros } : {}),
              })),
            );

      const res = await executeApiCall({
        apiName: "direct",
        endpoint: "/json/v5/keywordbids",
        method: "POST",
        body,
        account: parsed.account,
        client_login: parsed.client_login,
      });

      if (!res.ok) {
        logger.error("KeywordBids write request failed", {
          mode: parsed.mode,
          status: res.status,
        });
        errors.push(res.body);
        for (const u of chunk) {
          results.push({
            id: u.id,
            scope: u.scope,
            ok: false,
            error: res.body,
          });
        }
        continue;
      }

      const topLevelError = isPlainObject(res.data) ? res.data.error : undefined;
      if (topLevelError != null) {
        logger.error("KeywordBids write returned HTTP 200 error payload", {
          mode: parsed.mode,
          error: topLevelError,
        });
        errors.push(topLevelError);
        for (const u of chunk) {
          results.push({
            id: u.id,
            scope: u.scope,
            ok: false,
            error: topLevelError,
          });
        }
        continue;
      }

      const resultObj =
        isPlainObject(res.data) && isPlainObject(res.data.result) ? res.data.result : undefined;
      const rawOpResults =
        parsed.mode === "set" ? resultObj?.SetResults : resultObj?.SetAutoResults;
      const opResults = Array.isArray(rawOpResults)
        ? (rawOpResults as Array<Record<string, unknown>>)
        : [];

      for (let i = 0; i < chunk.length; i++) {
        const u = chunk[i]!;
        const entry = opResults[i];
        const itemErrors = Array.isArray(entry?.Errors)
          ? (entry.Errors as DirectApiNotice[])
          : [];
        const itemWarnings = Array.isArray(entry?.Warnings)
          ? (entry.Warnings as DirectApiNotice[])
          : [];

        for (const w of itemWarnings) {
          warnings.push(formatNotice(u.id, w));
        }
        for (const e of itemErrors) {
          errors.push({ id: u.id, scope: u.scope, ...e });
        }

        results.push({
          id: u.id,
          scope: u.scope,
          ok: itemErrors.length === 0,
          ...(itemErrors.length > 0 ? { errors: itemErrors } : {}),
          ...(itemWarnings.length > 0 ? { warnings: itemWarnings } : {}),
        });
      }
    }

    const allOk = errors.length === 0 && results.every((r) => r.ok === true);
    logger.info("KeywordBids write completed", {
      mode: parsed.mode,
      total: results.length,
      errors: errors.length,
      ok: allOk,
    });

    return mcpJson({
      ok: allOk,
      mode: parsed.mode,
      count: normalized.length,
      currency: currencyInfo.currency,
      results,
      errors,
      warnings,
    });
  } catch (err) {
    logger.error("direct-set-bids threw error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return errorToMcpContent(err);
  }
}
