import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockExecuteApiCall = vi.fn();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

import {
  MICROS_PER_UNIT,
  analyzeAuctionCoverage,
  buildKeywordBidSetAutoPayload,
  buildKeywordBidSetPayload,
  fetchKeywordBidsWithMeta,
  validateBidSafety,
  type KeywordBidRecord,
} from "../src/lib/direct-bids.js";

function makeStandardAuctionItems() {
  return [
    { TrafficVolume: 100, Bid: 30_000_000, Price: 22_000_000 },
    { TrafficVolume: 95, Bid: 24_000_000, Price: 19_000_000 },
    { TrafficVolume: 85, Bid: 16_000_000, Price: 13_000_000 },
    { TrafficVolume: 65, Bid: 10_000_000, Price: 8_000_000 },
    { TrafficVolume: 15, Bid: 6_000_000, Price: 4_500_000 },
  ];
}

describe("fetchKeywordBidsWithMeta", () => {
  beforeEach(() => {
    mockExecuteApiCall.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("chunks 12 campaigns into 2 keywordbids batches and joins keyword text metadata", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const campaignIds = Array.from({ length: 12 }, (_, i) => 500 + i);

    mockExecuteApiCall
      // Chunk 1 of keywordbids (10 campaigns)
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
                Network: { Bid: 4_000_000, Coverage: { Items: [] } },
              },
            ],
          },
        },
      })
      // Chunk 2 of keywordbids (2 campaigns)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            KeywordBids: [
              {
                KeywordId: 1002,
                AdGroupId: 2002,
                CampaignId: 511,
                ServingStatus: "ELIGIBLE",
                Search: {
                  Bid: 12_000_000,
                  AuctionBids: { AuctionBidItems: makeStandardAuctionItems() },
                },
                Network: { Bid: 3_000_000, Coverage: { Items: [] } },
              },
            ],
          },
        },
      })
      // Keywords.get enrichment
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Keywords: [
              {
                Id: 1001,
                Keyword: "купить диван",
                State: "ON",
                Status: "ACCEPTED",
                ServingStatus: "ELIGIBLE",
              },
              {
                Id: 1002,
                Keyword: "заказать кресло",
                State: "ON",
                Status: "ACCEPTED",
                ServingStatus: "ELIGIBLE",
              },
            ],
          },
        },
      });

    const res = await fetchKeywordBidsWithMeta({
      campaign_ids: campaignIds,
      serving_statuses: ["ELIGIBLE"],
      account: "acc-main",
      client_login: "client-1",
    });

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalled();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.truncated).toBe(false);
      expect(res.records).toHaveLength(2);
      expect(res.records[0]).toMatchObject({
        KeywordId: 1001,
        Keyword: "купить диван",
        State: "ON",
        Status: "ACCEPTED",
      });
      expect(res.records[1]).toMatchObject({
        KeywordId: 1002,
        Keyword: "заказать кресло",
        State: "ON",
        Status: "ACCEPTED",
      });
    }

    expect(mockExecuteApiCall).toHaveBeenCalledTimes(3);

    const call0 = mockExecuteApiCall.mock.calls[0][0];
    expect(call0.endpoint).toBe("/json/v5/keywordbids");
    expect(call0.body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
    expect(call0.body.params.SelectionCriteria.ServingStatuses).toEqual(["ELIGIBLE"]);
    expect(call0.body.params.SearchFieldNames).toEqual(["Bid", "AuctionBids"]);
    expect(call0.body.params.NetworkFieldNames).toEqual(["Bid", "Coverage"]);

    const call1 = mockExecuteApiCall.mock.calls[1][0];
    expect(call1.endpoint).toBe("/json/v5/keywordbids");
    expect(call1.body.params.SelectionCriteria.CampaignIds).toHaveLength(2);

    const call2 = mockExecuteApiCall.mock.calls[2][0];
    expect(call2.endpoint).toBe("/json/v5/keywords");
    expect(call2.body.params.SelectionCriteria.Ids).toEqual([1001, 1002]);
    expect(call2.body.params.FieldNames).toEqual([
      "Id",
      "Keyword",
      "State",
      "Status",
      "ServingStatus",
    ]);
    expect(call2.account).toBe("acc-main");
    expect(call2.client_login).toBe("client-1");
  });

  it("manually chunks KeywordIds in batches of 10,000 for keywordbids.get", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const keywordIds = Array.from({ length: 10_005 }, (_, i) => i + 1);
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            KeywordBids: [
              {
                KeywordId: 1,
                AdGroupId: 10,
                CampaignId: 100,
                ServingStatus: "ELIGIBLE",
                Search: { Bid: 10_000_000 },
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
            KeywordBids: [
              {
                KeywordId: 10_001,
                AdGroupId: 10,
                CampaignId: 100,
                ServingStatus: "ELIGIBLE",
                Search: { Bid: 10_000_000 },
              },
            ],
          },
        },
      });

    const res = await fetchKeywordBidsWithMeta({
      keyword_ids: keywordIds,
      include_forecast: false,
      include_keyword_text: false,
    });

    expect(res.ok).toBe(true);
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(2);
    expect(mockExecuteApiCall.mock.calls[0][0].body.params.SelectionCriteria.KeywordIds).toHaveLength(
      10_000,
    );
    expect(mockExecuteApiCall.mock.calls[1][0].body.params.SelectionCriteria.KeywordIds).toHaveLength(
      5,
    );
    expect(mockExecuteApiCall.mock.calls[0][0].body.params.SearchFieldNames).toEqual(["Bid"]);
  });

  it("propagates API failures cleanly with partial records", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const campaignIds = Array.from({ length: 12 }, (_, i) => i + 1);
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            KeywordBids: [
              { KeywordId: 1, AdGroupId: 10, CampaignId: 1, Search: { Bid: 10_000_000 } },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        body: { error: { error_code: 3000, error_string: "No access" } },
      });

    const res = await fetchKeywordBidsWithMeta({
      campaign_ids: campaignIds,
      include_keyword_text: false,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
      expect(res.records).toHaveLength(1);
    }
  });
});

