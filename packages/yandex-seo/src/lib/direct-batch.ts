import { executeApiCall } from "./api-gateway.js";

/**
 * Shared Yandex Direct batching, pagination, currency, negative-keyword
 * sanitization, and level-gated stderr logging primitives.
 *
 * Kept decoupled from `tools/` so both read and write tools can share
 * Direct API safety guards without circular imports.
 */

export const DIRECT_MAX_CAMPAIGN_IDS = 10;
export const DIRECT_MAX_ADGROUP_IDS = 1000;
export const DIRECT_MAX_OBJECT_IDS = 10000;

export const MICROS_PER_UNIT = 1_000_000;
export const DIRECT_NEGATIVE_MAX_WORDS = 7;
export const DIRECT_NEGATIVE_MAX_CHARS = 4096;
export const DIRECT_NEGATIVE_MAX_WORD_LENGTH = 35;

export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const SENSITIVE_META_KEY_RE = /token|secret|password|authorization|credential|api_?key|raw_?(?:body|response)/i;

export interface StderrLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

function resolveLogLevel(): LogLevel {
  const raw = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  const debugEnv = process.env.DEBUG?.trim().toLowerCase();
  if (debugEnv && debugEnv !== "0" && debugEnv !== "false") {
    return "debug";
  }
  return "info";
}

function sanitizeLogMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (SENSITIVE_META_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = sanitizeLogMeta(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Create a level-gated logger that writes ONLY to `process.stderr.write`
 * (never `console.log`, keeping MCP stdio stdout clean).
 */
export function createStderrLogger(component: string): StderrLogger {
  const write = (level: LogLevel, message: string, meta?: Record<string, unknown>) => {
    const threshold = resolveLogLevel();
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[threshold]) {
      return;
    }
    let metaSuffix = "";
    if (meta && Object.keys(meta).length > 0) {
      try {
        metaSuffix = ` ${JSON.stringify(sanitizeLogMeta(meta))}`;
      } catch {
        metaSuffix = " [unserializable_meta]";
      }
    }
    process.stderr.write(`[${component}] ${level.toUpperCase()} ${message}${metaSuffix}\n`);
  };

  return {
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta),
  };
}

const batchLogger = createStderrLogger("direct-batch");

/**
 * Split an array into contiguous slices of at most `size` elements.
 */
export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`Chunk size must be a positive integer, got ${size}`);
  }
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export type DirectChunkField = "CampaignIds" | "AdGroupIds" | "Ids";

const CHUNK_LIMITS: Record<DirectChunkField, number> = {
  CampaignIds: DIRECT_MAX_CAMPAIGN_IDS,
  AdGroupIds: DIRECT_MAX_ADGROUP_IDS,
  Ids: DIRECT_MAX_OBJECT_IDS,
};

export interface FetchDirectPaginatedOptions {
  endpoint: string;
  resultKey: string;
  selectionCriteria?: Record<string, unknown>;
  params: Record<string, unknown>;
  account?: string;
  client_login?: string;
  maxTotal?: number;
  pageSize?: number;
  chunkField?: DirectChunkField;
  force_refresh?: boolean;
}

