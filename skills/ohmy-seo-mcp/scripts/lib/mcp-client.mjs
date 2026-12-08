import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const MAX_SAFE = 9007199254740991n; // 2^53 - 1
const MIN_SAFE = -9007199254740991n;

const DEFAULT_MCP_URL = "https://mcp.ohmy-seo.ru/mcp";
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const MAX_SINGLE_POLL_WAIT_MS = 30_000;
const DEFAULT_MAX_POLL_WAIT_MS = 180_000;
const DEFAULT_HTTP_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_AFTER_MS = 60_000;
const RETRIABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const SENSITIVE_META_KEY_RE = /^(token|auth|authorization|api_?key|secret|password|ohmy_seo_mcp_auth|ohmy_seo_api_key)$/i;

const redactedSecrets = new Set();
let verboseLogging = false;

/**
 * Register a secret value so logStep never emits it to stderr.
 * @param {string | undefined | null} secret
 */
export function registerRedactedSecret(secret) {
  if (typeof secret === "string" && secret.trim().length >= 4) {
    redactedSecrets.add(secret.trim());
  }
}

/**
 * Enable or disable debug-level logs in logStep.
 * @param {boolean} enabled
 */
export function setVerbose(enabled) {
  verboseLogging = Boolean(enabled);
}

function isVerboseEnabled() {
  return verboseLogging || Boolean(process.env.DEBUG) || process.env.OHMY_SEO_VERBOSE === "1";
}

/**
 * Scrub bearer tokens, ohmy_ API keys, and registered secrets from any string.
 * @param {string} input
 * @returns {string}
 */
