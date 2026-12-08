import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { z } from "zod";
import { executeApiCall } from "../lib/api-gateway.js";
import { ConfirmGateError, requireConfirmGate } from "../lib/api/confirm-gate.js";
import {
  DIRECT_MAX_ADGROUP_IDS,
  DIRECT_MAX_OBJECT_IDS,
  chunkArray,
  createStderrLogger,
  currencyToMicros,
  fetchDirectPaginated,
  microsToCurrency,
} from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-manage-keywords");

const ADD_KEYWORD_CHUNK_SIZE = DIRECT_MAX_ADGROUP_IDS; // Direct Keywords.add accepts up to 1,000 items

const KeywordAddItemSchema = z
  .object({
    ad_group_id: z.number().int().positive().describe("Target AdGroup ID"),
    keyword: z.string().trim().min(1).describe("Keyword phrase (may include Direct operators)"),
    bid: z
      .number()
      .positive()
      .optional()
      .describe("Optional initial Search bid in account currency units"),
    bid_micros: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Optional initial Search bid in account-currency micros"),
    user_param1: z.string().optional().describe("Optional UserParam1 substitution value"),
    user_param2: z.string().optional().describe("Optional UserParam2 substitution value"),
  })
  .superRefine((item, ctx) => {
    if (item.bid !== undefined && item.bid_micros !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Keyword "${item.keyword}": specify either bid or bid_micros, not both.`,
      });
    }
  });

export const DirectManageKeywordsInputSchema = z
  .object({
    mode: z
      .enum(["add", "suspend", "resume", "delete"])
      .describe("Operation mode: add | suspend | resume | delete"),
    keywords: z
      .array(KeywordAddItemSchema)
      .optional()
      .describe("Keywords to add (required non-empty array for mode='add')"),
    ids: z
      .array(z.number().int().positive())
      .optional()
      .describe("Keyword IDs to target (required non-empty array for mode='suspend' | 'resume' | 'delete')"),
    confirm: z
      .boolean()
      .default(false)
      .describe("Must be true to execute live keyword changes (false/omitted returns dry-run preview)"),
    acknowledge_live: z
      .string()
      .optional()
      .describe("Required on mode='delete': I-UNDERSTAND-KEYWORDS-DELETE:<account>:<sorted_ids_csv>"),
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
    if (data.mode === "add") {
      if (!data.keywords || data.keywords.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["keywords"],
          message: "mode='add' requires a non-empty keywords array.",
        });
      }
    } else if (!data.ids || data.ids.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ids"],
        message: `mode='${data.mode}' requires a non-empty ids array.`,
      });
    }
  });

interface ExistingKeywordRecord {
  Id?: number;
  AdGroupId?: number;
  Keyword?: string;
  State?: string;
  Status?: string;
}

interface DirectApiNotice {
  Code?: number;
  Message?: string;
  Details?: string;
  [key: string]: unknown;
}

interface DuplicateKeywordEntry {
  ad_group_id: number;
  keyword: string;
  existing_id?: number;
  reason: "already_exists" | "duplicate_in_request";
}

interface PreparedAddKeyword {
  ad_group_id: number;
  keyword: string;
  bid_micros?: number;
  bid?: number;
  user_param1?: string;
  user_param2?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeKeywordKey(phrase: string): string {
  return phrase.trim().replace(/\s+/g, " ").toLowerCase();
}

function formatNotice(idOrLabel: string | number | undefined, notice: DirectApiNotice): string {
  const codePart = notice.Code !== undefined ? `Code ${notice.Code}` : "Notice";
  const msgPart = notice.Message ?? "Unknown Direct notice";
  const detailsPart = notice.Details ? ` (${notice.Details})` : "";
  const prefix = idOrLabel !== undefined ? `[${idOrLabel}] ` : "";
  return `${prefix}${codePart}: ${msgPart}${detailsPart}`;
}

function mcpJson(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function buildExpectedDeleteAck(accountLabel: string, ids: number[]): string {
  const sortedIdsCsv = [...ids].sort((a, b) => a - b).join(",");
  return `I-UNDERSTAND-KEYWORDS-DELETE:${accountLabel}:${sortedIdsCsv}`;
}

/**
 * Preview or execute Yandex Direct keyword management (`add` with per-ad-group
 * deduplication, `suspend`, `resume`, or `delete` with explicit ack gate).
 */
export async function runDirectManageKeywords(
  input: z.input<typeof DirectManageKeywordsInputSchema>,
) {
  const parsed = DirectManageKeywordsInputSchema.parse(input);
  const accountLabel = parsed.account ?? "default";
  const isDelete = parsed.mode === "delete";
  const expectedAck = isDelete ? buildExpectedDeleteAck(accountLabel, parsed.ids ?? []) : "";

  logger.info("Manage keywords request", {
    execution: parsed.confirm ? "live" : "dry_run",
    mode: parsed.mode,
    count: parsed.mode === "add" ? parsed.keywords?.length ?? 0 : parsed.ids?.length ?? 0,
    account: accountLabel,
  });

  if (parsed.confirm === true) {
    try {
      requireConfirmGate(
        {
          confirm: parsed.confirm,
          acknowledge_live: isDelete ? parsed.acknowledge_live : "",
        },
        { expectedAck: isDelete ? expectedAck : "" },
      );
    } catch (err) {
      if (err instanceof ConfirmGateError) {
        logger.warn("Confirm gate blocked keyword mutation", {
          mode: parsed.mode,
          code: err.code,
        });
        return mcpJson({
          error: err.code,
          message: err.message,
          ...(isDelete ? { expected_ack: expectedAck } : {}),
        });
      }
      throw err;
    }
  }

  try {
    const warnings: string[] = [];

    // ---- mode: "add" ----
    if (parsed.mode === "add") {
      const requested = parsed.keywords!;
      const uniqueAdGroupIds = Array.from(new Set(requested.map((k) => k.ad_group_id)));

      const existingRes = await fetchDirectPaginated<ExistingKeywordRecord>({
        endpoint: "/json/v5/keywords",
        resultKey: "Keywords",
        selectionCriteria: { AdGroupIds: uniqueAdGroupIds },
        params: {
          FieldNames: ["Id", "AdGroupId", "Keyword", "State", "Status"],
        },
        chunkField: "AdGroupIds",
        maxTotal: Math.max(DIRECT_MAX_OBJECT_IDS, uniqueAdGroupIds.length * 200),
        account: parsed.account,
        client_login: parsed.client_login,
      });

      warnings.push(...existingRes.warnings);

      if (!existingRes.ok) {
        logger.error("Failed to fetch existing keywords for dedup", {
          status: existingRes.status,
        });
        return mcpJson({
          ok: false,
          error: "KEYWORDS_READ_FAILED",
          message: `Failed to read existing keywords before add (status ${existingRes.status}).`,
          details: existingRes.error,
          warnings,
        });
      }

      const existingMap = new Map<string, number | undefined>();
      for (const rec of existingRes.items) {
        if (typeof rec.AdGroupId === "number" && typeof rec.Keyword === "string") {
          const key = `${rec.AdGroupId}::${normalizeKeywordKey(rec.Keyword)}`;
          if (!existingMap.has(key)) {
            existingMap.set(key, rec.Id);
          }
        }
      }

      const seenInRequest = new Set<string>();
      const alreadyPresent: DuplicateKeywordEntry[] = [];
      const toAdd: PreparedAddKeyword[] = [];

      for (const item of requested) {
        const key = `${item.ad_group_id}::${normalizeKeywordKey(item.keyword)}`;
        if (existingMap.has(key)) {
          alreadyPresent.push({
            ad_group_id: item.ad_group_id,
            keyword: item.keyword,
            existing_id: existingMap.get(key),
            reason: "already_exists",
          });
          continue;
        }
        if (seenInRequest.has(key)) {
          alreadyPresent.push({
            ad_group_id: item.ad_group_id,
            keyword: item.keyword,
            reason: "duplicate_in_request",
          });
          continue;
        }
        seenInRequest.add(key);

        const bidMicros =
          item.bid_micros !== undefined
            ? item.bid_micros
            : item.bid !== undefined
              ? currencyToMicros(item.bid)
              : undefined;

        toAdd.push({
          ad_group_id: item.ad_group_id,
          keyword: item.keyword,
          ...(bidMicros !== undefined ? { bid_micros: bidMicros, bid: microsToCurrency(bidMicros) } : {}),
          ...(item.user_param1 !== undefined ? { user_param1: item.user_param1 } : {}),
          ...(item.user_param2 !== undefined ? { user_param2: item.user_param2 } : {}),
        });
      }

      if (alreadyPresent.length > 0) {
        warnings.push(
          `Skipped ${alreadyPresent.length} duplicate keyword(s) already present in target ad group(s) or duplicated in request.`,
        );
      }

      const preview = {
        requested_count: requested.length,
        to_add_count: toAdd.length,
        already_present_count: alreadyPresent.length,
        to_add: toAdd,
        already_present: alreadyPresent,
      };

      if (parsed.confirm !== true) {
        return mcpJson({
          dry_run: true,
          mode: "add",
          preview,
          already_present: alreadyPresent,
          to_add: toAdd,
          warnings,
        });
      }

      if (toAdd.length === 0) {
        return mcpJson({
          ok: true,
          mode: "add",
          added_count: 0,
          already_present: alreadyPresent,
          to_add: [],
          results: [],
          errors: [],
          warnings,
        });
      }

      const results: Array<Record<string, unknown>> = [];
      const errors: unknown[] = [];
      const chunks = chunkArray(toAdd, ADD_KEYWORD_CHUNK_SIZE);

      for (const chunk of chunks) {
        const apiKeywords = chunk.map((k) => {
          const entry: Record<string, unknown> = {
            AdGroupId: k.ad_group_id,
            Keyword: k.keyword,
          };
          if (k.bid_micros !== undefined) entry.Bid = k.bid_micros;
          if (k.user_param1 !== undefined) entry.UserParam1 = k.user_param1;
          if (k.user_param2 !== undefined) entry.UserParam2 = k.user_param2;
          return entry;
        });

        const res = await executeApiCall({
          apiName: "direct",
          endpoint: "/json/v5/keywords",
          method: "POST",
          body: { method: "add", params: { Keywords: apiKeywords } },
          account: parsed.account,
          client_login: parsed.client_login,
        });

        if (!res.ok) {
          logger.error("Keywords.add request failed", { status: res.status });
          errors.push(res.body);
          for (const k of chunk) {
            results.push({
              ad_group_id: k.ad_group_id,
              keyword: k.keyword,
              ok: false,
              error: res.body,
            });
          }
          continue;
        }

        const topLevelError = isPlainObject(res.data) ? res.data.error : undefined;
        if (topLevelError != null) {
          logger.error("Keywords.add returned HTTP 200 error payload", { error: topLevelError });
          errors.push(topLevelError);
          for (const k of chunk) {
            results.push({
              ad_group_id: k.ad_group_id,
              keyword: k.keyword,
              ok: false,
              error: topLevelError,
            });
          }
          continue;
        }

        const resultObj =
          isPlainObject(res.data) && isPlainObject(res.data.result) ? res.data.result : undefined;
        const addResults = Array.isArray(resultObj?.AddResults)
          ? (resultObj.AddResults as Array<Record<string, unknown>>)
          : [];

        for (let i = 0; i < chunk.length; i++) {
          const k = chunk[i]!;
          const entry = addResults[i];
          const itemErrors = Array.isArray(entry?.Errors)
            ? (entry.Errors as DirectApiNotice[])
            : [];
          const itemWarnings = Array.isArray(entry?.Warnings)
            ? (entry.Warnings as DirectApiNotice[])
            : [];

          for (const w of itemWarnings) {
            warnings.push(formatNotice(`${k.ad_group_id}:${k.keyword}`, w));
          }
          for (const e of itemErrors) {
            errors.push({ ad_group_id: k.ad_group_id, keyword: k.keyword, ...e });
          }

          results.push({
            ...(typeof entry?.Id === "number" ? { id: entry.Id } : {}),
            ad_group_id: k.ad_group_id,
            keyword: k.keyword,
            ok: itemErrors.length === 0,
            ...(itemErrors.length > 0 ? { errors: itemErrors } : {}),
            ...(itemWarnings.length > 0 ? { warnings: itemWarnings } : {}),
          });
        }
      }

      const addedCount = results.filter((r) => r.ok === true).length;
      const allOk = errors.length === 0 && results.every((r) => r.ok === true);
      logger.info("Keywords.add completed", {
        added: addedCount,
        skippedDuplicates: alreadyPresent.length,
        errors: errors.length,
      });

      return mcpJson({
        ok: allOk,
        mode: "add",
        added_count: addedCount,
        already_present: alreadyPresent,
        to_add: toAdd,
        results,
        errors,
        warnings,
      });
    }

    // ---- modes: "suspend" | "resume" | "delete" ----
    const uniqueIds = Array.from(new Set(parsed.ids!));
    if (uniqueIds.length < parsed.ids!.length) {
      warnings.push("Duplicate keyword IDs in input were deduplicated.");
    }

    const preview = uniqueIds.map((id) => ({
      id,
      action: parsed.mode,
    }));

    if (parsed.confirm !== true) {
      return mcpJson({
        dry_run: true,
        mode: parsed.mode,
        count: uniqueIds.length,
        preview,
        ...(isDelete ? { expected_ack: expectedAck } : {}),
        warnings,
      });
    }

    const results: Array<Record<string, unknown>> = [];
    const errors: unknown[] = [];
    const resultKeyMap: Record<"suspend" | "resume" | "delete", string> = {
      suspend: "SuspendResults",
      resume: "ResumeResults",
      delete: "DeleteResults",
    };
    const resultKey = resultKeyMap[parsed.mode];
    const idChunks = chunkArray(uniqueIds, DIRECT_MAX_OBJECT_IDS);

    for (const chunk of idChunks) {
      const res = await executeApiCall({
        apiName: "direct",
        endpoint: "/json/v5/keywords",
        method: "POST",
        body: {
          method: parsed.mode,
          params: {
            SelectionCriteria: { Ids: chunk },
          },
        },
        account: parsed.account,
        client_login: parsed.client_login,
      });

      if (!res.ok) {
        logger.error(`Keywords.${parsed.mode} request failed`, { status: res.status });
        errors.push(res.body);
        for (const id of chunk) {
          results.push({ id, ok: false, error: res.body });
        }
        continue;
      }

      const topLevelError = isPlainObject(res.data) ? res.data.error : undefined;
      if (topLevelError != null) {
        logger.error(`Keywords.${parsed.mode} returned HTTP 200 error payload`, {
          error: topLevelError,
        });
        errors.push(topLevelError);
        for (const id of chunk) {
          results.push({ id, ok: false, error: topLevelError });
        }
        continue;
      }

      const resultObj =
        isPlainObject(res.data) && isPlainObject(res.data.result) ? res.data.result : undefined;
      const opResults = Array.isArray(resultObj?.[resultKey])
        ? (resultObj[resultKey] as Array<Record<string, unknown>>)
        : [];

      for (let i = 0; i < chunk.length; i++) {
        const id = chunk[i]!;
        const entry = opResults.find((r) => r?.Id === id) ?? opResults[i];
        const itemErrors = Array.isArray(entry?.Errors)
          ? (entry.Errors as DirectApiNotice[])
          : [];
        const itemWarnings = Array.isArray(entry?.Warnings)
          ? (entry.Warnings as DirectApiNotice[])
          : [];

        for (const w of itemWarnings) {
          warnings.push(formatNotice(id, w));
        }
        for (const e of itemErrors) {
          errors.push({ id, ...e });
        }

        results.push({
          id: typeof entry?.Id === "number" ? entry.Id : id,
          ok: itemErrors.length === 0,
          ...(itemErrors.length > 0 ? { errors: itemErrors } : {}),
          ...(itemWarnings.length > 0 ? { warnings: itemWarnings } : {}),
        });
      }
    }

    const allOk = errors.length === 0 && results.every((r) => r.ok === true);
    logger.info(`Keywords.${parsed.mode} completed`, {
      total: results.length,
      errors: errors.length,
      ok: allOk,
    });

    return mcpJson({
      ok: allOk,
      mode: parsed.mode,
      count: results.length,
      results,
      errors,
      warnings,
    });
  } catch (err) {
    logger.error("direct-manage-keywords threw error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return errorToMcpContent(err);
  }
}
