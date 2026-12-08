import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockExecuteApiCall = vi.fn();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

import {
  DIRECT_MAX_ADGROUP_IDS,
  DIRECT_MAX_CAMPAIGN_IDS,
  DIRECT_MAX_OBJECT_IDS,
  MICROS_PER_UNIT,
  chunkArray,
  createStderrLogger,
  currencyToMicros,
  fetchAccountCurrencyAndMinimums,
  fetchDirectPaginated,
  microsToCurrency,
  sanitizeNegativeKeyword,
} from "../src/lib/direct-batch.js";

describe("chunkArray", () => {
  it("handles empty arrays, single chunk, exact multiples, and remainders", () => {
    expect(chunkArray([], 10)).toEqual([]);
    expect(chunkArray([1, 2, 3], 10)).toEqual([[1, 2, 3]]);
    expect(chunkArray([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it("does not mutate the input array", () => {
    const input = [1, 2, 3];
    const chunks = chunkArray(input, 2);
    chunks[0][0] = 99;
    expect(input).toEqual([1, 2, 3]);
  });

  it("throws RangeError for non-positive or non-integer chunk sizes", () => {
    expect(() => chunkArray([1, 2], 0)).toThrow(RangeError);
    expect(() => chunkArray([1, 2], -5)).toThrow(RangeError);
    expect(() => chunkArray([1, 2], 2.5)).toThrow(RangeError);
  });
});

describe("createStderrLogger", () => {
  const originalLogLevel = process.env.LOG_LEVEL;
  const originalDebug = process.env.DEBUG;

  beforeEach(() => {
    delete process.env.LOG_LEVEL;
    delete process.env.DEBUG;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = originalLogLevel;
    if (originalDebug === undefined) delete process.env.DEBUG;
    else process.env.DEBUG = originalDebug;
  });

  it("writes only to process.stderr.write and never console.log, defaulting to info level", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const logger = createStderrLogger("test-comp");
    logger.debug("hidden debug");
    logger.info("visible info", { count: 3 });
    logger.warn("visible warn");
    logger.error("visible error");

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledTimes(3);
    expect(stderrSpy.mock.calls[0][0]).toBe('[test-comp] INFO visible info {"count":3}\n');
    expect(stderrSpy.mock.calls[1][0]).toBe("[test-comp] WARN visible warn\n");
    expect(stderrSpy.mock.calls[2][0]).toBe("[test-comp] ERROR visible error\n");
  });

  it("enables debug logging when DEBUG is set or LOG_LEVEL=debug, and gates warn/error", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const logger = createStderrLogger("comp");

    process.env.DEBUG = "1";
    logger.debug("dbg-1");
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    expect(stderrSpy.mock.calls[0][0]).toBe("[comp] DEBUG dbg-1\n");

    delete process.env.DEBUG;
    process.env.LOG_LEVEL = "warn";
    logger.debug("dbg-2");
    logger.info("info-2");
    logger.warn("warn-2");
    logger.error("err-2");
    expect(stderrSpy).toHaveBeenCalledTimes(3);
  });

  it("redacts sensitive metadata keys before writing to stderr", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const logger = createStderrLogger("auth");

    logger.info("checked", { account: "main", access_token: "secret-123", rawBody: "{...}" });

    expect(stderrSpy).toHaveBeenCalledTimes(1);
    const line = String(stderrSpy.mock.calls[0][0]);
    expect(line).toContain('"account":"main"');
    expect(line).toContain('"access_token":"[REDACTED]"');
    expect(line).toContain('"rawBody":"[REDACTED]"');
    expect(line).not.toContain("secret-123");
  });
});

describe("fetchDirectPaginated", () => {
  beforeEach(() => {
    mockExecuteApiCall.mockReset();
  });

  it("auto-chunks 28 CampaignIds into 3 batches of 10 + 10 + 8", async () => {
    expect(DIRECT_MAX_CAMPAIGN_IDS).toBe(10);
    expect(DIRECT_MAX_ADGROUP_IDS).toBe(1000);
    expect(DIRECT_MAX_OBJECT_IDS).toBe(10000);

    const campaignIds = Array.from({ length: 28 }, (_, i) => 1000 + i);
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { AdGroups: [{ Id: 1 }, { Id: 2 }] } },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { AdGroups: [{ Id: 3 }] } },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { AdGroups: [{ Id: 4 }] } },
      });

    const res = await fetchDirectPaginated<{ Id: number }>({
      endpoint: "/json/v5/adgroups",
      resultKey: "AdGroups",
      selectionCriteria: { CampaignIds: campaignIds, Types: ["UNIFIED_AD_GROUP"] },
      params: { FieldNames: ["Id", "Name"] },
      account: "acc-1",
      client_login: "sub-1",
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.chunks).toBe(3);
      expect(res.totalFetched).toBe(4);
      expect(res.truncated).toBe(false);
      expect(res.items).toEqual([{ Id: 1 }, { Id: 2 }, { Id: 3 }, { Id: 4 }]);
    }

    expect(mockExecuteApiCall).toHaveBeenCalledTimes(3);
    const chunk0 = mockExecuteApiCall.mock.calls[0][0];
    const chunk1 = mockExecuteApiCall.mock.calls[1][0];
    const chunk2 = mockExecuteApiCall.mock.calls[2][0];
    expect(chunk0.body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
    expect(chunk0.body.params.SelectionCriteria.Types).toEqual(["UNIFIED_AD_GROUP"]);
    expect(chunk1.body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
    expect(chunk2.body.params.SelectionCriteria.CampaignIds).toHaveLength(8);
    expect(chunk2.account).toBe("acc-1");
    expect(chunk2.client_login).toBe("sub-1");
  });

  it("follows LimitedBy across multiple pages and enforces maxTotal truncation", async () => {
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Keywords: [{ Id: 1 }, { Id: 2 }],
            LimitedBy: 2,
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Keywords: [{ Id: 3 }, { Id: 4 }],
            LimitedBy: 4,
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Keywords: [{ Id: 5 }],
            LimitedBy: 5,
          },
        },
      });

    const res = await fetchDirectPaginated<{ Id: number }>({
      endpoint: "/json/v5/keywords",
      resultKey: "Keywords",
      selectionCriteria: { CampaignIds: [101] },
      params: { FieldNames: ["Id", "Keyword"] },
      pageSize: 2,
      maxTotal: 5,
    });

    expect(res.ok).toBe(true);
    expect(res.chunks).toBe(1);
    expect(res.totalFetched).toBe(5);
    expect(res.truncated).toBe(true);
    expect(res.items.map((x) => x.Id)).toEqual([1, 2, 3, 4, 5]);
    expect(res.warnings.length).toBeGreaterThan(0);

    expect(mockExecuteApiCall.mock.calls[0][0].body.params.Page).toEqual({ Limit: 2 });
    expect(mockExecuteApiCall.mock.calls[1][0].body.params.Page).toEqual({ Limit: 2, Offset: 2 });
    expect(mockExecuteApiCall.mock.calls[2][0].body.params.Page).toEqual({ Limit: 1, Offset: 4 });
  });

  it("short-circuits on Direct error payloads without swallowing them", async () => {
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Keywords: [{ Id: 10 }] } },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 200,
        body: {
          error: {
            error_code: 8000,
            error_string: "Invalid request",
            error_detail: "Unknown field",
          },
        },
      });

    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    const res = await fetchDirectPaginated<{ Id: number }>({
      endpoint: "/json/v5/keywords",
      resultKey: "Keywords",
      selectionCriteria: { CampaignIds: ids },
      params: { FieldNames: ["Id"] },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(200);
      expect(res.error).toEqual({
        error_code: 8000,
        error_string: "Invalid request",
        error_detail: "Unknown field",
      });
      expect(res.items).toEqual([{ Id: 10 }]);
      expect(res.totalFetched).toBe(1);
      expect(res.chunks).toBe(2);
    }
  });
});