describe("analyzeAuctionCoverage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeRecord(overrides: Partial<KeywordBidRecord> = {}): KeywordBidRecord {
    return {
      KeywordId: 101,
      AdGroupId: 202,
      CampaignId: 303,
      ServingStatus: "ELIGIBLE",
      Keyword: "тест фраза",
      Search: {
        Bid: 25_000_000,
        AuctionBids: {
          AuctionBidItems: makeStandardAuctionItems(),
        },
      },
      ...overrides,
    };
  }

  it("classifies gte_100, 95_99, 85_94, 65_84, lt_65, and zero buckets accurately", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const gte100 = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 35_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(gte100.bucket).toBe("gte_100");
    expect(gte100.current_volume_pct).toBe(100);
    expect(gte100.max_volume_pct).toBe(100);
    expect(gte100.bid_currency).toBe(35);
    expect(gte100.need100).toBe(30);
    expect(gte100.need95).toBe(24);
    expect(gte100.need85).toBe(16);
    expect(gte100.need65).toBe(10);
    expect(gte100.need15).toBe(6);
    expect(gte100.need_target).toBe(24);
    expect(gte100.price95).toBe(19);
    expect(gte100.gap_to_target).toBe(0);
    expect(gte100.overpaid).toBe(false);
    expect(gte100.forecast_tiers).toHaveLength(5);

    const b95_99 = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 24_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(b95_99.bucket).toBe("95_99");
    expect(b95_99.current_volume_pct).toBe(95);
    expect(b95_99.gap_to_target).toBe(0);

    const b85_94 = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 18_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(b85_94.bucket).toBe("85_94");
    expect(b85_94.current_volume_pct).toBe(85);
    expect(b85_94.gap_to_target).toBe(6);

    const b65_84 = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 10_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(b65_84.bucket).toBe("65_84");
    expect(b65_84.current_volume_pct).toBe(65);
    expect(b65_84.gap_to_target).toBe(14);

    const lt65 = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 6_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(lt65.bucket).toBe("lt_65");
    expect(lt65.current_volume_pct).toBe(15);

    // Bid > parkedThreshold (5) but below lowest auction tier (6) -> zero coverage
    const zeroCov = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 5_500_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(zeroCov.bucket).toBe("zero");
    expect(zeroCov.current_volume_pct).toBe(0);
    expect(zeroCov.gap_to_target).toBe(18.5);
  });

  it("classifies parked, skipped, and no_forecast buckets and detects overpaid bids", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const parked = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 3_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(parked.bucket).toBe("parked");

    const skipped = analyzeAuctionCoverage(
      makeRecord({ CampaignName: "[ARCH] Brand" }),
      { skipCampaignPrefixes: ["[ARCH]", "TEST_"] },
    );
    expect(skipped.bucket).toBe("skipped");

    const noForecast = analyzeAuctionCoverage(
      makeRecord({
        Search: {
          Bid: 15_000_000,
          AuctionBids: { AuctionBidItems: [] },
        },
      }),
    );
    expect(noForecast.bucket).toBe("no_forecast");
    expect(noForecast.need100).toBeNull();
    expect(noForecast.need95).toBeNull();
    expect(noForecast.need_target).toBeNull();
    expect(noForecast.price95).toBeNull();
    expect(noForecast.gap_to_target).toBe(0);
    expect(noForecast.overpaid).toBe(false);

    // Overpaid: need100 = 30, bid = 65 (> 30 * 2.0)
    const overpaid = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 65_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(overpaid.bucket).toBe("gte_100");
    expect(overpaid.overpaid).toBe(true);

    // Not overpaid when exactly 2x
    const boundaryOverpaid = analyzeAuctionCoverage(
      makeRecord({ Search: { Bid: 60_000_000, AuctionBids: { AuctionBidItems: makeStandardAuctionItems() } } }),
    );
    expect(boundaryOverpaid.overpaid).toBe(false);
  });

  it("returns null for need tiers above max available traffic volume", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const partial = analyzeAuctionCoverage(
      makeRecord({
        Search: {
          Bid: 10_000_000,
          AuctionBids: {
            AuctionBidItems: [
              { TrafficVolume: 85, Bid: 15_000_000, Price: 12_000_000 },
              { TrafficVolume: 65, Bid: 8_000_000, Price: 6_000_000 },
            ],
          },
        },
      }),
    );
    expect(partial.max_volume_pct).toBe(85);
    expect(partial.need100).toBeNull();
    expect(partial.need95).toBeNull();
    expect(partial.price95).toBeNull();
    expect(partial.need85).toBe(15);
    expect(partial.need65).toBe(8);
    expect(partial.need15).toBe(8);
  });
});

