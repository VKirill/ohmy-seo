import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockExecuteApiCall = vi.fn();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

const { DirectSetBidsInputSchema, runDirectSetBids } = await import(
  "../src/tools/direct-set-bids.js"
);
const { DirectManageKeywordsInputSchema, runDirectManageKeywords } = await import(
  "../src/tools/direct-manage-keywords.js"
);

function parseText<T = Record<string, unknown>>(res: {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}): T {
  return JSON.parse(res.content[0]!.text) as T;
}

function mockDirectCabinetAndBids(opts: {
  currency?: string;
  minBidMicros?: string;
  maxBidMicros?: string;
  keywordBids?: Array<{
    KeywordId: number;
    AdGroupId: number;
    CampaignId: number;
    Search?: { Bid?: number | null };
    Network?: { Bid?: number | null };
  }>;
  keywordsMeta?: Array<{ Id: number; Keyword: string; State?: string; Status?: string }>;
  existingKeywords?: Array<{
    Id: number;
    AdGroupId: number;
    Keyword: string;
    State?: string;
    Status?: string;
  }>;
  writeHandler?: (req: { endpoint: string; body: Record<string, unknown> }) => unknown;
}) {
  const currency = opts.currency ?? "RUB";
  const minBidMicros = opts.minBidMicros ?? "300000";
  const maxBidMicros = opts.maxBidMicros ?? "25000000000";

  mockExecuteApiCall.mockImplementation(
    async (req: { endpoint: string; body: { method: string; params?: Record<string, unknown> } }) => {
      if (req.endpoint === "/json/v5/clients") {
        return {
          ok: true,
          status: 200,
          data: { result: { Clients: [{ Login: "test-login", Currency: currency }] } },
        };
      }
      if (req.endpoint === "/json/v5/dictionaries") {
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              Currencies: [
                {
                  Currency: currency,
                  Properties: [
                    { Name: "MinimumBid", Value: minBidMicros },
                    { Name: "MaximumBid", Value: maxBidMicros },
                  ],
                },
              ],
            },
          },
        };
      }
      if (req.endpoint === "/json/v5/keywordbids" && req.body.method === "get") {
        return {
          ok: true,
          status: 200,
          data: { result: { KeywordBids: opts.keywordBids ?? [] } },
        };
      }
      if (req.endpoint === "/json/v5/keywords" && req.body.method === "get") {
        const criteria = (req.body.params?.SelectionCriteria ?? {}) as {
          Ids?: number[];
          AdGroupIds?: number[];
        };
        if (criteria.Ids) {
          return {
            ok: true,
            status: 200,
            data: { result: { Keywords: opts.keywordsMeta ?? [] } },
          };
        }
        return {
          ok: true,
          status: 200,
          data: { result: { Keywords: opts.existingKeywords ?? [] } },
        };
      }
      if (opts.writeHandler) {
        return opts.writeHandler({ endpoint: req.endpoint, body: req.body });
      }
      return { ok: true, status: 200, data: { result: {} } };
    },
  );
}

const origGlobalFlag = process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS;
const origDirectFlag = process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;
const origLogLevel = process.env.LOG_LEVEL;
const origDebug = process.env.DEBUG;

