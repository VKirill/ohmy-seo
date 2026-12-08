import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const CURRENCY_SYMBOLS = {
  RUB: "₽",
  USD: "$",
  EUR: "€",
  KZT: "₸",
  BYN: "BYN",
  TRY: "₺",
  GBP: "£",
  UAH: "₴",
};

function isMissing(value) {
  return value === null || value === undefined || (typeof value === "number" && Number.isNaN(value));
}

function normalizeRows(headers, rows, keys) {
  if (!Array.isArray(rows)) return [];
  const lookupKeys = Array.isArray(keys) && keys.length > 0 ? keys : headers;
  return rows.map((row) => {
    if (Array.isArray(row)) {
      return headers.map((_, idx) => row[idx]);
    }
    if (row && typeof row === "object") {
      return lookupKeys.map((k) => row[k]);
    }
    return headers.map(() => undefined);
  });
}

function formatMarkdownCell(value, nullDisplay = "—") {
  if (isMissing(value)) return nullDisplay;
  const raw = typeof value === "number"
    ? (Number.isFinite(value) ? String(value) : nullDisplay)
    : String(value);
  return raw.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function padCell(text, width, align = "left") {
  const gap = Math.max(0, width - text.length);
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return " ".repeat(left) + text + " ".repeat(gap - left);
  }
  return text + " ".repeat(gap);
}

function separatorCell(width, align = "left") {
  const w = Math.max(3, width);
  if (align === "right") return "-".repeat(w - 1) + ":";
  if (align === "center") return ":" + "-".repeat(Math.max(1, w - 2)) + ":";
  return "-".repeat(w);
}

/**
 * Render an aligned Markdown table with pipe escaping and null handling.
 * @param {string[]} headers
 * @param {Array<Array<unknown> | Record<string, unknown>>} rows
 * @param {{ align?: Array<"left" | "right" | "center">, keys?: string[], nullDisplay?: string, emptyText?: string }} [opts]
 * @returns {string}
 */
export function formatMarkdownTable(headers, rows, opts = {}) {
  const nullDisplay = opts.nullDisplay ?? "—";
  const aligns = opts.align ?? [];
  const normalizedRows = normalizeRows(headers, rows, opts.keys);

  if (normalizedRows.length === 0 && typeof opts.emptyText === "string") {
    return opts.emptyText;
  }

  const headerCells = headers.map((h) => formatMarkdownCell(h, nullDisplay));
  const bodyCells = normalizedRows.map((row) =>
    headers.map((_, idx) => formatMarkdownCell(row[idx], nullDisplay)),
  );

  const widths = headerCells.map((h, colIdx) => {
    let maxW = Math.max(3, h.length);
    for (const row of bodyCells) {
      if (row[colIdx].length > maxW) {
        maxW = row[colIdx].length;
      }
    }
    return maxW;
  });

  const renderRow = (cells) =>
    `| ${cells.map((cell, idx) => padCell(cell, widths[idx], aligns[idx] ?? "left")).join(" | ")} |`;

  const lines = [
    renderRow(headerCells),
    `| ${widths.map((w, idx) => separatorCell(w, aligns[idx] ?? "left")).join(" | ")} |`,
    ...bodyCells.map(renderRow),
  ];

  return lines.join("\n");
}

function escapeCsvCell(value) {
  if (isMissing(value)) return "";
  const str = typeof value === "number"
    ? (Number.isFinite(value) ? String(value) : "")
    : String(value);
  if (str.includes('"') || str.includes(",") || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Format tabular data as RFC 4180 CSV with optional UTF-8 BOM for Excel / Google Sheets.
 * @param {string[]} headers
 * @param {Array<Array<unknown> | Record<string, unknown>>} rows
 * @param {{ bom?: boolean, keys?: string[], lineEnding?: string }} [opts]
 * @returns {string}
 */
export function formatCsv(headers, rows, opts = {}) {
  const { bom = true, keys, lineEnding = "\n" } = opts;
  const normalizedRows = normalizeRows(headers, rows, keys);

  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...normalizedRows.map((row) => headers.map((_, idx) => escapeCsvCell(row[idx])).join(",")),
  ];
  const body = lines.join(lineEnding);
  return bom ? `\uFEFF${body}` : body;
}

/**
 * Serialize a report object to JSON.
 * @param {unknown} data
 * @param {{ pretty?: boolean }} [opts]
 * @returns {string}
 */
export function formatJson(data, opts = {}) {
  const { pretty = true } = opts;
  return JSON.stringify(data, null, pretty ? 2 : 0);
}

/**
 * Write report content to outPath (creating parent dirs) or to stdout.
 * @param {string | unknown} content
 * @param {string} [outPath]
 */
export function writeReportOutput(content, outPath) {
  const text = typeof content === "string" ? content : formatJson(content);
  if (typeof outPath === "string" && outPath.trim().length > 0) {
    const target = outPath.trim();
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text, "utf8");
    return target;
  }
  const output = text.endsWith("\n") ? text : `${text}\n`;
  process.stdout.write(output);
  return null;
}

/**
 * Format a numeric value as a currency string (e.g. "1,234.50 ₽").
 * @param {number | string | null | undefined} value
 * @param {string} [currency]
 * @param {{ decimals?: number }} [opts]
 * @returns {string}
 */
export function formatCurrency(value, currency = "RUB", opts = {}) {
  if (value === null || value === undefined || value === "") return "—";
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return "—";

  const decimals = opts.decimals ?? 2;
  const absFormatted = Math.abs(num).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const sign = num < 0 ? "-" : "";
  const code = String(currency || "RUB").toUpperCase();
  const symbol = CURRENCY_SYMBOLS[code] ?? code;
  return `${sign}${absFormatted} ${symbol}`;
}

/**
 * Format a percentage value (e.g. 12.345 -> "12.35%").
 * @param {number | string | null | undefined} value
 * @param {{ decimals?: number }} [opts]
 * @returns {string}
 */
export function formatPct(value, opts = {}) {
  if (value === null || value === undefined || value === "") return "—";
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return "—";
  const decimals = opts.decimals ?? 2;
  return `${num.toFixed(decimals)}%`;
}

/**
 * Format a signed delta with optional suffix (e.g. +12.5%, -3 clicks, 0%).
 * @param {number | string | null | undefined} value
 * @param {string} [suffix]
 * @param {{ decimals?: number }} [opts]
 * @returns {string}
 */
export function formatSignedDelta(value, suffix = "", opts = {}) {
  if (value === null || value === undefined || value === "") return "—";
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return "—";

  const sign = num > 0 ? "+" : num < 0 ? "-" : "";
  const abs = Math.abs(num);
  let formatted;
  if (typeof opts.decimals === "number") {
    formatted = abs.toFixed(opts.decimals);
  } else if (Number.isInteger(abs)) {
    formatted = String(abs);
  } else {
    formatted = String(Number(abs.toFixed(2)));
  }
  return `${sign}${formatted}${suffix}`;
}