describe("buildKeywordBidSetPayload & buildKeywordBidSetAutoPayload", () => {
  it("builds valid /json/v5/keywordbids set payloads", () => {
    const payload = buildKeywordBidSetPayload([
      { keyword_id: 111, search_bid_micros: 24_000_000, network_bid_micros: 5_000_000 },
      { ad_group_id: 222, search_bid_currency: 12.5 },
      { campaign_id: 333, network_bid_currency: 3.25, strategy_priority: "HIGH" },
    ]);

    expect(payload).toEqual({
      method: "set",
      params: {
        KeywordBids: [
          { KeywordId: 111, SearchBid: 24_000_000, NetworkBid: 5_000_000 },
          { AdGroupId: 222, SearchBid: 12_500_000 },
          { CampaignId: 333, NetworkBid: 3_250_000, StrategyPriority: "HIGH" },
        ],
      },
    });
  });

  it("builds valid /json/v5/keywordbids setAuto payloads", () => {
    const payload = buildKeywordBidSetAutoPayload([
      {
        keyword_id: 444,
        target_traffic_volume: 95,
        increase_percent: 15,
        bid_ceiling_micros: 50_000_000,
      },
      {
        ad_group_id: 555,
        target_traffic_volume: 85,
        bid_ceiling_currency: 30,
      },
    ]);

    expect(payload).toEqual({
      method: "setAuto",
      params: {
        KeywordBids: [
          {
            KeywordId: 444,
            BiddingRule: {
              SearchByTrafficVolume: {
                TargetTrafficVolume: 95,
                IncreasePercent: 15,
                BidCeiling: 50_000_000,
              },
            },
          },
          {
            AdGroupId: 555,
            BiddingRule: {
              SearchByTrafficVolume: {
                TargetTrafficVolume: 85,
                BidCeiling: 30_000_000,
              },
            },
          },
        ],
      },
    });
  });

  it("throws on invalid scopes or missing bid fields", () => {
    expect(() => buildKeywordBidSetPayload([{ search_bid_micros: 10_000_000 }])).toThrow();
    expect(() =>
      buildKeywordBidSetPayload([{ keyword_id: 1, ad_group_id: 2, search_bid_micros: 10_000_000 }]),
    ).toThrow();
    expect(() => buildKeywordBidSetPayload([{ keyword_id: 1 }])).toThrow();
    expect(() =>
      buildKeywordBidSetAutoPayload([{ keyword_id: 1, target_traffic_volume: 0 }]),
    ).toThrow();
  });
});