export function redactSecrets(input) {
  if (typeof input !== "string" || input.length === 0) return String(input ?? "");
  let out = input
    .replace(/(Bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/\bohmy_[A-Za-z0-9._-]+/g, "ohmy_[REDACTED]");

  const envSecrets = [process.env.OHMY_SEO_MCP_AUTH, process.env.OHMY_SEO_API_KEY];
  for (const secret of [...redactedSecrets, ...envSecrets]) {
    if (typeof secret === "string" && secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function sanitizeMetaValue(value, depth = 0) {
  if (depth > 5) return "[Truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) return redactSecrets(value.message);
  if (Array.isArray(value)) return value.map((item) => sanitizeMetaValue(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_META_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeMetaValue(val, depth + 1);
      }
    }
    return out;
  }
  return redactSecrets(String(value));
}

/**
 * Write structured diagnostic messages ONLY to stderr (never stdout).
 * @param {string} tag
 * @param {"debug" | "info" | "warn" | "error"} level
 * @param {string} message
 * @param {Record<string, unknown>} [meta]
 */
export function logStep(tag, level, message, meta) {
  const normalizedLevel = String(level || "info").toLowerCase();
  if (normalizedLevel === "debug" && !isVerboseEnabled()) {
    return;
  }
  const safeMessage = redactSecrets(String(message ?? ""));
  let metaSuffix = "";
  if (meta && typeof meta === "object" && Object.keys(meta).length > 0) {
    const cleanMeta = sanitizeMetaValue(meta);
    metaSuffix = ` ${JSON.stringify(cleanMeta)}`;
  }
  process.stderr.write(`[ohmy-seo-script][${tag}] ${normalizedLevel.toUpperCase()} ${safeMessage}${metaSuffix}\n`);
}

/**
 * Wrap out-of-string integer literals exceeding Number.MAX_SAFE_INTEGER in double quotes
 * before JSON.parse so 19-digit Yandex Direct ad_ids survive as exact strings.
 * @param {string} text
 * @returns {string}
 */
export function quoteUnsafeIntegers(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  let inStr = false;

  while (i < n) {
    const c = text[i];

    if (inStr) {
      out += c;
      if (c === "\\") {
        i++;
        if (i < n) out += text[i];
      } else if (c === '"') {
        inStr = false;
      }
      i++;
      continue;
    }

    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }

    if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i;
      if (text[j] === "-") j++;
      const digitsStart = j;
      while (j < n && text[j] >= "0" && text[j] <= "9") j++;
      const intDigits = j - digitsStart;

      let isPureInt = true;

      if (text[j] === ".") {
        isPureInt = false;
        j++;
        while (j < n && text[j] >= "0" && text[j] <= "9") j++;
      }

      if (text[j] === "e" || text[j] === "E") {
        isPureInt = false;
        j++;
        if (text[j] === "+" || text[j] === "-") j++;
        while (j < n && text[j] >= "0" && text[j] <= "9") j++;
      }

      const token = text.slice(i, j);

      if (isPureInt && intDigits >= 16) {
        let unsafe = false;
        try {
          const v = BigInt(token);
          unsafe = v > MAX_SAFE || v < MIN_SAFE;
        } catch {
          unsafe = false;
        }
        if (unsafe) {
          out += '"' + token + '"';
          i = j;
          continue;
        }
      }

      out += token;
      i = j;
      continue;
    }

    out += c;
    i++;
  }

  return out;
}

/**
 * JSON.parse that preserves integers beyond 2^53 - 1 as exact strings.
 * @param {string} rawText
 * @returns {unknown}
 */
export function parseJsonSafe(rawText) {
  if (typeof rawText !== "string") {
    throw new TypeError(`parseJsonSafe expected string, got ${typeof rawText}`);
  }
  return JSON.parse(quoteUnsafeIntegers(rawText));
}

function kebabToCamel(key) {
  return key.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function parseCsvList(value) {
  if (typeof value !== "string") return undefined;
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

const COMMON_CLI_OPTIONS = {
  account: { type: "string" },
  "client-login": { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
  "compare-from": { type: "string" },
  "compare-to": { type: "string" },
  campaigns: { type: "string" },
  "counter-id": { type: "string" },
  goals: { type: "string" },
  format: { type: "string", default: "md" },
  out: { type: "string" },
  url: { type: "string" },
  token: { type: "string" },
  stdio: { type: "boolean", default: false },
  "server-cmd": { type: "string" },
  apply: { type: "boolean", default: false },
  confirm: { type: "boolean", default: false },
  verbose: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

/**
 * Parse standard CLI options shared across all ohmy-seo-mcp scripts.
 * @param {string[]} [argv]
 * @param {Record<string, { type: "string" | "boolean", short?: string, multiple?: boolean, default?: string | boolean | string[] | boolean[] }>} [extraOptions]
 */
export function parseCommonArgs(argv = process.argv.slice(2), extraOptions = {}) {
  const options = { ...COMMON_CLI_OPTIONS, ...extraOptions };
  const { values, positionals } = parseArgs({
    args: argv,
    options,
    allowPositionals: true,
    strict: true,
  });

  const formatRaw = typeof values.format === "string" ? values.format.toLowerCase() : "md";
  if (!["md", "json", "csv"].includes(formatRaw)) {
    throw new Error(`Invalid --format "${values.format}". Expected one of: md, json, csv.`);
  }

  if (values.verbose) {
    setVerbose(true);
  }
  if (typeof values.token === "string" && values.token.length > 0) {
    registerRedactedSecret(values.token);
  }

  const normalized = {
    account: values.account,
    clientLogin: values["client-login"],
    from: values.from,
    to: values.to,
    compareFrom: values["compare-from"],
    compareTo: values["compare-to"],
    campaigns: parseCsvList(values.campaigns),
    counterId: values["counter-id"],
    goals: parseCsvList(values.goals),
    format: formatRaw,
    out: values.out,
    url: values.url,
    token: values.token,
    stdio: Boolean(values.stdio),
    serverCmd: values["server-cmd"],
    apply: Boolean(values.apply),
    confirm: Boolean(values.confirm),
    verbose: Boolean(values.verbose),
    help: Boolean(values.help),
    positionals,
    values,
  };

  for (const key of Object.keys(extraOptions)) {
    const camelKey = kebabToCamel(key);
    if (!(camelKey in normalized)) {
      normalized[camelKey] = values[key];
    }
  }

  return normalized;
}

function defaultSleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function parseRetryAfterMs(headerValue, maxMs = MAX_RETRY_AFTER_MS) {
  if (!headerValue || typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const ms = Math.ceil(Number(trimmed) * 1000);
    return Math.max(0, Math.min(ms, maxMs));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, Math.min(timestamp - Date.now(), maxMs));
  }
  return null;
}

/**
 * Parse either plain JSON or text/event-stream (SSE) JSON-RPC payloads via parseJsonSafe.
 * @param {string} rawText
 * @param {string} contentType
 * @param {number | string} expectedId
 */
function parseMcpHttpResponse(rawText, contentType, expectedId) {
  const ct = String(contentType || "").toLowerCase();
  const looksLikeSse = ct.includes("text/event-stream") || (!rawText.trimStart().startsWith("{") && /^data:/m.test(rawText));

  if (!looksLikeSse) {
    return parseJsonSafe(rawText);
  }

  const lines = rawText.split(/\r?\n/);
  const messages = [];
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return;
    messages.push(parseJsonSafe(payload));
  };

  for (const line of lines) {
    if (line === "") {
      flushEvent();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  flushEvent();

  if (messages.length === 0) {
    throw new Error("Empty SSE response from MCP server");
  }

  const exactMatch = messages.find((msg) => msg && typeof msg === "object" && msg.id === expectedId);
  if (exactMatch) return exactMatch;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && typeof msg === "object" && ("result" in msg || "error" in msg)) {
      return msg;
    }
  }
  return messages[messages.length - 1];
}

function splitCommandLine(cmdStr) {
  const parts = [];
  let current = "";
  let quote = null;
  let escaping = false;

  for (let i = 0; i < cmdStr.length; i++) {
    const ch = cmdStr[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
}

function resolveStdioCommand(serverCmd) {
  if (Array.isArray(serverCmd) && serverCmd.length > 0) {
    return { command: String(serverCmd[0]), args: serverCmd.slice(1).map(String) };
  }
  if (typeof serverCmd === "string" && serverCmd.trim().length > 0) {
    const parts = splitCommandLine(serverCmd.trim());
    if (parts.length > 0) {
      return { command: parts[0], args: parts.slice(1) };
    }
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const localDist = resolve(here, "../../../../packages/yandex-seo/dist/index.js");
  if (existsSync(localDist)) {
    return { command: process.execPath, args: [localDist] };
  }
  return { command: "mcp-yandex-seo", args: [] };
}

function createHttpTransport(opts) {
  const url = opts.url || process.env.OHMY_SEO_MCP_URL || DEFAULT_MCP_URL;
  const token = opts.token || process.env.OHMY_SEO_MCP_AUTH || process.env.OHMY_SEO_API_KEY || "";
  if (token) {
    registerRedactedSecret(token);
  }

  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const defaultSleepFn = opts.sleep ?? defaultSleep;
  let nextId = 1;

  logStep("mcp-client", "debug", "Initialized Streamable HTTP transport", { url });

  async function request(method, params, { sleep = defaultSleepFn, timeoutMs = requestTimeoutMs } = {}) {
    const id = nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const fetchFn = opts.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("Global fetch is unavailable; Node.js >= 22 is required.");
    }

    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
      if (timer && typeof timer.unref === "function") timer.unref();

      try {
        const res = await fetchFn(url, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
        if (timer) clearTimeout(timer);

        const rawText = await res.text();
        if (res.ok) {
          if (!rawText.trim()) {
            throw new Error(`MCP server returned empty HTTP ${res.status} body for ${method}`);
          }
          return parseMcpHttpResponse(rawText, res.headers?.get?.("content-type") ?? "", id);
        }

        if (RETRIABLE_HTTP_STATUSES.has(res.status) && attempt < maxRetries) {
          const retryAfterHeader = res.headers?.get?.("retry-after");
          const retryAfterMs = parseRetryAfterMs(retryAfterHeader, maxRetryAfterMs);
          const waitMs = retryAfterMs ?? Math.min(retryDelayMs * 2 ** attempt, maxRetryAfterMs);
          logStep("mcp-client", "warn", `Retrying MCP HTTP ${res.status}`, {
            method,
            attempt: attempt + 1,
            waitMs,
          });
          await sleep(waitMs);
          continue;
        }

        let detail = rawText.slice(0, 500);
        try {
          const parsedErr = parseJsonSafe(rawText);
          if (parsedErr && typeof parsedErr === "object") {
            detail = parsedErr.error?.message ?? parsedErr.error ?? detail;
          }
        } catch {
          // Keep raw snippet
        }
        const authHint =
          res.status === 401 || res.status === 403
            ? " Check OHMY_SEO_MCP_AUTH / OHMY_SEO_API_KEY / --token (or pass --stdio for local MCP)."
            : "";
        throw new Error(redactSecrets(`MCP HTTP ${res.status} calling ${method}: ${detail}${authHint}`));
      } catch (err) {
        if (timer) clearTimeout(timer);
        lastErr = err;
        const message = err instanceof Error ? err.message : String(err);
        // Do not retry non-retriable HTTP errors that we explicitly threw above.
        if (message.startsWith("MCP HTTP ")) {
          throw err;
        }
        if (attempt < maxRetries) {
          const waitMs = Math.min(retryDelayMs * 2 ** attempt, maxRetryAfterMs);
          logStep("mcp-client", "warn", "Retrying MCP HTTP after network/timeout error", {
            method,
            attempt: attempt + 1,
            waitMs,
            error: message,
          });
          await sleep(waitMs);
          continue;
        }
      }
    }

    throw new Error(redactSecrets(`MCP HTTP request failed after ${maxRetries + 1} attempts: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`));
  }

  return {
    transport: "http",
    request,
    async close() {},
  };
}

function createStdioTransport(opts) {
  const { command, args } = resolveStdioCommand(opts.serverCmd);
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  let nextId = 1;
  let child = null;
  let rl = null;
  let initPromise = null;
  let closed = false;
  const stderrBuffer = [];
  const pending = new Map();

  logStep("mcp-client", "debug", "Configured stdio transport", { command, args });

  function rejectAllPending(reason) {
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(reason);
    }
    pending.clear();
  }

  function ensureStarted() {
    if (closed) {
      throw new Error("MCP stdio client is already closed");
    }
    if (initPromise) return initPromise;

    initPromise = (async () => {
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...(opts.env ?? {}) },
      });

      child.on("error", (err) => {
        rejectAllPending(new Error(redactSecrets(`Failed to start stdio MCP server (${command}): ${err.message}`)));
      });

      child.on("exit", (code, signal) => {
        if (!closed) {
          const stderrTail = stderrBuffer.slice(-5).join(" | ");
          const suffix = stderrTail ? ` (${stderrTail})` : "";
          rejectAllPending(new Error(redactSecrets(`MCP stdio server exited unexpectedly (code=${code}, signal=${signal})${suffix}`)));
        }
      });

      if (child.stderr) {
        const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
        stderrRl.on("line", (line) => {
          stderrBuffer.push(line);
          if (stderrBuffer.length > 20) stderrBuffer.shift();
          logStep("stdio", "debug", line);
        });
      }

      rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = parseJsonSafe(trimmed);
        } catch (err) {
          logStep("stdio", "warn", "Ignoring invalid JSON line from MCP server", {
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) {
          return;
        }
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(msg);
      });

      await sendRaw("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "ohmy-seo-skill-script", version: "1.0.0" },
      }, requestTimeoutMs);

      sendNotification("notifications/initialized");
    })();

    return initPromise;
  }

  function sendNotification(method, params) {
    if (!child || !child.stdin || child.stdin.destroyed) return;
    const payload = params === undefined
      ? { jsonrpc: "2.0", method }
      : { jsonrpc: "2.0", method, params };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function sendRaw(method, params, timeoutMs = requestTimeoutMs) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (!child || !child.stdin || child.stdin.destroyed) {
        rejectPromise(new Error("MCP stdio process stdin is not writable"));
        return;
      }
      const id = nextId++;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            pending.delete(id);
            rejectPromise(new Error(`MCP stdio timeout after ${timeoutMs}ms calling ${method}`));
          }, timeoutMs)
        : null;
      if (timer && typeof timer.unref === "function") timer.unref();

      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
        if (err) {
          pending.delete(id);
          if (timer) clearTimeout(timer);
          rejectPromise(err);
        }
      });
    });
  }

  async function request(method, params, { timeoutMs = requestTimeoutMs } = {}) {
    await ensureStarted();
    return sendRaw(method, params, timeoutMs);
  }

  async function close() {
    if (closed) return;
    closed = true;
    rejectAllPending(new Error("MCP stdio client closed"));
    try {
      rl?.close();
    } catch {
      // ignore
    }
    if (!child) return;

    const proc = child;
    child = null;

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.end();
      }
    } catch {
      // ignore
    }

    if (proc.exitCode !== null || proc.signalCode !== null) {
      return;
    }

    await new Promise((resolvePromise) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolvePromise();
      };
      proc.once("exit", done);
      try {
        proc.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
        done();
      }, 1000);
      if (typeof killTimer.unref === "function") killTimer.unref();
    });
  }

  return {
    transport: "stdio",
    request,
    close,
  };
}