beforeEach(() => {
  mockExecuteApiCall.mockReset();
  delete process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS;
  delete process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;
  process.env.LOG_LEVEL = "silent";
  delete process.env.DEBUG;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (origGlobalFlag === undefined) delete process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS;
  else process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = origGlobalFlag;
  if (origDirectFlag === undefined) delete process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;
  else process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = origDirectFlag;
  if (origLogLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = origLogLevel;
  if (origDebug === undefined) delete process.env.DEBUG;
  else process.env.DEBUG = origDebug;
});

describe("runDirectSetBids", () => {
  it("validates scope and mode-specific fields via schema", () => {
    expect(() =>
      DirectSetBidsInputSchema.parse({
        mode: "set",
        updates: [{ keyword_id: 1, ad_group_id: 2, search_bid: 10 }],
      }),
    ).toThrow(/exactly one/i);

    expect(() =>
      DirectSetBidsInputSchema.parse({
        mode: "set",
        updates: [{ keyword_id: 1 }],
      }),
    ).toThrow(/at least one/i);

    expect(() =>
      DirectSetBidsInputSchema.parse({
        mode: "set_auto",
        updates: [{ keyword_id: 1, max_bid: 25 }],
      }),
    ).toThrow(/target_volume/i);
  });

  it("returns dry-run preview with before -> after and expected_ack and ZERO writes", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockDirectCabinetAndBids({
      currency: "RUB",
      minBidMicros: "300000",
      keywordBids: [
        {
          KeywordId: 1001,
          AdGroupId: 2001,
          CampaignId: 500,
          Search: { Bid: 15_000_000 },
          Network: { Bid: 5_000_000 },
        },
      ],
      keywordsMeta: [{ Id: 1001, Keyword: "купить шкаф", State: "ON", Status: "ACCEPTED" }],
    });

    const raw = await runDirectSetBids({
      account: "prod",
      mode: "set",
      confirm: false,
      updates: [{ keyword_id: 1001, search_bid: 24, network_bid: 8 }],
    });

    expect(consoleSpy).not.toHaveBeenCalled();
    const res = parseText(raw);
    expect(res.dry_run).toBe(true);
    expect(res.mode).toBe("set");
    expect(res.count).toBe(1);
    expect(res.currency).toBe("RUB");
    expect(res.expected_ack).toBe("I-UNDERSTAND-BIDS-LIVE:prod:1:24000000");
    expect(res.safety).toMatchObject({ safe: true, violations: [] });
    expect(res.preview).toEqual([
      {
        id: 1001,
        scope: "keyword",
        keyword: "купить шкаф",
        current_bid: 15,
        new_bid: 24,
        delta: 9,
        search_bid: {
          current: 15,
          new: 24,
          current_micros: 15_000_000,
          new_micros: 24_000_000,
          delta: 9,
        },
        network_bid: {
          current: 5,
          new: 8,
          current_micros: 5_000_000,
          new_micros: 8_000_000,
          delta: 3,
        },
      },
    ]);

    const writeCalls = mockExecuteApiCall.mock.calls.filter(
      (c) => c[0]?.endpoint === "/json/v5/keywordbids" && c[0]?.body?.method !== "get",
    );
    expect(writeCalls).toHaveLength(0);
  });

  it("blocks a 5x bid jump with BID_SAFETY_VIOLATION and ZERO writes", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    mockDirectCabinetAndBids({
      currency: "RUB",
      minBidMicros: "300000",
      keywordBids: [
        {
          KeywordId: 1001,
          AdGroupId: 2001,
          CampaignId: 500,
          Search: { Bid: 10_000_000 },
        },
      ],
      keywordsMeta: [{ Id: 1001, Keyword: "шкаф купе" }],
    });

    const raw = await runDirectSetBids({
      mode: "set",
      updates: [{ keyword_id: 1001, search_bid: 50 }],
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:default:1:50000000",
    });

    const res = parseText<{
      error: string;
      violations: Array<{ id: number; code: string }>;
    }>(raw);
    expect(res.error).toBe("BID_SAFETY_VIOLATION");
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0]).toMatchObject({ id: 1001, code: "EXCEEDS_MULTIPLIER" });

    const writeCalls = mockExecuteApiCall.mock.calls.filter(
      (c) => c[0]?.endpoint === "/json/v5/keywordbids" && c[0]?.body?.method !== "get",
    );
    expect(writeCalls).toHaveLength(0);
  });

  it("allows a 5x bid jump when max_increase_factor is explicitly raised", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    mockDirectCabinetAndBids({
      currency: "RUB",
      minBidMicros: "300000",
      keywordBids: [
        {
          KeywordId: 1001,
          AdGroupId: 2001,
          CampaignId: 500,
          Search: { Bid: 10_000_000 },
        },
      ],
      keywordsMeta: [{ Id: 1001, Keyword: "шкаф купе" }],
      writeHandler: () => ({
        ok: true,
        status: 200,
        data: { result: { SetResults: [{ KeywordId: 1001 }] } },
      }),
    });

    const raw = await runDirectSetBids({
      mode: "set",
      updates: [{ keyword_id: 1001, search_bid: 50 }],
      max_increase_factor: 6,
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:default:1:50000000",
    });

    const res = parseText<{ ok: boolean; results: Array<{ id: number; ok: boolean }> }>(raw);
    expect(res.ok).toBe(true);
    expect(res.results).toEqual([{ id: 1001, scope: "keyword", ok: true }]);
  });

  it("rejects bids below currency minimum floor with BID_SAFETY_VIOLATION and ZERO writes", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    mockDirectCabinetAndBids({
      currency: "RUB",
      minBidMicros: "300000", // 0.30 RUB
      keywordBids: [
        {
          KeywordId: 1001,
          AdGroupId: 2001,
          CampaignId: 500,
          Search: { Bid: 1_000_000 },
        },
      ],
      keywordsMeta: [{ Id: 1001, Keyword: "тест" }],
    });

    const raw = await runDirectSetBids({
      mode: "set",
      updates: [{ keyword_id: 1001, search_bid: 0.1 }], // 100_000 micros < 300_000
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:default:1:100000",
    });

    const res = parseText<{
      error: string;
      violations: Array<{ id: number; code: string }>;
    }>(raw);
    expect(res.error).toBe("BID_SAFETY_VIOLATION");
    expect(res.violations[0]).toMatchObject({ id: 1001, code: "BELOW_MIN_BID" });

    const writeCalls = mockExecuteApiCall.mock.calls.filter(
      (c) => c[0]?.endpoint === "/json/v5/keywordbids" && c[0]?.body?.method !== "get",
    );
    expect(writeCalls).toHaveLength(0);
  });

  it("rejects live execution when env flags are missing or acknowledge_live mismatches", async () => {
    const missingGlobal = parseText(
      await runDirectSetBids({
        updates: [{ keyword_id: 1001, search_bid: 20 }],
        confirm: true,
        acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:default:1:20000000",
      }),
    );
    expect(missingGlobal.error).toBe("MISSING_GLOBAL_FLAG");
    expect(missingGlobal.expected_ack).toBe("I-UNDERSTAND-BIDS-LIVE:default:1:20000000");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    const missingPlatform = parseText(
      await runDirectSetBids({
        updates: [{ keyword_id: 1001, search_bid: 20 }],
        confirm: true,
        acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:default:1:20000000",
      }),
    );
    expect(missingPlatform.error).toBe("MISSING_PLATFORM_FLAG");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";
    const wrongAck = parseText(
      await runDirectSetBids({
        updates: [{ keyword_id: 1001, search_bid: 20 }],
        confirm: true,
        acknowledge_live: "WRONG-ACK",
      }),
    );
    expect(wrongAck.error).toBe("ACK_MISMATCH");
    expect(wrongAck.expected_ack).toBe("I-UNDERSTAND-BIDS-LIVE:default:1:20000000");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();
  });

  it("executes live mode='set' and surfaces per-item SetResults errors and warnings", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    const writeBodies: unknown[] = [];
    mockDirectCabinetAndBids({
      currency: "RUB",
      minBidMicros: "300000",
      keywordBids: [
        { KeywordId: 1001, AdGroupId: 2001, CampaignId: 500, Search: { Bid: 15_000_000 } },
        { KeywordId: 1002, AdGroupId: 2001, CampaignId: 500, Search: { Bid: 10_000_000 } },
      ],
      keywordsMeta: [
        { Id: 1001, Keyword: "шкаф" },
        { Id: 1002, Keyword: "диван" },
      ],
      writeHandler: ({ endpoint, body }) => {
        writeBodies.push({ endpoint, body });
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              SetResults: [
                {
                  KeywordId: 1001,
                  Warnings: [{ Code: 10001, Message: "Bid rounded to step" }],
                },
                {
                  KeywordId: 1002,
                  Errors: [{ Code: 8800, Message: "Object not found" }],
                },
              ],
            },
          },
        };
      },
    });

    const raw = await runDirectSetBids({
      account: "prod",
      client_login: "sub-1",
      mode: "set",
      updates: [
        { keyword_id: 1001, search_bid: 25 },
        { keyword_id: 1002, search_bid_micros: 20_000_000 },
      ],
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:prod:2:25000000",
    });

    expect(writeBodies).toHaveLength(1);
    expect(writeBodies[0]).toEqual({
      endpoint: "/json/v5/keywordbids",
      body: {
        method: "set",
        params: {
          KeywordBids: [
            { KeywordId: 1001, SearchBid: 25_000_000 },
            { KeywordId: 1002, SearchBid: 20_000_000 },
          ],
        },
      },
    });

    const res = parseText<{
      ok: boolean;
      results: Array<{ id: number; ok: boolean; errors?: unknown[] }>;
      errors: Array<{ id: number; Code: number }>;
      warnings: string[];
    }>(raw);
    expect(res.ok).toBe(false);
    expect(res.results).toHaveLength(2);
    expect(res.results[0]!.ok).toBe(true);
    expect(res.results[1]!.ok).toBe(false);
    expect(res.errors).toEqual([{ id: 1002, scope: "keyword", Code: 8800, Message: "Object not found" }]);
    expect(res.warnings.some((w) => w.includes("Bid rounded to step"))).toBe(true);
  });

  it("executes live mode='set_auto' with SearchByTrafficVolume payload and SetAutoResults", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    const writeBodies: unknown[] = [];
    mockDirectCabinetAndBids({
      currency: "RUB",
      minBidMicros: "300000",
      keywordBids: [
        { KeywordId: 1001, AdGroupId: 2001, CampaignId: 500, Search: { Bid: 20_000_000 } },
      ],
      keywordsMeta: [{ Id: 1001, Keyword: "шкаф" }],
      writeHandler: ({ endpoint, body }) => {
        writeBodies.push({ endpoint, body });
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              SetAutoResults: [{ KeywordId: 1001 }],
            },
          },
        };
      },
    });

    const raw = await runDirectSetBids({
      mode: "set_auto",
      updates: [
        {
          keyword_id: 1001,
          target_volume: 95,
          increase_percent: 15,
          max_bid: 45,
        },
      ],
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:default:1:45000000",
    });

    expect(writeBodies).toEqual([
      {
        endpoint: "/json/v5/keywordbids",
        body: {
          method: "setAuto",
          params: {
            KeywordBids: [
              {
                KeywordId: 1001,
                BiddingRule: {
                  SearchByTrafficVolume: {
                    TargetTrafficVolume: 95,
                    IncreasePercent: 15,
                    BidCeiling: 45_000_000,
                  },
                },
              },
            ],
          },
        },
      },
    ]);

    const res = parseText<{ ok: boolean; mode: string; results: Array<{ id: number; ok: boolean }> }>(raw);
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("set_auto");
    expect(res.results).toEqual([{ id: 1001, scope: "keyword", ok: true }]);
  });
});