describe("micros and currency helpers", () => {
  it("converts micros to currency units safely", () => {
    expect(MICROS_PER_UNIT).toBe(1_000_000);
    expect(microsToCurrency(10_000_000)).toBe(10);
    expect(microsToCurrency("300000000")).toBe(300);
    expect(microsToCurrency("1234567", 2)).toBe(1.23);
    expect(microsToCurrency(1235000, 2)).toBe(1.24);
    expect(microsToCurrency(30_000, 2)).toBe(0.03);
    expect(microsToCurrency(null)).toBe(0);
    expect(microsToCurrency(undefined)).toBe(0);
    expect(microsToCurrency(Number.NaN)).toBe(0);
    expect(microsToCurrency("not-a-number")).toBe(0);
    expect(microsToCurrency("")).toBe(0);
    expect(Object.is(microsToCurrency(-0), 0)).toBe(true);
  });

  it("converts currency units to integer micros", () => {
    expect(currencyToMicros(10)).toBe(10_000_000);
    expect(currencyToMicros(0.03)).toBe(30_000);
    expect(currencyToMicros(12.345)).toBe(12_345_000);
    expect(Object.is(currencyToMicros(-0), 0)).toBe(true);
  });
});

describe("fetchAccountCurrencyAndMinimums", () => {
  beforeEach(() => {
    mockExecuteApiCall.mockReset();
  });

  it("resolves RUB currency and extracts all minimums from Dictionaries.get", async () => {
    mockExecuteApiCall.mockImplementation(async (opts: { endpoint: string }) => {
      if (opts.endpoint === "/json/v5/clients") {
        return {
          ok: true,
          status: 200,
          data: { result: { Clients: [{ Login: "ru-client", Currency: "RUB" }] } },
        };
      }
      return {
        ok: true,
        status: 200,
        data: {
          result: {
            Currencies: [
              {
                Currency: "RUB",
                Properties: [
                  { Name: "MinimumDailyBudget", Value: "300000000" },
                  { Name: "MinimumWeeklySpendLimit", Value: "300000000" },
                  { Name: "MinimumBid", Value: "300000" },
                  { Name: "MaximumBid", Value: "25000000000" },
                  { Name: "MinimumAverageCPC", Value: "900000" },
                ],
              },
            ],
          },
        },
      };
    });

    const res = await fetchAccountCurrencyAndMinimums({ account: "main", client_login: "ru-client" });
    expect(res.currency).toBe("RUB");
    expect(res.login).toBe("ru-client");
    expect(res.warnings).toEqual([]);
    expect(res.minimums).toEqual({
      dailyBudget: { micros: 300_000_000, amount: 300 },
      weeklySpendLimit: { micros: 300_000_000, amount: 300 },
      bid: { micros: 300_000, amount: 0.3 },
      maximumBid: { micros: 25_000_000_000, amount: 25000 },
      averageCpc: { micros: 900_000, amount: 0.9 },
    });
  });

  it("resolves USD currency and extracts USD floors", async () => {
    mockExecuteApiCall.mockImplementation(async (opts: { endpoint: string }) => {
      if (opts.endpoint === "/json/v5/clients") {
        return {
          ok: true,
          status: 200,
          data: { result: { Clients: [{ Login: "usd-client", Currency: "USD" }] } },
        };
      }
      return {
        ok: true,
        status: 200,
        data: {
          result: {
            Currencies: [
              {
                Currency: "RUB",
                Properties: [{ Name: "MinimumDailyBudget", Value: "300000000" }],
              },
              {
                Currency: "USD",
                Properties: [
                  { Name: "MinimumDailyBudget", Value: "10000000" },
                  { Name: "MinimumWeeklySpendLimit", Value: "10000000" },
                  { Name: "MinimumBid", Value: "10000" },
                  { Name: "MaximumBid", Value: "700000000" },
                  { Name: "MinimumAverageCPC", Value: "30000" },
                ],
              },
            ],
          },
        },
      };
    });

    const res = await fetchAccountCurrencyAndMinimums({ account: "agency", client_login: "usd-client" });
    expect(res.currency).toBe("USD");
    expect(res.minimums.dailyBudget).toEqual({ micros: 10_000_000, amount: 10 });
    expect(res.minimums.weeklySpendLimit).toEqual({ micros: 10_000_000, amount: 10 });
    expect(res.minimums.bid).toEqual({ micros: 10_000, amount: 0.01 });
    expect(res.minimums.maximumBid).toEqual({ micros: 700_000_000, amount: 700 });
    expect(res.minimums.averageCpc).toEqual({ micros: 30_000, amount: 0.03 });
  });

  it("gracefully returns partial defaults and warnings when /clients returns empty", async () => {
    mockExecuteApiCall.mockImplementation(async (opts: { endpoint: string }) => {
      if (opts.endpoint === "/json/v5/clients") {
        return { ok: true, status: 200, data: { result: { Clients: [] } } };
      }
      return {
        ok: true,
        status: 200,
        data: { result: { Currencies: [{ Currency: "RUB", Properties: [] }] } },
      };
    });

    const res = await fetchAccountCurrencyAndMinimums({ account: "agency" });
    expect(res.currency).toBeNull();
    expect(res.login).toBeNull();
    expect(res.minimums.dailyBudget).toBeNull();
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.warnings[0]).toContain("client_login");
  });
});

