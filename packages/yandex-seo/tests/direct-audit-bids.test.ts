import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportPollingOpts, ReportPollingResult } from "../src/lib/api/reports-polling.js";

const mockExecuteApiCall = vi.fn();
const mockPollReport = vi.fn<(opts: ReportPollingOpts) => Promise<ReportPollingResult>>();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

vi.mock("../src/lib/api/reports-polling.js", () => ({
  pollReport: mockPollReport,
}));

const { DirectGetBidsInputSchema, runDirectGetBids } = await import(
  "../src/tools/direct-get-bids.js"
);
const { DirectAuditBidsInputSchema, runDirectAuditBids } = await import(
  "../src/tools/direct-audit-bids.js"
);

function makeStandardAuctionItems() {
  return [
    { TrafficVolume: 100, Bid: 30_000_000, Price: 22_000_000 },
    { TrafficVolume: 95, Bid: 24_000_000, Price: 19_000_000 },
    { TrafficVolume: 85, Bid: 16_000_000, Price: 13_000_000 },
    { TrafficVolume: 65, Bid: 10_000_000, Price: 8_000_000 },
    { TrafficVolume: 15, Bid: 6_000_000, Price: 4_500_000 },
  ];
}

function parseTextContent<T = Record<string, unknown>>(res: {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}): T {
  return JSON.parse(res.content[0]!.text) as T;
}

const originalLogLevel = process.env.LOG_LEVEL;
const originalDebug = process.env.DEBUG;

beforeEach(() => {
  mockExecuteApiCall.mockReset();
  mockPollReport.mockReset();
  process.env.LOG_LEVEL = "silent";
  delete process.env.DEBUG;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = originalLogLevel;
  if (originalDebug === undefined) delete process.env.DEBUG;
  else process.env.DEBUG = originalDebug;
});

describe("runDirectGetBids", () => {
  it("requires at least one ID filter", async () => {
    expect(() => DirectGetBidsInputSchema.parse({})).toThrow();
    await expect(runDirectGetBids({})).rejects.toThrow(/filter/i);
    await expect(runDirectGetBids({ campaign_ids: [] })).rejects.toThrow();
    expect(mockExecuteApiCall).not.toHaveBeenCalled();
  });

  it("returns enriched bids with forecast tiers and keyword metadata", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            KeywordBids: [
              {
                KeywordId: 1001,
                AdGroupId: 2001,
                CampaignId: 500,
                ServingStatus: "ELIGIBLE",
                Search: {
                  Bid: 18_000_000,
                  AuctionBids: { AuctionBidItems: makeStandardAuctionItems() },
                },
              },
              {
                KeywordId: 1002,
                AdGroupId: 2002,
                CampaignId: 500,
                ServingStatus: "ELIGIBLE",
                Search: {
                  Bid: 75_000_000,
                  AuctionBids: { AuctionBidItems: makeStandardAuctionItems() },
                },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Keywords: [
              { Id: 1001, Keyword: "купить шкаф", State: "ON", Status: "ACCEPTED" },
              { Id: 1002, Keyword: "шкаф купе цена", State: "ON", Status: "ACCEPTED" },
            ],
          },
        },
      });

    const raw = await runDirectGetBids({
      campaign_ids: [500],
      serving_statuses: ["ELIGIBLE"],
      limit: 50,
    });

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(raw.isError).toBeUndefined();

    const body = parseTextContent<{
      ok: boolean;
      count: number;
      truncated: boolean;
      bids: Array<Record<string, unknown>>;
      warnings: string[];
    }>(raw);

    expect(body.ok).toBe(true);
    expect(body.count).toBe(2);
    expect(body.truncated).toBe(false);
    expect(body.warnings).toEqual([]);
    expect(body.bids[0]).toMatchObject({
      keyword_id: 1001,
      ad_group_id: 2001,
      campaign_id: 500,
      keyword: "купить шкаф",
      bid_micros: 18_000_000,
      bid_currency: 18,
      current_volume_pct: 85,
      need100: 30,
      need95: 24,
      need85: 16,
      bucket: "85_94",
      overpaid: false,
    });
    expect(Array.isArray(body.bids[0]!.forecast_tiers)).toBe(true);
    expect((body.bids[0]!.forecast_tiers as unknown[]).length).toBe(5);
    expect(body.bids[1]).toMatchObject({
      keyword_id: 1002,
      keyword: "шкаф купе цена",
      bid_currency: 75,
      current_volume_pct: 100,
      overpaid: true,
    });
  });

  it("returns MCP error envelope when Direct API call fails", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: false,
      status: 400,
      body: { error: { error_code: 8000, error_string: "Bad params" } },
    });

    const raw = await runDirectGetBids({ keyword_ids: [1001] });
    expect(raw.isError).toBe(true);
    const body = parseTextContent<{ ok: boolean; status: number }>(raw);
    expect(body.ok).toBe(false);
    expect(body.status).toBe(400);
  });
});