describe("runDirectManageKeywords", () => {
  it("validates mode-specific required inputs", () => {
    expect(() => DirectManageKeywordsInputSchema.parse({ mode: "add" })).toThrow(/keywords/i);
    expect(() => DirectManageKeywordsInputSchema.parse({ mode: "add", keywords: [] })).toThrow(/keywords/i);
    expect(() => DirectManageKeywordsInputSchema.parse({ mode: "suspend" })).toThrow(/ids/i);
    expect(() => DirectManageKeywordsInputSchema.parse({ mode: "resume", ids: [] })).toThrow(/ids/i);
    expect(() => DirectManageKeywordsInputSchema.parse({ mode: "delete" })).toThrow(/ids/i);
    expect(() =>
      DirectManageKeywordsInputSchema.parse({
        mode: "add",
        keywords: [{ ad_group_id: 1, keyword: "test", bid: 10, bid_micros: 10_000_000 }],
      }),
    ).toThrow(/not both/i);
  });

  it("mode='add' detects existing and in-request duplicates in dry-run preview with ZERO writes", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockDirectCabinetAndBids({
      existingKeywords: [
        { Id: 501, AdGroupId: 2001, Keyword: "Купить Шкаф", State: "ON", Status: "ACCEPTED" },
      ],
    });

    const raw = await runDirectManageKeywords({
      mode: "add",
      confirm: false,
      keywords: [
        { ad_group_id: 2001, keyword: "  купить   шкаф " },
        { ad_group_id: 2001, keyword: "шкаф купе недорого", bid: 12 },
        { ad_group_id: 2001, keyword: "Шкаф купе недорого" },
      ],
    });

    expect(consoleSpy).not.toHaveBeenCalled();
    const res = parseText<{
      dry_run: boolean;
      mode: string;
      already_present: Array<{ ad_group_id: number; keyword: string; existing_id?: number; reason: string }>;
      to_add: Array<{ ad_group_id: number; keyword: string; bid_micros?: number }>;
      warnings: string[];
    }>(raw);

    expect(res.dry_run).toBe(true);
    expect(res.mode).toBe("add");
    expect(res.already_present).toEqual([
      {
        ad_group_id: 2001,
        keyword: "купить   шкаф",
        existing_id: 501,
        reason: "already_exists",
      },
      {
        ad_group_id: 2001,
        keyword: "Шкаф купе недорого",
        reason: "duplicate_in_request",
      },
    ]);
    expect(res.to_add).toEqual([
      {
        ad_group_id: 2001,
        keyword: "шкаф купе недорого",
        bid_micros: 12_000_000,
        bid: 12,
      },
    ]);
    expect(res.warnings.some((w) => w.includes("Skipped 2 duplicate"))).toBe(true);

    const writeCalls = mockExecuteApiCall.mock.calls.filter(
      (c) => c[0]?.body?.method === "add",
    );
    expect(writeCalls).toHaveLength(0);
  });

  it("mode='add' live run sends only deduplicated to_add keywords and surfaces AddResults", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    const writeCalls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    mockDirectCabinetAndBids({
      existingKeywords: [
        { Id: 501, AdGroupId: 2001, Keyword: "купить шкаф" },
      ],
      writeHandler: ({ endpoint, body }) => {
        writeCalls.push({ endpoint, body });
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              AddResults: [
                { Id: 901 },
                { Errors: [{ Code: 5003, Message: "Invalid keyword syntax" }] },
              ],
            },
          },
        };
      },
    });

    const raw = await runDirectManageKeywords({
      mode: "add",
      confirm: true,
      keywords: [
        { ad_group_id: 2001, keyword: "Купить шкаф" },
        { ad_group_id: 2001, keyword: "шкаф на заказ", bid_micros: 18_000_000, user_param1: "p1" },
        { ad_group_id: 2001, keyword: "плохая..фраза" },
      ],
    });

    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]).toEqual({
      endpoint: "/json/v5/keywords",
      body: {
        method: "add",
        params: {
          Keywords: [
            {
              AdGroupId: 2001,
              Keyword: "шкаф на заказ",
              Bid: 18_000_000,
              UserParam1: "p1",
            },
            {
              AdGroupId: 2001,
              Keyword: "плохая..фраза",
            },
          ],
        },
      },
    });

    const res = parseText<{
      ok: boolean;
      added_count: number;
      already_present: unknown[];
      results: Array<{ id?: number; keyword: string; ok: boolean }>;
      errors: Array<{ keyword: string; Code: number }>;
    }>(raw);

    expect(res.ok).toBe(false);
    expect(res.added_count).toBe(1);
    expect(res.already_present).toHaveLength(1);
    expect(res.results).toHaveLength(2);
    expect(res.results[0]).toMatchObject({ id: 901, keyword: "шкаф на заказ", ok: true });
    expect(res.results[1]).toMatchObject({ keyword: "плохая..фраза", ok: false });
    expect(res.errors).toEqual([
      { ad_group_id: 2001, keyword: "плохая..фраза", Code: 5003, Message: "Invalid keyword syntax" },
    ]);
  });

  it("enforces confirm gate on suspend/resume and executes when enabled", async () => {
    const dryRun = parseText(
      await runDirectManageKeywords({
        mode: "suspend",
        ids: [101, 102],
        confirm: false,
      }),
    );
    expect(dryRun.dry_run).toBe(true);
    expect(dryRun.mode).toBe("suspend");
    expect(dryRun.expected_ack).toBeUndefined();
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    const blocked = parseText(
      await runDirectManageKeywords({
        mode: "suspend",
        ids: [101, 102],
        confirm: true,
      }),
    );
    expect(blocked.error).toBe("MISSING_GLOBAL_FLAG");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          ResumeResults: [{ Id: 101 }, { Id: 102 }],
        },
      },
    });

    const resumed = parseText<{ ok: boolean; mode: string; results: unknown[] }>(
      await runDirectManageKeywords({
        mode: "resume",
        ids: [101, 102],
        confirm: true,
      }),
    );
    expect(resumed.ok).toBe(true);
    expect(resumed.mode).toBe("resume");
    expect(resumed.results).toEqual([
      { id: 101, ok: true },
      { id: 102, ok: true },
    ]);
    expect(mockExecuteApiCall.mock.calls[0]![0]).toMatchObject({
      endpoint: "/json/v5/keywords",
      body: { method: "resume", params: { SelectionCriteria: { Ids: [101, 102] } } },
    });
  });

  it("requires exact acknowledge_live for mode='delete' and refuses without it", async () => {
    const dryRun = parseText(
      await runDirectManageKeywords({
        account: "acc-1",
        mode: "delete",
        ids: [300, 100, 200],
      }),
    );
    expect(dryRun.dry_run).toBe(true);
    expect(dryRun.mode).toBe("delete");
    expect(dryRun.expected_ack).toBe("I-UNDERSTAND-KEYWORDS-DELETE:acc-1:100,200,300");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    const missingAck = parseText(
      await runDirectManageKeywords({
        account: "acc-1",
        mode: "delete",
        ids: [300, 100, 200],
        confirm: true,
      }),
    );
    expect(missingAck.error).toBe("ACK_MISMATCH");
    expect(missingAck.expected_ack).toBe("I-UNDERSTAND-KEYWORDS-DELETE:acc-1:100,200,300");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    const wrongAck = parseText(
      await runDirectManageKeywords({
        account: "acc-1",
        mode: "delete",
        ids: [300, 100, 200],
        confirm: true,
        acknowledge_live: "I-UNDERSTAND-KEYWORDS-DELETE:acc-1:300,100,200",
      }),
    );
    expect(wrongAck.error).toBe("ACK_MISMATCH");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          DeleteResults: [{ Id: 100 }, { Id: 200 }, { Id: 300 }],
        },
      },
    });

    const liveDelete = parseText<{ ok: boolean; mode: string; count: number }>(
      await runDirectManageKeywords({
        account: "acc-1",
        mode: "delete",
        ids: [300, 100, 200],
        confirm: true,
        acknowledge_live: "I-UNDERSTAND-KEYWORDS-DELETE:acc-1:100,200,300",
      }),
    );
    expect(liveDelete.ok).toBe(true);
    expect(liveDelete.mode).toBe("delete");
    expect(liveDelete.count).toBe(3);
    expect(mockExecuteApiCall.mock.calls[0]![0]).toMatchObject({
      endpoint: "/json/v5/keywords",
      body: { method: "delete", params: { SelectionCriteria: { Ids: [300, 100, 200] } } },
    });
  });

  it("mode='add' skips write call when all requested keywords already exist", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    mockDirectCabinetAndBids({
      existingKeywords: [{ Id: 501, AdGroupId: 2001, Keyword: "купить шкаф" }],
    });

    const raw = await runDirectManageKeywords({
      mode: "add",
      confirm: true,
      keywords: [{ ad_group_id: 2001, keyword: "Купить Шкаф" }],
    });

    const res = parseText<{
      ok: boolean;
      added_count: number;
      already_present: unknown[];
      to_add: unknown[];
    }>(raw);
    expect(res.ok).toBe(true);
    expect(res.added_count).toBe(0);
    expect(res.already_present).toHaveLength(1);
    expect(res.to_add).toEqual([]);

    const addCalls = mockExecuteApiCall.mock.calls.filter((c) => c[0]?.body?.method === "add");
    expect(addCalls).toHaveLength(0);
  });
});