describe("sanitizeNegativeKeyword", () => {
  it("fixes dot-before-letter tokens like 8.5spjff and 832.4х5000", () => {
    const r1 = sanitizeNegativeKeyword("8.5spjff");
    expect(r1).toEqual({
      original: "8.5spjff",
      sanitized: "8.5 spjff",
      changed: true,
      valid: true,
      warnings: [],
    });

    const r2 = sanitizeNegativeKeyword("832.4х5000");
    expect(r2).toEqual({
      original: "832.4х5000",
      sanitized: "832.4 х5000",
      changed: true,
      valid: true,
      warnings: [],
    });

    const r3 = sanitizeNegativeKeyword("foo.bar");
    expect(r3.sanitized).toBe("foo bar");
    expect(r3.changed).toBe(true);
    expect(r3.valid).toBe(true);
  });

  it("preserves valid Direct operators (-, !, +, \"\", []) while stripping unsupported punctuation", () => {
    const validOps = '!купить +в "москве" [срочно недорого] -бесплатно';
    const r1 = sanitizeNegativeKeyword(validOps);
    expect(r1).toEqual({
      original: validOps,
      sanitized: validOps,
      changed: false,
      valid: true,
      warnings: [],
    });

    const dirty = "  !купить,   (дешево);   онлайн/скачать?  ";
    const r2 = sanitizeNegativeKeyword(dirty);
    expect(r2.sanitized).toBe("!купить дешево онлайн скачать");
    expect(r2.changed).toBe(true);
    expect(r2.valid).toBe(true);
  });

  it("flags phrases exceeding 7 words, 4096 chars, or 35-char word length", () => {
    const eightWords = "один два три четыре пять шесть семь восемь";
    const rWords = sanitizeNegativeKeyword(eightWords);
    expect(rWords.valid).toBe(false);
    expect(rWords.warnings.some((w) => w.includes("7-word"))).toBe(true);

    const longWord = "a".repeat(36);
    const rLongWord = sanitizeNegativeKeyword(longWord);
    expect(rLongWord.valid).toBe(false);
    expect(rLongWord.warnings.some((w) => w.includes("35-character"))).toBe(true);

    const over4096 = Array.from({ length: 100 }, (_, i) => `word${i}`).join(" ").repeat(10);
    const rLen = sanitizeNegativeKeyword(over4096);
    expect(rLen.valid).toBe(false);
    expect(rLen.warnings.some((w) => w.includes("4096-character"))).toBe(true);
  });

  it("flags phrases that become empty after sanitization", () => {
    const res = sanitizeNegativeKeyword("/// , ; :");
    expect(res.sanitized).toBe("");
    expect(res.valid).toBe(false);
    expect(res.warnings.length).toBeGreaterThan(0);
  });
});