export type FetchDirectPaginatedResult<T> =
  | {
      ok: true;
      items: T[];
      truncated: boolean;
      totalFetched: number;
      chunks: number;
      warnings: string[];
    }
  | {
      ok: false;
      status: number;
      error: unknown;
      items: T[];
      truncated: boolean;
      totalFetched: number;
      chunks: number;
      warnings: string[];
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractDirectError(body: unknown): unknown {
  if (isPlainObject(body) && "error" in body) {
    return body.error;
  }
  return body;
}

function resolveChunkField(
  criteria: Record<string, unknown> | undefined,
  explicitField: DirectChunkField | undefined,
): DirectChunkField | undefined {
  if (!criteria) return undefined;
  if (explicitField) {
    const val = criteria[explicitField];
    return Array.isArray(val) && val.length > 0 ? explicitField : undefined;
  }
  if (Array.isArray(criteria.CampaignIds) && criteria.CampaignIds.length > DIRECT_MAX_CAMPAIGN_IDS) {
    return "CampaignIds";
  }
  if (Array.isArray(criteria.AdGroupIds) && criteria.AdGroupIds.length > DIRECT_MAX_ADGROUP_IDS) {
    return "AdGroupIds";
  }
  if (Array.isArray(criteria.Ids) && criteria.Ids.length > DIRECT_MAX_OBJECT_IDS) {
    return "Ids";
  }
  return undefined;
}

/**
 * Fetch all pages (`LimitedBy`) across automatically chunked `SelectionCriteria`
 * batches from a Yandex Direct `*.get` endpoint.
 *
 * Never swallows HTTP-200 `{ error }` payloads or gateway failures.
 */
export async function fetchDirectPaginated<T = Record<string, unknown>>(
  opts: FetchDirectPaginatedOptions,
): Promise<FetchDirectPaginatedResult<T>> {
  const maxTotal = opts.maxTotal ?? DIRECT_MAX_OBJECT_IDS;
  const requestedPageSize = opts.pageSize ?? DIRECT_MAX_OBJECT_IDS;
  const warnings: string[] = [];

  if (maxTotal <= 0) {
    return { ok: true, items: [], truncated: false, totalFetched: 0, chunks: 0, warnings };
  }

  let effectivePageSize = Math.max(1, Math.trunc(requestedPageSize));
  if (effectivePageSize > DIRECT_MAX_OBJECT_IDS) {
    warnings.push(`pageSize (${effectivePageSize}) clamped to Direct maximum (${DIRECT_MAX_OBJECT_IDS}).`);
    effectivePageSize = DIRECT_MAX_OBJECT_IDS;
  }

  const baseCriteria =
    opts.selectionCriteria ??
    (isPlainObject(opts.params.SelectionCriteria) ? opts.params.SelectionCriteria : undefined);

  const activeChunkField = resolveChunkField(baseCriteria, opts.chunkField);
  const criteriaChunks: Array<Record<string, unknown> | undefined> = activeChunkField
    ? chunkArray(baseCriteria![activeChunkField] as unknown[], CHUNK_LIMITS[activeChunkField]).map(
        (slice) => ({
          ...baseCriteria,
          [activeChunkField]: slice,
        }),
      )
    : [baseCriteria];

  const { SelectionCriteria: _ignoredCriteria, Page: _ignoredPage, ...restParams } = opts.params;

  const items: T[] = [];
  let truncated = false;
  let chunksExecuted = 0;

  for (let chunkIndex = 0; chunkIndex < criteriaChunks.length; chunkIndex++) {
    if (items.length >= maxTotal) {
      truncated = true;
      warnings.push(
        `Reached maxTotal (${maxTotal}); skipped remaining ${criteriaChunks.length - chunkIndex} chunk(s).`,
      );
      break;
    }

    const chunkCriteria = criteriaChunks[chunkIndex];
    chunksExecuted++;
    let offset: number | undefined;
    let stopAllChunks = false;

    while (true) {
      const remaining = maxTotal - items.length;
      const limit = Math.min(effectivePageSize, remaining);
      const page: Record<string, unknown> = { Limit: limit };
      if (offset !== undefined) {
        page.Offset = offset;
      }

      const requestParams: Record<string, unknown> = {
        ...restParams,
        ...(chunkCriteria !== undefined ? { SelectionCriteria: chunkCriteria } : {}),
        Page: page,
      };

      const res = await executeApiCall({
        apiName: "direct",
        endpoint: opts.endpoint,
        method: "POST",
        body: { method: "get", params: requestParams },
        account: opts.account,
        client_login: opts.client_login,
        force_refresh: opts.force_refresh,
      });

      if (!res.ok) {
        if (isPlainObject(res.body) && typeof res.body.note === "string") {
          warnings.push(res.body.note);
        }
        batchLogger.warn("Direct paginated fetch failed", {
          endpoint: opts.endpoint,
          status: res.status,
          chunk: chunksExecuted,
        });
        return {
          ok: false,
          status: res.status,
          error: extractDirectError(res.body),
          items,
          truncated,
          totalFetched: items.length,
          chunks: chunksExecuted,
          warnings,
        };
      }

      if (isPlainObject(res.data) && "error" in res.data && res.data.error != null) {
        batchLogger.warn("Direct paginated fetch returned HTTP 200 error payload", {
          endpoint: opts.endpoint,
          status: res.status,
          chunk: chunksExecuted,
        });
        return {
          ok: false,
          status: res.status,
          error: res.data.error,
          items,
          truncated,
          totalFetched: items.length,
          chunks: chunksExecuted,
          warnings,
        };
      }

      const resultObj =
        isPlainObject(res.data) && isPlainObject(res.data.result) ? res.data.result : undefined;
      if (!resultObj) {
        warnings.push(`Missing result object in response from ${opts.endpoint} (chunk ${chunksExecuted}).`);
        break;
      }

      const rawPageItems = resultObj[opts.resultKey];
      const pageItems = Array.isArray(rawPageItems) ? (rawPageItems as T[]) : [];
      const rawLimitedBy = resultObj.LimitedBy;
      const limitedBy =
        typeof rawLimitedBy === "number" && Number.isFinite(rawLimitedBy) ? rawLimitedBy : undefined;

      const currentRemaining = maxTotal - items.length;
      if (pageItems.length > currentRemaining) {
        items.push(...pageItems.slice(0, currentRemaining));
        truncated = true;
        stopAllChunks = true;
        warnings.push(`Reached maxTotal (${maxTotal}); response page was truncated.`);
        break;
      }

      items.push(...pageItems);

      if (limitedBy === undefined) {
        break;
      }

      if (items.length >= maxTotal) {
        truncated = true;
        stopAllChunks = true;
        warnings.push(`Reached maxTotal (${maxTotal}); more items available (LimitedBy=${limitedBy}).`);
        break;
      }

      if (offset !== undefined && limitedBy <= offset) {
        warnings.push(
          `Pagination stalled on ${opts.endpoint}: LimitedBy (${limitedBy}) <= Offset (${offset}).`,
        );
        break;
      }

      offset = limitedBy;
    }

    if (stopAllChunks) {
      break;
    }
  }

  batchLogger.debug("Direct paginated fetch complete", {
    endpoint: opts.endpoint,
    totalFetched: items.length,
    chunks: chunksExecuted,
    truncated,
  });

  return {
    ok: true,
    items,
    truncated,
    totalFetched: items.length,
    chunks: chunksExecuted,
    warnings,
  };
}

/**
 * Convert Direct micros (integer or numeric string) into currency units,
 * rounded to `decimals` places. Returns `0` for null/undefined/NaN.
 */
export function microsToCurrency(
  micros: number | string | null | undefined,
  decimals = 2,
): number {
  if (micros === null || micros === undefined) return 0;
  let numeric: number;
  if (typeof micros === "string") {
    const trimmed = micros.trim();
    if (!trimmed) return 0;
    numeric = Number(trimmed);
  } else {
    numeric = micros;
  }
  if (!Number.isFinite(numeric)) return 0;
  const safeDecimals = Number.isInteger(decimals) ? Math.max(0, Math.min(20, decimals)) : 2;
  const rounded = Number((numeric / MICROS_PER_UNIT).toFixed(safeDecimals));
  return rounded === 0 ? 0 : rounded;
}

/**
 * Convert currency units into integer Direct micros.
 */
export function currencyToMicros(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  const micros = Math.round(amount * MICROS_PER_UNIT);
  return micros === 0 ? 0 : micros;
}

export interface CurrencyAmount {
  micros: number;
  amount: number;
}

export interface AccountCurrencyMinimums {
  currency: string | null;
  login: string | null;
  minimums: {
    dailyBudget: CurrencyAmount | null;
    weeklySpendLimit: CurrencyAmount | null;
    bid: CurrencyAmount | null;
    maximumBid: CurrencyAmount | null;
    averageCpc: CurrencyAmount | null;
  };
  warnings: string[];
}

interface DirectClientRecord {
  Login?: string;
  Currency?: string;
}

interface DirectCurrencyProperty {
  Name?: string;
  Value?: unknown;
}

interface DirectCurrencyEntry {
  Currency?: string;
  Properties?: DirectCurrencyProperty[];
  [key: string]: unknown;
}

function readCurrencyPropertyMicros(entry: DirectCurrencyEntry, propName: string): CurrencyAmount | null {
  let raw: unknown;
  if (Array.isArray(entry.Properties)) {
    const found = entry.Properties.find((p) => p?.Name === propName);
    raw = found?.Value;
  }
  if (raw === undefined && propName in entry) {
    raw = entry[propName];
  }
  if (raw === null || raw === undefined) return null;
  const numeric = typeof raw === "string" ? (raw.trim() ? Number(raw.trim()) : NaN) : Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  const micros = Math.round(numeric);
  return {
    micros: micros === 0 ? 0 : micros,
    amount: microsToCurrency(micros),
  };
}

/**
 * Resolve the cabinet's currency via `Clients.get` and extract currency floors
 * from `Dictionaries.get { DictionaryNames: ["Currencies"] }`.
 *
 * Gracefully returns partial defaults and warnings when `/clients` returns
 * empty (e.g. agency accounts called without `client_login`).
 */
export async function fetchAccountCurrencyAndMinimums(opts: {
  account?: string;
  client_login?: string;
}): Promise<AccountCurrencyMinimums> {
  const warnings: string[] = [];
  const emptyMinimums = {
    dailyBudget: null,
    weeklySpendLimit: null,
    bid: null,
    maximumBid: null,
    averageCpc: null,
  };

  const [clientsRes, dictRes] = await Promise.all([
    executeApiCall({
      apiName: "direct",
      endpoint: "/json/v5/clients",
      method: "POST",
      body: { method: "get", params: { FieldNames: ["Login", "Currency"] } },
      account: opts.account,
      client_login: opts.client_login,
    }),
    executeApiCall({
      apiName: "direct",
      endpoint: "/json/v5/dictionaries",
      method: "POST",
      body: { method: "get", params: { DictionaryNames: ["Currencies"] } },
      account: opts.account,
      client_login: opts.client_login,
    }),
  ]);

  let currency: string | null = null;
  let login: string | null = opts.client_login ?? null;

  if (!clientsRes.ok) {
    warnings.push(`Clients.get failed (status ${clientsRes.status}); account currency unavailable.`);
  } else if (isPlainObject(clientsRes.data) && "error" in clientsRes.data && clientsRes.data.error != null) {
    warnings.push("Clients.get returned an API error; account currency unavailable.");
  } else {
    const clients =
      isPlainObject(clientsRes.data) &&
      isPlainObject(clientsRes.data.result) &&
      Array.isArray(clientsRes.data.result.Clients)
        ? (clientsRes.data.result.Clients as DirectClientRecord[])
        : [];

    if (clients.length === 0) {
      warnings.push(
        "Clients.get returned no client records; pass client_login explicitly for agency accounts.",
      );
    } else {
      const targetLogin = opts.client_login?.trim().toLowerCase();
      const matched =
        (targetLogin
          ? clients.find((c) => typeof c.Login === "string" && c.Login.trim().toLowerCase() === targetLogin)
          : undefined) ?? clients[0];

      if (typeof matched.Login === "string" && matched.Login.trim()) {
        login = matched.Login.trim();
      }
      if (typeof matched.Currency === "string" && matched.Currency.trim()) {
        currency = matched.Currency.trim().toUpperCase();
      } else {
        warnings.push("Clients.get returned a client record without a Currency field.");
      }
    }
  }

  if (!dictRes.ok) {
    warnings.push(`Dictionaries.get failed (status ${dictRes.status}); currency minimums unavailable.`);
    return { currency, login, minimums: emptyMinimums, warnings };
  }

  if (isPlainObject(dictRes.data) && "error" in dictRes.data && dictRes.data.error != null) {
    warnings.push("Dictionaries.get returned an API error; currency minimums unavailable.");
    return { currency, login, minimums: emptyMinimums, warnings };
  }

  const currencies =
    isPlainObject(dictRes.data) &&
    isPlainObject(dictRes.data.result) &&
    Array.isArray(dictRes.data.result.Currencies)
      ? (dictRes.data.result.Currencies as DirectCurrencyEntry[])
      : [];

  if (currencies.length === 0) {
    warnings.push("Dictionaries.get returned no Currencies entries.");
    return { currency, login, minimums: emptyMinimums, warnings };
  }

  if (!currency) {
    return { currency: null, login, minimums: emptyMinimums, warnings };
  }

  const currencyEntry = currencies.find(
    (c) => typeof c.Currency === "string" && c.Currency.trim().toUpperCase() === currency,
  );
  if (!currencyEntry) {
    warnings.push(`Currency '${currency}' was not found in Dictionaries.get Currencies.`);
    return { currency, login, minimums: emptyMinimums, warnings };
  }

  return {
    currency,
    login,
    minimums: {
      dailyBudget: readCurrencyPropertyMicros(currencyEntry, "MinimumDailyBudget"),
      weeklySpendLimit: readCurrencyPropertyMicros(currencyEntry, "MinimumWeeklySpendLimit"),
      bid: readCurrencyPropertyMicros(currencyEntry, "MinimumBid"),
      maximumBid: readCurrencyPropertyMicros(currencyEntry, "MaximumBid"),
      averageCpc: readCurrencyPropertyMicros(currencyEntry, "MinimumAverageCPC"),
    },
    warnings,
  };
}

export interface SanitizedNegativeKeyword {
  original: string;
  sanitized: string;
  changed: boolean;
  valid: boolean;
  warnings: string[];
}

function extractPhraseWords(phrase: string): string[] {
  if (!phrase) return [];
  return phrase
    .split(/\s+/)
    .map((token) => token.replace(/^[!+\-"[\]]+|[!+\-"[\]]+$/g, ""))
    .filter((token) => token.length > 0);
}

function hasUnbalancedDelimiters(phrase: string): string | null {
  let quoteCount = 0;
  let bracketDepth = 0;
  for (const ch of phrase) {
    if (ch === "\"") quoteCount++;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") {
      bracketDepth--;
      if (bracketDepth < 0) return "Unbalanced square brackets ([]) in phrase.";
    }
  }
  if (quoteCount % 2 !== 0) return "Unbalanced quotes (\"\") in phrase.";
  if (bracketDepth !== 0) return "Unbalanced square brackets ([]) in phrase.";
  return null;
}