describe("validateBidSafety", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes safe updates within multiplier and currency floor/ceiling", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const res = validateBidSafety(
      [
        { id: 1, current_bid_micros: 10 * MICROS_PER_UNIT, new_bid_micros: 30 * MICROS_PER_UNIT },
        { id: 2, current_bid_micros: 20 * MICROS_PER_UNIT, new_bid_micros: 15 * MICROS_PER_UNIT },
      ],
      {
        maxIncreaseFactor: 3.0,
        minBidMicros: 300_000,
        maxBidMicros: 100 * MICROS_PER_UNIT,
      },
    );

    expect(res.safe).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it("detects multiplier, min-bid, and max-bid violations and warns on missing current bid", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const res = validateBidSafety(
      [
        {
          id: 10,
          current_bid_micros: 5 * MICROS_PER_UNIT,
          new_bid_micros: 20 * MICROS_PER_UNIT,
          label: "kw-mult",
        },
        {
          id: 11,
          current_bid_micros: 1 * MICROS_PER_UNIT,
          new_bid_micros: 100_000,
          label: "kw-min",
        },
        {
          id: 12,
          current_bid_micros: 50 * MICROS_PER_UNIT,
          new_bid_micros: 120 * MICROS_PER_UNIT,
          label: "kw-max",
        },
        {
          id: 13,
          new_bid_micros: 10 * MICROS_PER_UNIT,
          label: "kw-no-current",
        },
      ],
      {
        maxIncreaseFactor: 3.0,
        minBidMicros: 300_000,
        maxBidMicros: 100 * MICROS_PER_UNIT,
      },
    );

    expect(res.safe).toBe(false);
    expect(res.violations).toHaveLength(3);
    expect(res.violations.map((v) => v.code)).toEqual([
      "EXCEEDS_MULTIPLIER",
      "BELOW_MIN_BID",
      "ABOVE_MAX_BID",
    ]);
    expect(res.violations[0]).toMatchObject({
      id: 10,
      code: "EXCEEDS_MULTIPLIER",
      current_bid: 5_000_000,
      new_bid: 20_000_000,
    });
    expect(res.violations[1]).toMatchObject({
      id: 11,
      code: "BELOW_MIN_BID",
      current_bid: 1_000_000,
      new_bid: 100_000,
    });
    expect(res.violations[2]).toMatchObject({
      id: 12,
      code: "ABOVE_MAX_BID",
      current_bid: 50_000_000,
      new_bid: 120_000_000,
    });
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("13");
  });
});