function extractToolText(result) {
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content)) {
    const textItem = result.content.find((item) => item && item.type === "text" && typeof item.text === "string");
    if (textItem) return textItem.text;
    const first = result.content[0];
    if (first && typeof first.text === "string") return first.text;
  }
  return "";
}

function parseToolPayload(text) {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return parseJsonSafe(trimmed);
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * Create a unified MCP client supporting both Streamable HTTP and local stdio transports.
 * @param {object} [opts]
 */
export function createMcpClient(opts = {}) {
  const useStdio = Boolean(opts.stdio) ||
    (typeof opts.serverCmd === "string" ? opts.serverCmd.trim().length > 0 : Array.isArray(opts.serverCmd) && opts.serverCmd.length > 0);

  const driver = useStdio ? createStdioTransport(opts) : createHttpTransport(opts);
  const defaultSleepFn = opts.sleep ?? defaultSleep;

  async function callTool(name, args = {}, callOpts = {}) {
    const {
      autoPollPending = true,
      maxPollWaitMs = DEFAULT_MAX_POLL_WAIT_MS,
      sleep = defaultSleepFn,
      allowError = false,
      timeoutMs,
    } = callOpts;

    const startedAt = Date.now();
    let currentArgs = { ...(args ?? {}) };
    let pollAttempts = 0;
    let simulatedWaitedMs = 0;

    while (true) {
      const rpcResp = await driver.request(
        "tools/call",
        { name, arguments: currentArgs },
        { sleep, timeoutMs },
      );

      if (rpcResp && typeof rpcResp === "object" && rpcResp.error) {
        const errMsg = redactSecrets(`MCP error calling ${name} (${rpcResp.error.code ?? "unknown"}): ${rpcResp.error.message ?? "Unknown error"}`);
        if (allowError) {
          return { isError: true, error: errMsg, rpcError: rpcResp.error };
        }
        const err = new Error(errMsg);
        err.code = rpcResp.error.code;
        err.toolName = name;
        throw err;
      }

      const result = rpcResp?.result;
      const text = extractToolText(result);
      const payload = parseToolPayload(text);

      if (result?.isError) {
        const msg = redactSecrets(
          typeof payload === "object" && payload !== null && typeof payload.error === "string"
            ? payload.error
            : text || `Tool ${name} returned isError=true`,
        );
        if (allowError) {
          return { isError: true, error: msg, payload };
        }
        const err = new Error(`Tool ${name} failed: ${msg}`);
        err.isToolError = true;
        err.toolName = name;
        err.payload = payload;
        throw err;
      }

      const isPending =
        Boolean(autoPollPending) &&
        payload !== null &&
        typeof payload === "object" &&
        !Array.isArray(payload) &&
        payload.pending === true &&
        typeof payload.report_name === "string" &&
        payload.report_name.length > 0;

      if (!isPending) {
        logStep("mcp-client", "debug", `Tool ${name} completed`, {
          transport: driver.transport,
          duration_ms: Date.now() - startedAt,
          poll_attempts: pollAttempts,
        });
        return payload;
      }

      const elapsedMs = Math.max(Date.now() - startedAt, simulatedWaitedMs);
      const remainingMs = maxPollWaitMs - elapsedMs;
      if (remainingMs <= 0) {
        const timeoutMsg = `Tool ${name} stayed pending after ${maxPollWaitMs}ms (report_name=${payload.report_name})`;
        logStep("mcp-client", "warn", timeoutMsg, { report_name: payload.report_name });
        if (allowError) {
          return payload;
        }
        const err = new Error(timeoutMsg);
        err.isPendingTimeout = true;
        err.reportName = payload.report_name;
        err.payload = payload;
        throw err;
      }

      const requestedWait =
        typeof payload.retry_after_ms === "number" && Number.isFinite(payload.retry_after_ms) && payload.retry_after_ms > 0
          ? payload.retry_after_ms
          : DEFAULT_POLL_INTERVAL_MS;
      const waitMs = Math.max(1, Math.min(requestedWait, MAX_SINGLE_POLL_WAIT_MS, remainingMs));

      pollAttempts++;
      logStep("mcp-client", "info", `Report pending for ${name}, polling again`, {
        report_name: payload.report_name,
        wait_ms: waitMs,
        attempt: pollAttempts,
      });

      await sleep(waitMs);
      simulatedWaitedMs += waitMs;
      currentArgs = { ...currentArgs, report_name: payload.report_name };
    }
  }

  async function listTools(callOpts = {}) {
    const rpcResp = await driver.request("tools/list", {}, {
      sleep: callOpts.sleep ?? defaultSleepFn,
      timeoutMs: callOpts.timeoutMs,
    });
    if (rpcResp?.error) {
      throw new Error(redactSecrets(`MCP error listing tools (${rpcResp.error.code ?? "unknown"}): ${rpcResp.error.message ?? "Unknown error"}`));
    }
    return Array.isArray(rpcResp?.result?.tools) ? rpcResp.result.tools : [];
  }

  return {
    transport: driver.transport,
    callTool,
    listTools,
    close: () => driver.close(),
  };
}