/**
 * Normalize Yandex Direct negative-keyword syntax traps (such as decimal
 * numbers glued to letters like `8.5spjff` or `832.4х5000`, invalid dot-letter
 * tokens, unsupported punctuation, and repeated whitespace) while preserving
 * valid Direct operators (`-`, `!`, `+`, `""`, `[]`), and validate against
 * Direct's 7-word, 4096-character, and 35-character-per-word limits.
 */
export function sanitizeNegativeKeyword(phrase: string): SanitizedNegativeKeyword {
  const original = phrase;
  let s = phrase;

  // 1. Split decimal numbers immediately followed by letters (e.g. 8.5spjff -> 8.5 spjff, 832.4х5000 -> 832.4 х5000)
  s = s.replace(/(\d+(?:\.\d+)+)([\p{L}])/gu, "$1 $2");

  // 2. Replace any dot that is NOT strictly between two digits (e.g. foo.bar, .ru, 8.spjff, word.)
  s = s.replace(/(?<!\d)\.|\.(?!\d)/g, " ");

  // 3. Strip unsupported punctuation while preserving letters, digits, whitespace,
  //    valid decimal dots, and Direct operators (-, !, +, ", [, ])
  s = s.replace(/[^\p{L}\p{N}\s.\-!+"[\]]/gu, " ");

  // 4. Collapse whitespace and trim
  const sanitized = s.replace(/\s+/g, " ").trim();
  const changed = sanitized !== original;

  const warnings: string[] = [];
  let valid = true;

  if (sanitized.length === 0) {
    valid = false;
    warnings.push("Negative keyword is empty after sanitization.");
  }

  if (sanitized.length > DIRECT_NEGATIVE_MAX_CHARS) {
    valid = false;
    warnings.push(
      `Phrase exceeds Direct ${DIRECT_NEGATIVE_MAX_CHARS}-character limit (${sanitized.length} chars).`,
    );
  }

  const words = extractPhraseWords(sanitized);
  if (sanitized.length > 0 && words.length === 0) {
    valid = false;
    warnings.push("Negative keyword contains no words.");
  }
  if (words.length > DIRECT_NEGATIVE_MAX_WORDS) {
    valid = false;
    warnings.push(
      `Phrase exceeds Direct ${DIRECT_NEGATIVE_MAX_WORDS}-word limit (${words.length} words).`,
    );
  }

  const longWords = words.filter((w) => w.length > DIRECT_NEGATIVE_MAX_WORD_LENGTH);
  if (longWords.length > 0) {
    valid = false;
    warnings.push(
      `Word exceeds Direct ${DIRECT_NEGATIVE_MAX_WORD_LENGTH}-character word-length limit (${longWords[0].length} chars).`,
    );
  }

  const delimiterIssue = hasUnbalancedDelimiters(sanitized);
  if (delimiterIssue) {
    warnings.push(delimiterIssue);
  }

  return {
    original,
    sanitized,
    changed,
    valid,
    warnings,
  };
}