describe("runDirectAuditBids", () => {
  it("auto-discovers 28 active campaigns (3 chunks of 10+10+8), buckets coverage, joins weighted performance, and generates capped proposed_updates", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // 28 active campaigns: campaign 101 is skipped by prefix, 102..128 are regular
    const campaigns = Array.from({ length: 28 }, (_, i) => {
      const id = 101 + i;
      return {
        Id: id,
        Name: id === 101 ? "По минималке — РСЯ/Поиск" : `Поиск — Кампания ${id}`,
        State: "ON",
        Status: "ACCEPTED",
        Type: "TEXT_CAMPAIGN",
      };
    });

    const chunk1Records = [
      // kw 1: skipped campaign (101)
      {
        KeywordId: 1,
        AdGroupId: 11,
        CampaignId: 101,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 3_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
      // kw 2: parked (bid <= 5 RUB)
      {
        KeywordId: 2,
        AdGroupId: 12,
        CampaignId: 102,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 4_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
      // kw 3: no_forecast
      {
        KeywordId: 3,
        AdGroupId: 12,
        CampaignId: 102,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 15_000_000, AuctionBids: { AuctionBidItems: [] } },
      },
      // kw 4: gte_100 + overpaid (75 > 30*2.0)
      {
        KeywordId: 4,
        AdGroupId: 13,
        CampaignId: 103,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 75_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
      // kw 5: 95_99
      {
        KeywordId: 5,
        AdGroupId: 13,
        CampaignId: 103,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 25_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
      // kw 6: 85_94 (18 RUB -> need95=24, gap=6), has recent impressions & spend
      {
        KeywordId: 6,
        AdGroupId: 14,
        CampaignId: 104,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 18_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
      // kw 7: 65_84 (12 RUB -> need95=24, gap=12), no recent activity
      {
        KeywordId: 7,
        AdGroupId: 14,
        CampaignId: 104,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 12_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
    ];

    const chunk2Records = [
      // kw 8: lt_65 (7 RUB -> 15% vol, need95=24, gap=17)
      {
        KeywordId: 8,
        AdGroupId: 15,
        CampaignId: 111,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 7_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
      // kw 9: zero (5.5 RUB -> > parked_threshold 5, but below 15% tier of 6 RUB -> 0% vol, need95=24, gap=18.5)
      {
        KeywordId: 9,
        AdGroupId: 15,
        CampaignId: 111,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 5_500_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
    ];

    const chunk3Records = [
      // kw 10: overpaid in campaign 125 with high spend (bid=90, need100=30, ratio=3.0)
      {
        KeywordId: 10,
        AdGroupId: 16,
        CampaignId: 125,
        ServingStatus: "ELIGIBLE",
        Search: { Bid: 90_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } },
      },
    ];

    const allKeywordsMeta = Array.from({ length: 10 }, (_, i) => ({
      Id: i + 1,
      Keyword: `ключевое слово ${i + 1}`,
      State: "ON",
      Status: "ACCEPTED",
    }));

    mockExecuteApiCall.mockImplementation(async (req: { endpoint: string; body: { params: Record<string, unknown> } }) => {
      if (req.endpoint === "/json/v5/campaigns") {
        return {
          ok: true,
          status: 200,
          data: { result: { Campaigns: campaigns } },
        };
      }
      if (req.endpoint === "/json/v5/keywordbids") {
        const ids = (req.body.params.SelectionCriteria as { CampaignIds: number[] }).CampaignIds;
        if (ids[0] === 101) {
          return { ok: true, status: 200, data: { result: { KeywordBids: chunk1Records } } };
        }
        if (ids[0] === 111) {
          return { ok: true, status: 200, data: { result: { KeywordBids: chunk2Records } } };
        }
        return { ok: true, status: 200, data: { result: { KeywordBids: chunk3Records } } };
      }
      if (req.endpoint === "/json/v5/keywords") {
        return { ok: true, status: 200, data: { result: { Keywords: allKeywordsMeta } } };
      }
      throw new Error(`Unexpected endpoint: ${req.endpoint}`);
    });

    // Performance report: kw 6 has 2 rows (weighted position: (1.0*100 + 2.5*300)/400 = 2.125),
    // kw 10 has highest cost (500 RUB), kw 4 has cost 100 RUB
    mockPollReport.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          CriterionId: "6",
          CampaignId: "104",
          AdGroupId: "14",
          Impressions: "100",
          Clicks: "10",
          Cost: "150000000",
          AvgImpressionPosition: "1.0",
        },
        {
          CriterionId: "6",
          CampaignId: "104",
          AdGroupId: "14",
          Impressions: "300",
          Clicks: "20",
          Cost: "200000000",
          AvgImpressionPosition: "2.5",
        },
        {
          CriterionId: "10",
          CampaignId: "125",
          AdGroupId: "16",
          Impressions: "500",
          Clicks: "40",
          Cost: "500000000",
          AvgImpressionPosition: "1.2",
        },
        {
          CriterionId: "4",
          CampaignId: "103",
          AdGroupId: "13",
          Impressions: "200",
          Clicks: "15",
          Cost: "100000000",
          AvgImpressionPosition: "1.4",
        },
      ],
      report_name: "audit-bids-test",
      attempts: 1,
      total_wait_ms: 20,
    });

    const raw = await runDirectAuditBids({
      target_volume: 95,
      skip_campaign_prefixes: ["По минималке"],
      parked_threshold: 5,
      overpaid_multiplier: 2.0,
      include_performance_days: 7,
      propose_changes: true,
      max_proposed_bid: 20,
      top_n: 10,
      account: "acc-main",
    });

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(raw.isError).toBeUndefined();

    // Verify 3 keywordbids chunks of 10 + 10 + 8
    const kbCalls = mockExecuteApiCall.mock.calls
      .map((c) => c[0] as { endpoint: string; body: { params: { SelectionCriteria: { CampaignIds?: number[]; ServingStatuses?: string[] } } } })
      .filter((c) => c.endpoint === "/json/v5/keywordbids");
    expect(kbCalls).toHaveLength(3);
    expect(kbCalls.map((c) => c.body.params.SelectionCriteria.CampaignIds!.length)).toEqual([10, 10, 8]);
    expect(kbCalls[0]!.body.params.SelectionCriteria.ServingStatuses).toEqual(["ELIGIBLE"]);

    // Verify no write calls were made
    const writeCalls = mockExecuteApiCall.mock.calls.filter(
      (c) => (c[0] as { body: { method: string } }).body.method !== "get",
    );
    expect(writeCalls).toHaveLength(0);

    // Verify CRITERIA_PERFORMANCE_REPORT requested
    expect(mockPollReport).toHaveBeenCalledTimes(1);
    const reportParams = mockPollReport.mock.calls[0]![0].body.params as Record<string, unknown>;
    expect(reportParams.ReportType).toBe("CRITERIA_PERFORMANCE_REPORT");
    expect(reportParams.DateRangeType).toBe("LAST_7_DAYS");

    const body = parseTextContent<{
      ok: boolean;
      campaigns_audited: number;
      total_keywords: number;
      pending_performance_report: unknown;
      summary_buckets: Record<string, number>;
      by_campaign: Array<Record<string, unknown>>;
      lagging_keywords: Array<Record<string, unknown>>;
      overpaid_keywords: Array<Record<string, unknown>>;
      top_spend_keywords: Array<Record<string, unknown>>;
      proposed_updates: Array<Record<string, unknown>>;
    }>(raw);

    expect(body.ok).toBe(true);
    expect(body.campaigns_audited).toBe(28);
    expect(body.total_keywords).toBe(10);
    expect(body.pending_performance_report).toBe(false);

    expect(body.summary_buckets).toEqual({
      managed: 7,
      gte_100: 2, // kw 4, kw 10
      "95_99": 1, // kw 5
      "85_94": 1, // kw 6
      "65_84": 1, // kw 7
      lt_65: 1, // kw 8
      zero: 1, // kw 9
      overpaid: 2, // kw 4, kw 10
      parked: 1, // kw 2
      skipped: 1, // kw 1
      no_forecast: 1, // kw 3
      under_target: 4, // kw 6, 7, 8, 9
      under_85: 3, // kw 7, 8, 9
    });

    // by_campaign sorted by under_target desc: campaigns 104 and 111 both have under_target=2;
    // campaign 111 has larger max_gap_to_target (18.5 vs 12) so 111 comes first!
    expect(body.by_campaign[0]).toEqual({
      campaign_id: 111,
      campaign_name: "Поиск — Кампания 111",
      managed: 2,
      under_target: 2,
      under_85: 2,
      under_65: 2,
      zero: 1,
      overpaid: 0,
      max_gap_to_target: 18.5,
    });
    expect(body.by_campaign[1]).toEqual({
      campaign_id: 104,
      campaign_name: "Поиск — Кампания 104",
      managed: 2,
      under_target: 2,
      under_85: 1,
      under_65: 0,
      zero: 0,
      overpaid: 0,
      max_gap_to_target: 12,
    });

    // lagging_keywords prioritizes kw 6 (recent impressions=400, cost=350) ahead of zero-activity larger gaps (9, 8, 7)
    expect(body.lagging_keywords.map((k) => k.keyword_id)).toEqual([6, 9, 8, 7]);
    expect(body.lagging_keywords[0]).toMatchObject({
      keyword_id: 6,
      impressions: 400,
      clicks: 30,
      cost: 350,
      avg_impression_position: 2.125,
    });

    // overpaid_keywords: kw 10 (cost=500, ratio=3) before kw 4 (cost=100, ratio=2.5)
    expect(body.overpaid_keywords.map((k) => k.keyword_id)).toEqual([10, 4]);
    expect(body.overpaid_keywords[0]).toMatchObject({
      keyword_id: 10,
      bid_to_need100_ratio: 3,
      excess_bid: 60,
      cost: 500,
    });

    // top_spend_keywords ordered by spend: kw 10 (500), kw 6 (350), kw 4 (100)
    expect(body.top_spend_keywords.map((k) => k.keyword_id)).toEqual([10, 6, 4]);
    expect(body.top_spend_keywords[1]).toMatchObject({
      keyword_id: 6,
      bid_currency: 18,
      current_volume_pct: 85,
      need85: 16,
      need95: 24,
      need100: 30,
      avg_impression_position: 2.125,
    });

    // proposed_updates caps all 4 lagging keywords at max_proposed_bid=20 (need95 was 24)
    expect(body.proposed_updates).toEqual([
      {
        keyword_id: 6,
        campaign_id: 104,
        campaign_name: "Поиск — Кампания 104",
        keyword: "ключевое слово 6",
        current_bid: 18,
        proposed_bid: 20,
        proposed_bid_micros: 20_000_000,
        delta: 2,
        reason: "Raise 85% -> target 95% (need=24, capped at max_proposed_bid=20)",
      },
      {
        keyword_id: 9,
        campaign_id: 111,
        campaign_name: "Поиск — Кампания 111",
        keyword: "ключевое слово 9",
        current_bid: 5.5,
        proposed_bid: 20,
        proposed_bid_micros: 20_000_000,
        delta: 14.5,
        reason: "Raise 0% -> target 95% (need=24, capped at max_proposed_bid=20)",
      },
      {
        keyword_id: 8,
        campaign_id: 111,
        campaign_name: "Поиск — Кампания 111",
        keyword: "ключевое слово 8",
        current_bid: 7,
        proposed_bid: 20,
        proposed_bid_micros: 20_000_000,
        delta: 13,
        reason: "Raise 15% -> target 95% (need=24, capped at max_proposed_bid=20)",
      },
      {
        keyword_id: 7,
        campaign_id: 104,
        campaign_name: "Поиск — Кампания 104",
        keyword: "ключевое слово 7",
        current_bid: 12,
        proposed_bid: 20,
        proposed_bid_micros: 20_000_000,
        delta: 8,
        reason: "Raise 65% -> target 95% (need=24, capped at max_proposed_bid=20)",
      },
    ]);
  });

  it("degrades gracefully when performance report returns pending: true", async () => {
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 501, Name: "Поиск Основная" }] } },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            KeywordBids: [
              {
                KeywordId: 901,
                AdGroupId: 91,
                CampaignId: 501,
                ServingStatus: "ELIGIBLE",
                Search: {
                  Bid: 12_000_000,
                  AuctionBids: { AuctionBidItems: makeStandardAuctionItems() },
                },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Keywords: [{ Id: 901, Keyword: "тест фраза", State: "ON", Status: "ACCEPTED" }],
          },
        },
      });

    mockPollReport.mockResolvedValueOnce({
      ok: false,
      pending: true,
      status: 201,
      report_name: "audit-bids-pending123",
      retry_after_ms: 15_000,
      attempts: 3,
      total_wait_ms: 30_000,
    });

    const raw = await runDirectAuditBids({
      campaign_ids: [501],
      include_performance_days: 14,
    });

    expect(raw.isError).toBeUndefined();
    expect(DirectAuditBidsInputSchema.parse({ campaign_ids: [501] }).target_volume).toBe(95);

    const reportParams = mockPollReport.mock.calls[0]![0].body.params as {
      DateRangeType: string;
      SelectionCriteria: { DateFrom?: string; DateTo?: string };
    };
    expect(reportParams.DateRangeType).toBe("CUSTOM_DATE");
    expect(reportParams.SelectionCriteria.DateFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(reportParams.SelectionCriteria.DateTo).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const body = parseTextContent<{
      ok: boolean;
      pending_performance_report: { pending: boolean; report_name: string; retry_after_ms: number };
      summary_buckets: Record<string, number>;
      lagging_keywords: Array<Record<string, unknown>>;
      top_spend_keywords: unknown[];
      proposed_updates?: unknown;
      warnings: string[];
    }>(raw);

    expect(body.ok).toBe(true);
    expect(body.pending_performance_report).toMatchObject({
      pending: true,
      report_name: "audit-bids-pending123",
      retry_after_ms: 15_000,
    });
    expect(body.summary_buckets.managed).toBe(1);
    expect(body.summary_buckets.under_target).toBe(1);
    expect(body.lagging_keywords).toHaveLength(1);
    expect(body.top_spend_keywords).toEqual([]);
    expect("proposed_updates" in body).toBe(false);
    expect(body.warnings.some((w) => w.includes("audit-bids-pending123"))).toBe(true);
  });

  it("skips performance report when include_performance_days is 0 and skips raises capped at/below current bid", async () => {
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 601, Name: "Поиск Тест" }] } },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            KeywordBids: [
              {
                KeywordId: 910,
                AdGroupId: 92,
                CampaignId: 601,
                ServingStatus: "ELIGIBLE",
                Search: {
                  Bid: 18_000_000, // 18 RUB (< 24 need95)
                  AuctionBids: { AuctionBidItems: makeStandardAuctionItems() },
                },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Keywords: [{ Id: 910, Keyword: "тест без отчёта", State: "ON", Status: "ACCEPTED" }],
          },
        },
      });

    const raw = await runDirectAuditBids({
      campaign_ids: [601],
      include_performance_days: 0,
      propose_changes: true,
      max_proposed_bid: 15, // below current 18 RUB -> should not propose a decrease
    });

    expect(mockPollReport).not.toHaveBeenCalled();
    const body = parseTextContent<{
      ok: boolean;
      pending_performance_report: boolean;
      proposed_updates: unknown[];
    }>(raw);
    expect(body.ok).toBe(true);
    expect(body.pending_performance_report).toBe(false);
    expect(body.proposed_updates).toEqual([]);
  });
});
