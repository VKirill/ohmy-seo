import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createMcpClient, parseCommonArgs, redactSecrets } from "./mcp-client.mjs";
import { writeReportOutput } from "./formatters.mjs";

const MOSCOW_OFFSET_MS = 3 * 3600_000;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Return true when the current module was invoked directly as a CLI script.
 * @param {string} metaUrl
 * @returns {boolean}
 */
export function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  return metaUrl === pathToFileURL(resolve(process.argv[1])).href;
}

/**
 * Validate YYYY-MM-DD calendar date.
 * @param {string} value
 * @returns {boolean}
 */
export function isValidDateString(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const dt = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === value;
}

export function formatMoscowDate(date = new Date()) {
  return new Date(date.getTime() + MOSCOW_OFFSET_MS).toISOString().slice(0, 10);
}

export function shiftDateDays(dateStr, deltaDays) {
  const base = new Date(`${dateStr}T00:00:00Z`);
  return new Date(base.getTime() + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

export function countDaysInclusive(from, to) {
  const start = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  return Math.max(1, Math.round((end - start) / DAY_MS) + 1);
}

/**
 * Parse a string, array of strings/numbers, or undefined into unique positive integers.
 * @param {unknown} raw
 * @param {string} fieldName
 * @returns {number[] | undefined}
 */
export function parsePositiveIntList(raw, fieldName) {
  if (raw === undefined || raw === null) return undefined;
  const tokens = Array.isArray(raw)
    ? raw.flatMap((item) => (typeof item === "string" ? item.split(",") : [item]))
    : typeof raw === "string"
      ? raw.split(",")
      : [raw];

  const out = [];
  const seen = new Set();
  for (const token of tokens) {
    const str = String(token).trim();
    if (!str) continue;
    const num = Number(str);
    if (!Number.isInteger(num) || num <= 0) {
      throw new Error(`Invalid ${fieldName} value "${str}": expected positive integer.`);
    }
    if (!seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Parse an optional positive integer option.
 * @param {unknown} raw
 * @param {string} fieldName
 * @param {number} [fallback]
 * @returns {number | undefined}
 */
export function parseOptionalInt(raw, fieldName, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num)) {
    throw new Error(`Invalid ${fieldName} "${raw}": expected integer.`);
  }
  return num;
}

/**
 * Parse an optional finite number option.
 * @param {unknown} raw
 * @param {string} fieldName
 * @param {number} [fallback]
 * @returns {number | undefined}
 */
export function parseOptionalNumber(raw, fieldName, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid ${fieldName} "${raw}": expected number.`);
  }
  return num;
}

/**
 * Normalize common CLI / programmatic options across all analyst scripts.
 * @param {Record<string, unknown>} [opts]
 */
export function normalizeCommonOptions(opts = {}) {
  const formatRaw = typeof opts.format === "string" ? opts.format.trim().toLowerCase() : "md";
  if (!["md", "json", "csv"].includes(formatRaw)) {
    throw new Error(`Invalid format "${opts.format}". Expected md, json, or csv.`);
  }

  const rawCounter = opts.counterId ?? opts.counter_id;
  const counterId =
    rawCounter !== undefined && rawCounter !== null && String(rawCounter).trim() !== ""
      ? String(rawCounter).trim()
      : undefined;

  const account =
    typeof opts.account === "string" && opts.account.trim() !== ""
      ? opts.account.trim()
      : undefined;

  const rawClientLogin = opts.clientLogin ?? opts.client_login;
  const clientLogin =
    typeof rawClientLogin === "string" && rawClientLogin.trim() !== ""
      ? rawClientLogin.trim()
      : undefined;

  return {
    account,
    clientLogin,
    from: typeof opts.from === "string" && opts.from.trim() ? opts.from.trim() : undefined,
    to: typeof opts.to === "string" && opts.to.trim() ? opts.to.trim() : undefined,
    compareFrom:
      typeof (opts.compareFrom ?? opts.compare_from) === "string" &&
      String(opts.compareFrom ?? opts.compare_from).trim()
        ? String(opts.compareFrom ?? opts.compare_from).trim()
        : undefined,
    compareTo:
      typeof (opts.compareTo ?? opts.compare_to) === "string" &&
      String(opts.compareTo ?? opts.compare_to).trim()
        ? String(opts.compareTo ?? opts.compare_to).trim()
        : undefined,
    campaignIds: parsePositiveIntList(
      opts.campaignIds ?? opts.campaign_ids ?? opts.campaigns,
      "campaigns",
    ),
    counterId,
    goalIds: parsePositiveIntList(opts.goalIds ?? opts.goal_ids ?? opts.goals, "goals"),
    format: formatRaw,
    out: typeof opts.out === "string" && opts.out.trim() ? opts.out.trim() : undefined,
  };
}

/**
 * Resolve primary [from, to] date window (Europe/Moscow) defaulting to N days ending yesterday.
 * @param {{ from?: string, to?: string }} opts
 * @param {number} [defaultDays]
 * @param {Date} [now]
 */
export function resolveDateWindow(opts, defaultDays = 7, now = new Date()) {
  const yesterday = shiftDateDays(formatMoscowDate(now), -1);
  let from = opts.from;
  let to = opts.to;

  if (from && !isValidDateString(from)) {
    throw new Error(`Invalid --from date "${from}". Expected YYYY-MM-DD.`);
  }
  if (to && !isValidDateString(to)) {
    throw new Error(`Invalid --to date "${to}". Expected YYYY-MM-DD.`);
  }

  if (!from && !to) {
    to = yesterday;
    from = shiftDateDays(to, -(defaultDays - 1));
  } else if (from && !to) {
    to = yesterday >= from ? yesterday : from;
  } else if (!from && to) {
    from = shiftDateDays(to, -(defaultDays - 1));
  }

  if (from > to) {
    throw new Error(`Invalid date window: from (${from}) must be <= to (${to}).`);
  }

  return {
    from,
    to,
    days: countDaysInclusive(from, to),
    isExplicit: Boolean(opts.from || opts.to),
  };
}

/**
 * Resolve current (periodB) and baseline (periodA) comparison windows.
 * @param {{ from?: string, to?: string, compareFrom?: string, compareTo?: string }} opts
 * @param {number} [defaultDays]
 * @param {Date} [now]
 */
export function resolveComparisonWindow(opts, defaultDays = 7, now = new Date()) {
  const current = resolveDateWindow(opts, defaultDays, now);
  let compareFrom = opts.compareFrom;
  let compareTo = opts.compareTo;

  if (compareFrom && !isValidDateString(compareFrom)) {
    throw new Error(`Invalid --compare-from date "${compareFrom}". Expected YYYY-MM-DD.`);
  }
  if (compareTo && !isValidDateString(compareTo)) {
    throw new Error(`Invalid --compare-to date "${compareTo}". Expected YYYY-MM-DD.`);
  }

  if (!compareFrom && !compareTo) {
    compareTo = shiftDateDays(current.from, -1);
    compareFrom = shiftDateDays(compareTo, -(current.days - 1));
  } else if (compareFrom && !compareTo) {
    compareTo = shiftDateDays(compareFrom, current.days - 1);
  } else if (!compareFrom && compareTo) {
    compareFrom = shiftDateDays(compareTo, -(current.days - 1));
  }

  if (compareFrom > compareTo) {
    throw new Error(
      `Invalid comparison window: compare-from (${compareFrom}) must be <= compare-to (${compareTo}).`,
    );
  }

  return {
    periodA: {
      from: compareFrom,
      to: compareTo,
      days: countDaysInclusive(compareFrom, compareTo),
    },
    periodB: {
      from: current.from,
      to: current.to,
      days: current.days,
    },
    hasExplicitWindow: Boolean(opts.from || opts.to || opts.compareFrom || opts.compareTo),
  };
}

/**
 * Build standard account/client_login fields for Direct MCP tool arguments.
 * @param {{ account?: string, clientLogin?: string }} common
 */
export function directAuthArgs(common) {
  return {
    ...(common.account ? { account: common.account } : {}),
    ...(common.clientLogin ? { client_login: common.clientLogin } : {}),
  };
}

/**
 * Extract linked Metrika CounterIds if exposed on account_health or campaign objects.
 * @param {unknown} accountHealth
 * @returns {string[]}
 */
export function extractCounterIdsFromHealth(accountHealth) {
  if (!accountHealth || typeof accountHealth !== "object") return [];
  const found = [];
  const seen = new Set();

  const addCandidate = (val) => {
    if (val === undefined || val === null) return;
    if (Array.isArray(val)) {
      for (const item of val) addCandidate(item);
      return;
    }
    if (typeof val === "object" && Array.isArray(val.Items)) {
      for (const item of val.Items) addCandidate(item);
      return;
    }
    const str = String(val).trim();
    if (/^\d+$/.test(str) && str !== "0" && !seen.has(str)) {
      seen.add(str);
      found.push(str);
    }
  };

  addCandidate(accountHealth.counter_ids);
  addCandidate(accountHealth.CounterIds);
  addCandidate(accountHealth.counter_id);
  addCandidate(accountHealth.summary?.counter_ids);
  addCandidate(accountHealth.summary?.CounterIds);

  const lists = [accountHealth.campaigns, accountHealth.top_campaigns];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      addCandidate(item.CounterIds);
      addCandidate(item.counter_ids);
      addCandidate(item.counter_id);
      addCandidate(item.UnifiedCampaign?.CounterIds);
      addCandidate(item.TextCampaign?.CounterIds);
    }
  }

  return found;
}

function writeStageStderr(scriptName, stageName, fields) {
  const parts = [`[${scriptName}]`, `stage=${stageName}`];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    parts.push(`${k}=${redactSecrets(String(v))}`);
  }
  process.stderr.write(`${parts.join(" ")}\n`);
}

function extractToolErrorMessage(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.isError === true) {
    return typeof payload.error === "string"
      ? payload.error
      : typeof payload.message === "string"
        ? payload.message
        : "MCP tool returned isError=true";
  }
  if (payload.ok === false && payload.pending !== true) {
    if (typeof payload.error === "string") return payload.error;
    if (payload.error && typeof payload.error === "object") {
      return payload.error.message || payload.error.error_string || JSON.stringify(payload.error);
    }
    if (typeof payload.message === "string") return payload.message;
    return "MCP tool returned ok=false";
  }
  return null;
}

/**
 * Execute an MCP orchestration stage with stderr timing logs and optional graceful degradation.
 * @param {string} scriptName
 * @param {string} stageName
 * @param {() => Promise<unknown>} fn
 * @param {{ required?: boolean }} [opts]
 */
export async function runStage(scriptName, stageName, fn, opts = {}) {
  const required = Boolean(opts.required);
  const startedAt = Date.now();
  writeStageStderr(scriptName, stageName, { status: "start" });

  try {
    const data = await fn();
    const durationMs = Date.now() - startedAt;

    if (data === undefined || data === null) {
      const msg = "Stage returned empty response";
      writeStageStderr(scriptName, stageName, {
        status: required ? "error" : "skipped",
        ms: durationMs,
        reason: msg,
      });
      if (required) {
        throw new Error(`[${scriptName}] ${stageName}: ${msg}`);
      }
      return { ok: false, stage: stageName, status: "skipped", durationMs, error: msg, data: null };
    }

    const toolErr = extractToolErrorMessage(data);
    if (toolErr) {
      writeStageStderr(scriptName, stageName, {
        status: "error",
        ms: durationMs,
        error: toolErr,
      });
      if (required) {
        throw new Error(`[${scriptName}] ${stageName}: ${toolErr}`);
      }
      return { ok: false, stage: stageName, status: "error", durationMs, error: toolErr, data };
    }

    writeStageStderr(scriptName, stageName, { status: "ok", ms: durationMs });
    return { ok: true, stage: stageName, status: "ok", durationMs, error: null, data };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = redactSecrets(err instanceof Error ? err.message : String(err));
    writeStageStderr(scriptName, stageName, {
      status: "error",
      ms: durationMs,
      error: message,
    });
    if (required) {
      throw err;
    }
    return { ok: false, stage: stageName, status: "error", durationMs, error: message, data: null };
  }
}

/**
 * Format an integer or decimal cleanly for Markdown reports.
 * @param {unknown} val
 * @param {number} [decimals]
 * @returns {string}
 */
export function fmtNum(val, decimals = 0) {
  if (val === null || val === undefined || val === "") return "—";
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/**
 * Shared CLI entrypoint wrapper for all 5 scripts.
 * @param {{
 *   scriptName: string,
 *   usage: string,
 *   extraOptions?: Record<string, { type: "string" | "boolean", short?: string, multiple?: boolean, default?: string | boolean | string[] | boolean[] }>,
 *   run: (client: ReturnType<typeof createMcpClient>, parsed: ReturnType<typeof parseCommonArgs>) => Promise<{ output: string }>,
 * }} config
 */
export async function runCli(config) {
  let parsed;
  try {
    parsed = parseCommonArgs(process.argv.slice(2), config.extraOptions ?? {});
  } catch (err) {
    process.stderr.write(`[${config.scriptName}] ERROR ${redactSecrets(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
    return;
  }

  if (parsed.help) {
    process.stdout.write(`${config.usage.trimEnd()}\n`);
    return;
  }

  const client = createMcpClient({
    url: parsed.url,
    token: parsed.token,
    stdio: parsed.stdio,
    serverCmd: parsed.serverCmd,
  });

  try {
    const result = await config.run(client, parsed);
    writeReportOutput(result.output, parsed.out);
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    process.stderr.write(`[${config.scriptName}] FATAL ${msg}\n`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}
