import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { executeApiCall } from "../lib/api-gateway.js";
import { ConfirmGateError, requireConfirmGate } from "../lib/api/confirm-gate.js";
import {
  DIRECT_MAX_ADGROUP_IDS,
  chunkArray,
  createStderrLogger,
  fetchDirectPaginated,
  sanitizeNegativeKeyword,
} from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-negsets");

export const DIRECT_NEGSET_MAX_CHARS = 20_000;
const DIRECT_MAX_NEGSET_BATCH = 30;

export const DirectNegativeKeywordSetsInputSchema = z.object({
  mode: z
    .enum(["get", "add", "append", "replace", "delete", "attach"])
    .describe(
      "Operation mode: 'get' (read-only), 'add' (create set), 'append' (merge phrases into existing set), 'replace' (overwrite phrases/rename), 'delete' (remove sets), 'attach' (link sets to ad groups)",
    ),
  ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Shared set IDs for 'get', 'delete', or 'attach' (or single-item fallback for 'append'/'replace')"),
  id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Target shared set ID for 'append' or 'replace' (also accepted for single-set 'get')"),
  name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Shared set name (required for 'add', optional rename for 'replace')"),
  keywords: z
    .array(z.string())
    .optional()
    .describe("Negative keyword phrases for 'add', 'append', or 'replace'"),
  ad_group_ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Target ad group IDs for mode='attach'"),
  attach_mode: z
    .enum(["append", "replace"])
    .default("append")
    .describe("For mode='attach': 'append' merges with existing NegativeKeywordSharedSetIds (default), 'replace' overwrites them"),
  include_keywords: z
    .boolean()
    .optional()
    .describe("For mode='get': include keyword lists (defaults to true when ids/id specified, false when listing all sets)"),
  confirm: z
    .boolean()
    .default(false)
    .describe("Must be true to execute live mutations; false/omitted returns a dry-run preview"),
  acknowledge_live: z
    .string()
    .optional()
    .describe("Required for mode='delete': exact string I-UNDERSTAND-NEGSET-DELETE:<account>:<sorted_ids_csv>"),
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

export type DirectNegativeKeywordSetsInput = z.input<typeof DirectNegativeKeywordSetsInputSchema>;
type ParsedInput = z.infer<typeof DirectNegativeKeywordSetsInputSchema>;

interface DirectNotice {
  Code?: number;
  Message?: string;
  Details?: string;
}

interface DirectSharedSetRecord {
  Id?: number | string;
  Name?: string;
  NegativeKeywords?: unknown;
}

interface DirectAdGroupRecord {
  Id?: number | string;
  Name?: string;
  CampaignId?: number | string;
  NegativeKeywordSharedSetIds?: unknown;
}

interface SanitizedChange {
  original: string;
  sanitized: string;
}

interface SkippedPhrase {
  original: string;
  sanitized: string;
  reasons: string[];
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

function extractStringList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (isPlainObject(raw) && Array.isArray(raw.Items)) {
    return raw.Items.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function extractIdList(raw: unknown): number[] {
  const arr = Array.isArray(raw)
    ? raw
    : isPlainObject(raw) && Array.isArray(raw.Items)
      ? raw.Items
      : [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const val of arr) {
    const num = typeof val === "number" ? val : Number(val);
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out;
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

function computeKeywordsCharLength(keywords: readonly string[]): number {
  let total = 0;
  for (const kw of keywords) {
    total += kw.length;
  }
  return total;
}

function sanitizeAndDedupeKeywords(rawKeywords: readonly string[]): {
  keywords: string[];
  sanitizedChanges: SanitizedChange[];
  skipped: SkippedPhrase[];
  warnings: string[];
} {
  const keywords: string[] = [];
  const sanitizedChanges: SanitizedChange[] = [];
  const skipped: SkippedPhrase[] = [];
  const warnings: string[] = [];
  const seenLower = new Set<string>();

  for (const original of rawKeywords) {
    const res = sanitizeNegativeKeyword(original);
    if (!res.valid) {
      skipped.push({
        original,
        sanitized: res.sanitized,
        reasons: res.warnings,
      });
      continue;
    }

    if (res.changed) {
      sanitizedChanges.push({
        original: res.original,
        sanitized: res.sanitized,
      });
    }

    for (const w of res.warnings) {
      warnings.push(`Phrase "${res.sanitized}": ${w}`);
    }

    const key = res.sanitized.toLowerCase();
    if (!seenLower.has(key)) {
      seenLower.add(key);
      keywords.push(res.sanitized);
    }
  }

  return { keywords, sanitizedChanges, skipped, warnings };
}

function resolveTargetSetId(parsed: ParsedInput): number | undefined {
  if (parsed.id !== undefined) return parsed.id;
  if (parsed.ids && parsed.ids.length === 1) return parsed.ids[0];
  return undefined;
}

function resolveTargetSetIds(parsed: ParsedInput): number[] | undefined {
  if (parsed.ids && parsed.ids.length > 0) return dedupeNumbers(parsed.ids);
  if (parsed.id !== undefined) return [parsed.id];
  return undefined;
}

function formatSetSummary(record: DirectSharedSetRecord, includeKeywords: boolean) {
  const keywords = extractStringList(record.NegativeKeywords);
  const charLength = computeKeywordsCharLength(keywords);
  return {
    id: record.Id,
    name: record.Name ?? "",
    keyword_count: keywords.length,
    char_length: charLength,
    remaining_chars: Math.max(0, DIRECT_NEGSET_MAX_CHARS - charLength),
    ...(includeKeywords ? { keywords } : {}),
  };
}

function extractMutationResults(
  data: unknown,
  resultKey: "AddResults" | "UpdateResults" | "DeleteResults",
): Array<Record<string, unknown>> {
  if (!isPlainObject(data) || !isPlainObject(data.result)) return [];
  const arr = data.result[resultKey];
  return Array.isArray(arr) ? (arr as Array<Record<string, unknown>>) : [];
}

function collectResultNotices(entries: readonly Record<string, unknown>[]): {
  errors: Array<Record<string, unknown>>;
  apiWarnings: Array<Record<string, unknown>>;
} {
  const errors: Array<Record<string, unknown>> = [];
  const apiWarnings: Array<Record<string, unknown>> = [];
  for (const entry of entries) {
    const id = entry.Id;
    if (Array.isArray(entry.Errors)) {
      for (const err of entry.Errors as DirectNotice[]) {
        errors.push({ ...(id !== undefined ? { id } : {}), ...err });
      }
    }
    if (Array.isArray(entry.Warnings)) {
      for (const warn of entry.Warnings as DirectNotice[]) {
        apiWarnings.push({ ...(id !== undefined ? { id } : {}), ...warn });
      }
    }
  }
  return { errors, apiWarnings };
}

async function fetchSharedSets(
  parsed: ParsedInput,
  ids?: number[],
) {
  return fetchDirectPaginated<DirectSharedSetRecord>({
    endpoint: "/json/v5/negativekeywordsharedsets",
    resultKey: "NegativeKeywordSharedSets",
    selectionCriteria: ids && ids.length > 0 ? { Ids: ids } : undefined,
    params: { FieldNames: ["Id", "Name", "NegativeKeywords"] },
    account: parsed.account,
    client_login: parsed.client_login,
  });
}

function checkGate(
  parsed: ParsedInput,
  expectedAck: string,
  isDelete: boolean,
): ReturnType<typeof mcpJson> | null {
  try {
    requireConfirmGate(
      {
        confirm: parsed.confirm,
        acknowledge_live: isDelete ? parsed.acknowledge_live : "",
      },
      { expectedAck: isDelete ? expectedAck : "" },
    );
    return null;
  } catch (err) {
    if (err instanceof ConfirmGateError) {
      return mcpJson({
        ok: false,
        error: err.code,
        message: err.message,
        ...(isDelete ? { expected_ack: expectedAck } : {}),
      });
    }
    throw err;
  }
}

async function handleGet(parsed: ParsedInput) {
  const filterIds = resolveTargetSetIds(parsed);
  const includeKeywords = parsed.include_keywords ?? (filterIds !== undefined && filterIds.length > 0);

  logger.debug("Fetching shared negative keyword sets", {
    filterCount: filterIds?.length ?? 0,
    includeKeywords,
  });

  const res = await fetchSharedSets(parsed, filterIds);
  if (!res.ok) {
    logger.error("NegativeKeywordSharedSets.get failed", {
      status: res.status,
      error: res.error,
    });
    return mcpJson(
      {
        mode: "get",
        ok: false,
        error: "NEGATIVE_KEYWORD_SETS_GET_FAILED",
        details: res.error,
        warnings: res.warnings,
      },
      true,
    );
  }

  const sets = res.items.map((item) => formatSetSummary(item, includeKeywords));
  logger.info("Fetched shared negative keyword sets", {
    count: sets.length,
    includeKeywords,
  });

  return mcpJson({
    mode: "get",
    ok: true,
    count: sets.length,
    max_chars_per_set: DIRECT_NEGSET_MAX_CHARS,
    sets,
    ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
  });
}

async function handleAdd(parsed: ParsedInput) {
  if (!parsed.name) {
    throw new Error("mode='add' requires a non-empty 'name'.");
  }
  if (!parsed.keywords) {
    throw new Error("mode='add' requires a 'keywords' array.");
  }

  const { keywords, sanitizedChanges, skipped, warnings } = sanitizeAndDedupeKeywords(parsed.keywords);
  if (keywords.length === 0) {
    return mcpJson(
      {
        mode: "add",
        ok: false,
        error: "NO_VALID_KEYWORDS",
        message: "No valid negative keywords remained after sanitization.",
        sanitized_changes: sanitizedChanges,
        skipped,
        warnings,
      },
      true,
    );
  }

  const totalChars = computeKeywordsCharLength(keywords);
  if (totalChars > DIRECT_NEGSET_MAX_CHARS) {
    return mcpJson(
      {
        mode: "add",
        ok: false,
        error: "NEGSET_CHAR_LIMIT_EXCEEDED",
        message: `Negative keyword library length (${totalChars} chars) exceeds Direct maximum of ${DIRECT_NEGSET_MAX_CHARS} chars.`,
        max_chars: DIRECT_NEGSET_MAX_CHARS,
        total_chars: totalChars,
        excess_chars: totalChars - DIRECT_NEGSET_MAX_CHARS,
        sanitized_changes: sanitizedChanges,
        skipped,
        warnings,
      },
      true,
    );
  }

  const preview = {
    name: parsed.name,
    keyword_count: keywords.length,
    total_chars: totalChars,
    remaining_chars: DIRECT_NEGSET_MAX_CHARS - totalChars,
    keywords,
  };

  if (parsed.confirm !== true) {
    return mcpJson({
      dry_run: true,
      mode: "add",
      preview,
      sanitized_changes: sanitizedChanges,
      skipped,
      warnings,
    });
  }

  const gateFailure = checkGate(parsed, "", false);
  if (gateFailure) return gateFailure;

  const res = await executeApiCall({
    apiName: "direct",
    endpoint: "/json/v5/negativekeywordsharedsets",
    method: "POST",
    body: {
      method: "add",
      params: {
        NegativeKeywordSharedSets: [
          {
            Name: parsed.name,
            NegativeKeywords: keywords,
          },
        ],
      },
    },
    account: parsed.account,
    client_login: parsed.client_login,
  });

  if (!res.ok || (isPlainObject(res.data) && res.data.error != null)) {
    const details = !res.ok ? res.body : (res.data as Record<string, unknown>).error;
    logger.error("NegativeKeywordSharedSets.add failed", { status: res.status, details });
    return mcpJson(
      {
        mode: "add",
        ok: false,
        error: "NEGATIVE_KEYWORD_SETS_ADD_FAILED",
        details,
        sanitized_changes: sanitizedChanges,
        skipped,
        warnings,
      },
      true,
    );
  }

  const addResults = extractMutationResults(res.data, "AddResults");
  const { errors, apiWarnings } = collectResultNotices(addResults);
  const createdId = addResults[0]?.Id;

  return mcpJson(
    {
      mode: "add",
      ok: errors.length === 0,
      ...(createdId !== undefined ? { id: createdId } : {}),
      name: parsed.name,
      keyword_count: keywords.length,
      total_chars: totalChars,
      remaining_chars: DIRECT_NEGSET_MAX_CHARS - totalChars,
      sanitized_changes: sanitizedChanges,
      skipped,
      results: addResults,
      errors,
      api_warnings: apiWarnings,
      warnings,
    },
    errors.length > 0,
  );
}

async function handleAppendOrReplace(parsed: ParsedInput & { mode: "append" | "replace" }) {
  const targetId = resolveTargetSetId(parsed);
  if (targetId === undefined) {
    throw new Error(`mode='${parsed.mode}' requires 'id' (or a single-element 'ids' array).`);
  }
  if (!parsed.keywords) {
    throw new Error(`mode='${parsed.mode}' requires a 'keywords' array.`);
  }

  const { keywords: cleanInput, sanitizedChanges, skipped, warnings } = sanitizeAndDedupeKeywords(parsed.keywords);
  if (parsed.mode === "append" && cleanInput.length === 0) {
    return mcpJson(
      {
        mode: "append",
        ok: false,
        id: targetId,
        error: "NO_VALID_KEYWORDS",
        message: "No valid negative keywords remained after sanitization.",
        sanitized_changes: sanitizedChanges,
        skipped,
        warnings,
      },
      true,
    );
  }

  if (parsed.mode === "replace" && parsed.keywords.length > 0 && cleanInput.length === 0) {
    return mcpJson(
      {
        mode: "replace",
        ok: false,
        id: targetId,
        error: "NO_VALID_KEYWORDS",
        message: "All provided negative keywords failed sanitization.",
        sanitized_changes: sanitizedChanges,
        skipped,
        warnings,
      },
      true,
    );
  }

  const existingRes = await fetchSharedSets(parsed, [targetId]);
  if (!existingRes.ok) {
    logger.error("Failed to fetch existing negative keyword set", {
      id: targetId,
      status: existingRes.status,
      error: existingRes.error,
    });
    return mcpJson(
      {
        mode: parsed.mode,
        ok: false,
        id: targetId,
        error: "NEGATIVE_KEYWORD_SET_READ_FAILED",
        details: existingRes.error,
        warnings: [...warnings, ...existingRes.warnings],
      },
      true,
    );
  }

  warnings.push(...existingRes.warnings);

  const existingSet = existingRes.items.find((s) => Number(s.Id) === targetId) ?? existingRes.items[0];
  if (!existingSet) {
    return mcpJson(
      {
        mode: parsed.mode,
        ok: false,
        id: targetId,
        error: "NEGSET_NOT_FOUND",
        message: `Negative keyword shared set ${targetId} was not found.`,
        warnings,
      },
      true,
    );
  }

  const existingKeywords = extractStringList(existingSet.NegativeKeywords);
  const existingChars = computeKeywordsCharLength(existingKeywords);
  const existingLower = new Set(existingKeywords.map((k) => k.toLowerCase()));

  let finalKeywords: string[];
  let added: string[];
  let removed: string[];
  let duplicateCount = 0;

  if (parsed.mode === "append") {
    added = [];
    for (const kw of cleanInput) {
      if (existingLower.has(kw.toLowerCase())) {
        duplicateCount++;
      } else {
        existingLower.add(kw.toLowerCase());
        added.push(kw);
      }
    }
    finalKeywords = [...existingKeywords, ...added];
    removed = [];
  } else {
    finalKeywords = cleanInput;
    const finalLower = new Set(finalKeywords.map((k) => k.toLowerCase()));
    added = finalKeywords.filter((k) => !existingLower.has(k.toLowerCase()));
    removed = existingKeywords.filter((k) => !finalLower.has(k.toLowerCase()));
  }

  const totalChars = computeKeywordsCharLength(finalKeywords);
  if (totalChars > DIRECT_NEGSET_MAX_CHARS) {
    return mcpJson(
      {
        mode: parsed.mode,
        ok: false,
        id: targetId,
        error: "NEGSET_CHAR_LIMIT_EXCEEDED",
        message: `Resulting set length (${totalChars} chars) exceeds Direct maximum of ${DIRECT_NEGSET_MAX_CHARS} chars.`,
        max_chars: DIRECT_NEGSET_MAX_CHARS,
        existing_chars: existingChars,
        total_chars: totalChars,
        excess_chars: totalChars - DIRECT_NEGSET_MAX_CHARS,
        sanitized_changes: sanitizedChanges,
        skipped,
        warnings,
      },
      true,
    );
  }

  const targetName = parsed.name ?? (typeof existingSet.Name === "string" ? existingSet.Name : undefined);
  const preview = {
    id: targetId,
    ...(targetName ? { name: targetName } : {}),
    before_count: existingKeywords.length,
    after_count: finalKeywords.length,
    before_chars: existingChars,
    after_chars: totalChars,
    remaining_chars: DIRECT_NEGSET_MAX_CHARS - totalChars,
    added,
    ...(parsed.mode === "append" ? { duplicate_count: duplicateCount } : { removed }),
  };

  if (parsed.confirm !== true) {
    return mcpJson({
      dry_run: true,
      mode: parsed.mode,
      preview,
      sanitized_changes: sanitizedChanges,
      skipped,
      warnings,
    });
  }

  const gateFailure = checkGate(parsed, "", false);
  if (gateFailure) return gateFailure;

  const updatePayload: Record<string, unknown> = {
    Id: targetId,
    NegativeKeywords: finalKeywords,
  };
  if (parsed.name !== undefined) {
    updatePayload.Name = parsed.name;
  }

  const res = await executeApiCall({
    apiName: "direct",
    endpoint: "/json/v5/negativekeywordsharedsets",
    method: "POST",
    body: {
      method: "update",
      params: {
        NegativeKeywordSharedSets: [updatePayload],
      },
    },
    account: parsed.account,
    client_login: parsed.client_login,
  });

  if (!res.ok || (isPlainObject(res.data) && res.data.error != null)) {
    const details = !res.ok ? res.body : (res.data as Record<string, unknown>).error;
    logger.error("NegativeKeywordSharedSets.update failed", {
      id: targetId,
      status: res.status,
      details,
    });
    return mcpJson(
      {
        mode: parsed.mode,
        ok: false,
        id: targetId,
        error: "NEGATIVE_KEYWORD_SETS_UPDATE_FAILED",
        details,
        sanitized_changes: sanitizedChanges,
        skipped,
        warnings,
      },
      true,
    );
  }

  const updateResults = extractMutationResults(res.data, "UpdateResults");
  const { errors, apiWarnings } = collectResultNotices(updateResults);

  return mcpJson(
    {
      mode: parsed.mode,
      ok: errors.length === 0,
      id: targetId,
      ...(targetName ? { name: targetName } : {}),
      before_count: existingKeywords.length,
      after_count: finalKeywords.length,
      total_chars: totalChars,
      remaining_chars: DIRECT_NEGSET_MAX_CHARS - totalChars,
      added_count: added.length,
      ...(parsed.mode === "append" ? { duplicate_count: duplicateCount } : { removed_count: removed.length }),
      sanitized_changes: sanitizedChanges,
      skipped,
      results: updateResults,
      errors,
      api_warnings: apiWarnings,
      warnings,
    },
    errors.length > 0,
  );
}

async function handleDelete(parsed: ParsedInput) {
  const targetIds = resolveTargetSetIds(parsed);
  if (!targetIds || targetIds.length === 0) {
    throw new Error("mode='delete' requires 'ids' (at least 1 shared set ID).");
  }

  const accountLabel = parsed.account ?? "default";
  const sortedIds = [...targetIds].sort((a, b) => a - b);
  const sortedIdsCsv = sortedIds.join(",");
  const expectedAck = `I-UNDERSTAND-NEGSET-DELETE:${accountLabel}:${sortedIdsCsv}`;
  const warnings: string[] = [];

  if (parsed.confirm !== true) {
    return mcpJson({
      dry_run: true,
      mode: "delete",
      preview: {
        ids: sortedIds,
        account: accountLabel,
      },
      sanitized_changes: [],
      skipped: [],
      expected_ack: expectedAck,
      warnings,
    });
  }

  const gateFailure = checkGate(parsed, expectedAck, true);
  if (gateFailure) return gateFailure;

  const allResults: Array<Record<string, unknown>> = [];
  for (const chunk of chunkArray(sortedIds, DIRECT_MAX_NEGSET_BATCH)) {
    const res = await executeApiCall({
      apiName: "direct",
      endpoint: "/json/v5/negativekeywordsharedsets",
      method: "POST",
      body: {
        method: "delete",
        params: {
          SelectionCriteria: { Ids: chunk },
        },
      },
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok || (isPlainObject(res.data) && res.data.error != null)) {
      const details = !res.ok ? res.body : (res.data as Record<string, unknown>).error;
      logger.error("NegativeKeywordSharedSets.delete failed", {
        ids: chunk,
        status: res.status,
        details,
      });
      return mcpJson(
        {
          mode: "delete",
          ok: false,
          error: "NEGATIVE_KEYWORD_SETS_DELETE_FAILED",
          details,
          partial_results: allResults,
          warnings,
        },
        true,
      );
    }

    allResults.push(...extractMutationResults(res.data, "DeleteResults"));
  }

  const { errors, apiWarnings } = collectResultNotices(allResults);

  return mcpJson(
    {
      mode: "delete",
      ok: errors.length === 0,
      deleted_ids: sortedIds,
      results: allResults,
      errors,
      api_warnings: apiWarnings,
      warnings,
    },
    errors.length > 0,
  );
}

async function handleAttach(parsed: ParsedInput) {
  const setIds = resolveTargetSetIds(parsed);
  if (!setIds || setIds.length === 0) {
    throw new Error("mode='attach' requires 'ids' (shared negative keyword set IDs).");
  }
  if (!parsed.ad_group_ids || parsed.ad_group_ids.length === 0) {
    throw new Error("mode='attach' requires 'ad_group_ids'.");
  }

  const adGroupIds = dedupeNumbers(parsed.ad_group_ids);
  const attachMode = parsed.attach_mode;
  const warnings: string[] = [];

  const existingByGroupId = new Map<number, DirectAdGroupRecord>();
  if (attachMode === "append") {
    const agRes = await fetchDirectPaginated<DirectAdGroupRecord>({
      endpoint: "/json/v5/adgroups",
      resultKey: "AdGroups",
      selectionCriteria: { Ids: adGroupIds },
      params: {
        FieldNames: ["Id", "Name", "CampaignId", "NegativeKeywordSharedSetIds"],
      },
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!agRes.ok) {
      logger.error("AdGroups.get failed during attach", {
        status: agRes.status,
        error: agRes.error,
      });
      return mcpJson(
        {
          mode: "attach",
          attach_mode: attachMode,
          ok: false,
          error: "ADGROUPS_READ_FAILED",
          details: agRes.error,
          warnings: [...warnings, ...agRes.warnings],
        },
        true,
      );
    }

    warnings.push(...agRes.warnings);
    for (const ag of agRes.items) {
      const agId = Number(ag.Id);
      if (Number.isInteger(agId) && agId > 0) {
        existingByGroupId.set(agId, ag);
      }
    }

    const missingGroups = adGroupIds.filter((gid) => !existingByGroupId.has(gid));
    if (missingGroups.length > 0) {
      return mcpJson(
        {
          mode: "attach",
          attach_mode: attachMode,
          ok: false,
          error: "ADGROUPS_NOT_FOUND",
          missing_ad_group_ids: missingGroups,
          warnings,
        },
        true,
      );
    }
  }

  const groupPlans = adGroupIds.map((gid) => {
    const existing = existingByGroupId.get(gid);
    const beforeSetIds = existing ? extractIdList(existing.NegativeKeywordSharedSetIds) : [];
    const afterSetIds =
      attachMode === "append"
        ? dedupeNumbers([...beforeSetIds, ...setIds])
        : [...setIds];
    const beforeSet = new Set(beforeSetIds);
    const afterSet = new Set(afterSetIds);
    const addedSetIds = afterSetIds.filter((id) => !beforeSet.has(id));
    const removedSetIds = beforeSetIds.filter((id) => !afterSet.has(id));

    return {
      ad_group_id: gid,
      ...(existing?.Name !== undefined ? { name: existing.Name } : {}),
      ...(existing?.CampaignId !== undefined ? { campaign_id: existing.CampaignId } : {}),
      ...(attachMode === "append" ? { before_set_ids: beforeSetIds } : {}),
      after_set_ids: afterSetIds,
      added_set_ids: addedSetIds,
      ...(attachMode === "replace" && existing ? { removed_set_ids: removedSetIds } : {}),
    };
  });

  if (parsed.confirm !== true) {
    return mcpJson({
      dry_run: true,
      mode: "attach",
      attach_mode: attachMode,
      preview: {
        set_ids: setIds,
        ad_groups: groupPlans,
      },
      sanitized_changes: [],
      skipped: [],
      warnings,
    });
  }

  const gateFailure = checkGate(parsed, "", false);
  if (gateFailure) return gateFailure;

  const updateResults: Array<Record<string, unknown>> = [];
  for (const chunk of chunkArray(groupPlans, DIRECT_MAX_ADGROUP_IDS)) {
    const res = await executeApiCall({
      apiName: "direct",
      endpoint: "/json/v5/adgroups",
      method: "POST",
      body: {
        method: "update",
        params: {
          AdGroups: chunk.map((g) => ({
            Id: g.ad_group_id,
            NegativeKeywordSharedSetIds: { Items: g.after_set_ids },
          })),
        },
      },
      account: parsed.account,
      client_login: parsed.client_login,
    });

    if (!res.ok || (isPlainObject(res.data) && res.data.error != null)) {
      const details = !res.ok ? res.body : (res.data as Record<string, unknown>).error;
      logger.error("AdGroups.update failed during attach", {
        status: res.status,
        details,
      });
      return mcpJson(
        {
          mode: "attach",
          attach_mode: attachMode,
          ok: false,
          error: "ADGROUPS_UPDATE_FAILED",
          details,
          partial_results: updateResults,
          warnings,
        },
        true,
      );
    }

    updateResults.push(...extractMutationResults(res.data, "UpdateResults"));
  }

  const { errors, apiWarnings } = collectResultNotices(updateResults);

  return mcpJson(
    {
      mode: "attach",
      attach_mode: attachMode,
      ok: errors.length === 0,
      set_ids: setIds,
      ad_groups: groupPlans,
      results: updateResults,
      errors,
      api_warnings: apiWarnings,
      warnings,
    },
    errors.length > 0,
  );
}

/**
 * Manage Yandex Direct shared negative-keyword libraries
 * (`/json/v5/negativekeywordsharedsets`) and attach them to ad groups
 * (`/json/v5/adgroups`). Read mode is ungated; write modes preview by default
 * and require live-mutation gates when `confirm: true`.
 */
export async function runDirectNegativeKeywordSets(input: DirectNegativeKeywordSetsInput) {
  const parsed = DirectNegativeKeywordSetsInputSchema.parse(input);

  try {
    switch (parsed.mode) {
      case "get":
        return await handleGet(parsed);
      case "add":
        return await handleAdd(parsed);
      case "append":
      case "replace":
        return await handleAppendOrReplace(parsed as ParsedInput & { mode: "append" | "replace" });
      case "delete":
        return await handleDelete(parsed);
      case "attach":
        return await handleAttach(parsed);
    }
  } catch (err) {
    logger.error("direct-negsets failed", {
      mode: parsed.mode,
      error: err instanceof Error ? err.message : String(err),
    });
    return errorToMcpContent(err);
  }
}
