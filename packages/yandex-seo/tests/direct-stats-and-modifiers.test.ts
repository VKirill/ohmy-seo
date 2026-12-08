import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportPollingOpts, ReportPollingResult } from "../src/lib/api/reports-polling.js";

const pollReportMock = vi.fn<(opts: ReportPollingOpts) => Promise<ReportPollingResult>>();
const executeApiCallMock = vi.fn();

vi.mock("../src/lib/api/reports-polling.js", () => ({
  pollReport: pollReportMock,
}));

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => executeApiCallMock(...args),
}));

const { runDirectGetStats } = await import("../src/tools/direct-get-stats.js");
const { runDirectGetSearchTerms, searchTermsReportName } = await import("../src/tools/direct-get-search-terms.js");
const { runDirectSetBidModifiers } = await import("../src/tools/direct-set-bid-modifiers.js");
const { BID_MODIFIER_ALL_TYPES, buildBidModifierGetPayload } = await import("../src/lib/payloads/bid-modifiers.js");

const originalLogLevel = process.env.LOG_LEVEL;
const originalDebug = process.env.DEBUG;

beforeEach(() => {
  pollReportMock.mockReset();
  executeApiCallMock.mockReset();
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

describe("runDirectGetStats", () => {
  it("omits tsv by default, derives stable report_name, and forwards goals & attribution_models", async () => {
    pollReportMock.mockResolvedValue({
      ok: true,
      status: 200,
      tsv: "CampaignId\tCost\tConversions_101_LSC\tRevenue_101_LSC\n1\t1500000\t2\t5000000\n",
      rows: [
        {
          CampaignId: "1",
          Cost: "1500000",
          Conversions_101_LSC: "2",
          Revenue_101_LSC: "5000000",
        },
      ],
      report_name: "stats-auto",
      attempts: 1,
      total_wait_ms: 25,
    });

    const res1 = await runDirectGetStats({
      date_range_type: "LAST_7_DAYS",
      goals: [101, 202],
      attribution_models: ["LSC"],
      client_login: "sub-client",
    });

    expect(res1.isError).toBeUndefined();
    const body1 = JSON.parse(res1.content[0].text) as Record<string, unknown>;
    expect(body1.ok).toBe(true);
    expect("tsv" in body1).toBe(false);
    expect(body1.rows).toEqual([
      {
        CampaignId: "1",
        Cost: "1500000",
        Conversions_101_LSC: "2",
        Revenue_101_LSC: "5000000",
      },
    ]);

    const sentParams1 = (pollReportMock.mock.calls[0]![0].body as { params: Record<string, unknown> }).params;
    expect(sentParams1.Goals).toEqual([101, 202]);
    expect(sentParams1.AttributionModels).toEqual(["LSC"]);
    expect(sentParams1.ReportName).toMatch(/^stats-[0-9a-f]{16}$/);

    // Identical request produces the exact same auto-derived ReportName
    await runDirectGetStats({
      date_range_type: "LAST_7_DAYS",
      goals: [101, 202],
      attribution_models: ["LSC"],
      client_login: "sub-client",
    });
    const sentParams2 = (pollReportMock.mock.calls[1]![0].body as { params: Record<string, unknown> }).params;
    expect(sentParams2.ReportName).toBe(sentParams1.ReportName);
  });

  it("includes tsv when include_tsv is true and converts Cost/AvgCpc/Revenue/Revenue_* when currency_units is true", async () => {
    const rawTsv = "CampaignId\tCost\tAvgCpc\tRevenue\tRevenue_101_LSC\tConversions_101_LSC\n10\t1234567\t456789\t9000000\t2555555\t3\n";
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: rawTsv,
      rows: [
        {
          CampaignId: "10",
          Cost: "1234567",
          AvgCpc: "456789",
          Revenue: "9000000",
          Revenue_101_LSC: "2555555",
          Conversions_101_LSC: "3",
        },
      ],
      report_name: "stats-custom",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = await runDirectGetStats({
      report_name: "stats-custom",
      include_tsv: true,
      currency_units: true,
    });

    const parsed = JSON.parse(res.content[0].text) as {
      tsv?: string;
      rows: Array<Record<string, unknown>>;
    };
    expect(parsed.tsv).toBe(rawTsv);
    expect(parsed.rows).toEqual([
      {
        CampaignId: "10",
        Cost: 1.23,
        AvgCpc: 0.46,
        Revenue: 9,
        Revenue_101_LSC: 2.56,
        Conversions_101_LSC: "3",
      },
    ]);
  });

  it("passes through pending: true without isError and marks hard failures as isError: true", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: false,
      pending: true,
      status: 202,
      report_name: "stats-pending-1",
      retry_after_ms: 10_000,
      attempts: 2,
      total_wait_ms: 15_000,
    });

    const pendingRes = await runDirectGetStats({ report_name: "stats-pending-1" });
    expect(pendingRes.isError).toBeUndefined();
    expect(JSON.parse(pendingRes.content[0].text)).toMatchObject({
      ok: false,
      pending: true,
      report_name: "stats-pending-1",
      retry_after_ms: 10_000,
    });

    pollReportMock.mockResolvedValueOnce({
      ok: false,
      pending: false,
      status: 400,
      error_code: 8000,
      error: { error: { error_code: 8000 } },
      report_name: "stats-err-1",
      attempts: 1,
      total_wait_ms: 5,
    });

    const errRes = await runDirectGetStats({ report_name: "stats-err-1" });
    expect(errRes.isError).toBe(true);
    expect(JSON.parse(errRes.content[0].text)).toMatchObject({
      ok: false,
      status: 400,
      error_code: 8000,
    });
  });
});

describe("runDirectGetSearchTerms", () => {
  it("forwards goals & attribution_models in body and includes them in searchTermsReportName hash", async () => {
    const now = new Date("2026-10-22T10:00:00Z");
    const base = {
      SelectionCriteria: { Filter: [{ Field: "CampaignId", Operator: "IN", Values: ["100"] }] },
      FieldNames: ["Query", "CampaignId", "Clicks", "Cost", "Conversions"],
      ReportType: "SEARCH_QUERY_PERFORMANCE_REPORT",
      DateRangeType: "LAST_7_DAYS",
    };
    const hBase = searchTermsReportName(base, undefined, now);
    const hGoals = searchTermsReportName({ ...base, Goals: [555] }, undefined, now);
    const hAttr = searchTermsReportName({ ...base, Goals: [555], AttributionModels: ["LSC"] }, undefined, now);
    expect(hGoals).not.toBe(hBase);
    expect(hAttr).not.toBe(hGoals);

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [{ Query: "купить диван", CampaignId: "100", Impressions: "100", Clicks: "5", Cost: "2000000", Conversions: "1" }],
      report_name: "search-terms-abc",
      attempts: 1,
      total_wait_ms: 12,
    });

    const res = await runDirectGetSearchTerms({
      campaign_ids: [100],
      goals: [555],
      attribution_models: ["LSC"],
    });

    const sentParams = (pollReportMock.mock.calls[0]![0].body as { params: Record<string, unknown> }).params;
    expect(sentParams.Goals).toEqual([555]);
    expect(sentParams.AttributionModels).toEqual(["LSC"]);
    expect(sentParams.ReportName).toMatch(/^search-terms-[0-9a-f]{16}$/);

    // Backward-compatible raw output when aggregate/filters/limit are omitted
    const body = JSON.parse(res.content[0].text) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect("aggregated" in body).toBe(false);
    expect(body.search_terms).toHaveLength(1);
  });

  it("aggregates by Query+CampaignId, filters zero_conversions_only + min_cost, and slices with limit", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        // Same query across two ad groups -> collapsed to 1 row, Cost = 30.00, 0 conversions -> kept
        { Query: "дорогой мусор", CampaignId: "1", AdGroupId: "10", Impressions: "200", Clicks: "10", Cost: "18000000", Conversions: "0", AvgImpressionPosition: "2.0" },
        { Query: "дорогой мусор", CampaignId: "1", AdGroupId: "11", Impressions: "100", Clicks: "5", Cost: "12000000", Conversions: "0", AvgImpressionPosition: "5.0" },
        // Converting query -> filtered out by zero_conversions_only
        { Query: "целевой запрос", CampaignId: "1", AdGroupId: "10", Impressions: "300", Clicks: "20", Cost: "50000000", Conversions: "3", AvgImpressionPosition: "1.5" },
        // Zero conversions, Cost = 25.00 -> kept
        { Query: "средний мусор", CampaignId: "1", AdGroupId: "10", Impressions: "150", Clicks: "8", Cost: "25000000", Conversions: "0", AvgImpressionPosition: "4.0" },
        // Zero conversions, Cost = 20.00 -> kept in total_rows, truncated by limit: 2
        { Query: "третий мусор", CampaignId: "1", AdGroupId: "10", Impressions: "120", Clicks: "6", Cost: "20000000", Conversions: "0", AvgImpressionPosition: "3.0" },
        // Zero conversions, Cost = 5.00 < min_cost (10) -> filtered out
        { Query: "мелочь", CampaignId: "1", AdGroupId: "10", Impressions: "50", Clicks: "2", Cost: "5000000", Conversions: "0", AvgImpressionPosition: "6.0" },
      ],
      report_name: "search-terms-agg",
      attempts: 1,
      total_wait_ms: 20,
    });

    const res = await runDirectGetSearchTerms({
      campaign_ids: [1],
      aggregate: true,
      zero_conversions_only: true,
      min_cost: 10,
      limit: 2,
    });

    const parsed = JSON.parse(res.content[0].text) as {
      ok: boolean;
      aggregated: boolean;
      summary: { impressions: number; clicks: number; cost: number; conversions: number };
      search_terms: Array<{
        Query: string;
        CampaignId: string;
        impressions: number;
        clicks: number;
        cost: number;
        avg_impression_position: number | null;
      }>;
      total_rows: number;
      truncated_count: number;
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.aggregated).toBe(true);
    expect(parsed.total_rows).toBe(3);
    expect(parsed.truncated_count).toBe(1);
    expect(parsed.search_terms).toHaveLength(2);
    expect(parsed.search_terms[0]).toMatchObject({
      Query: "дорогой мусор",
      CampaignId: "1",
      impressions: 300,
      clicks: 15,
      cost: 30,
      // (200*2 + 100*5) / 300 = 3
      avg_impression_position: 3,
    });
    expect(parsed.search_terms[1]).toMatchObject({
      Query: "средний мусор",
      cost: 25,
    });
    // Summary covers all 3 filtered rows (30 + 25 + 20 = 75) before limit=2 slice
    expect(parsed.summary).toMatchObject({
      impressions: 570,
      clicks: 29,
      cost: 75,
      conversions: 0,
    });
  });
});

describe("set_bid_modifiers (mode: get)", () => {
  it("expands types: ['ALL'] to all 7 adjustment field sets in buildBidModifierGetPayload", () => {
    expect(BID_MODIFIER_ALL_TYPES).toEqual([
      "MOBILE",
      "DESKTOP",
      "DESKTOP_ONLY",
      "VIDEO",
      "DEMOGRAPHICS",
      "REGIONAL",
      "RETARGETING",
    ]);

    const payload = buildBidModifierGetPayload({ types: ["ALL"] });
    const params = payload.params;
    expect(params.MobileAdjustmentFieldNames).toEqual(["BidModifier", "OperatingSystemType"]);
    expect(params.DesktopAdjustmentFieldNames).toEqual(["BidModifier"]);
    expect(params.DesktopOnlyAdjustmentFieldNames).toEqual(["BidModifier"]);
    expect(params.VideoAdjustmentFieldNames).toEqual(["BidModifier"]);
    expect(params.DemographicsAdjustmentFieldNames).toEqual(["BidModifier", "Age", "Gender"]);
    expect(params.RegionalAdjustmentFieldNames).toEqual(["BidModifier", "RegionId"]);
    expect(params.RetargetingAdjustmentFieldNames).toEqual(["BidModifier", "RetargetingConditionId"]);
  });

  it("auto-chunks 28 campaign_ids into 3 calls (10 + 10 + 8), sends all 7 field sets for ALL, and filters only_negative (< 100)", async () => {
    const campaignIds = Array.from({ length: 28 }, (_, i) => 1001 + i);

    executeApiCallMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            BidModifiers: [
              { Id: 1, CampaignId: 1001, Level: "CAMPAIGN", Type: "MOBILE_ADJUSTMENT", MobileAdjustment: { BidModifier: 80 } },
              { Id: 2, CampaignId: 1002, Level: "CAMPAIGN", Type: "DESKTOP_ADJUSTMENT", DesktopAdjustment: { BidModifier: 100 } },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            BidModifiers: [
              { Id: 3, CampaignId: 1011, Level: "CAMPAIGN", Type: "VIDEO_ADJUSTMENT", VideoAdjustment: { BidModifier: 130 } },
              { Id: 4, CampaignId: 1012, Level: "CAMPAIGN", Type: "DEMOGRAPHICS_ADJUSTMENT", DemographicsAdjustment: { BidModifier: 50, Age: "AGE_0_17" } },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            BidModifiers: [
              { Id: 5, CampaignId: 1025, Level: "CAMPAIGN", Type: "DESKTOP_ONLY_ADJUSTMENT", DesktopOnlyAdjustment: { BidModifier: 0 } },
            ],
          },
        },
      });

    const res = await runDirectSetBidModifiers({
      mode: "get",
      campaign_ids: campaignIds,
      types: ["ALL"],
      only_negative: true,
    });

    expect(executeApiCallMock).toHaveBeenCalledTimes(3);

    const chunkLengths = executeApiCallMock.mock.calls.map(
      (call) => (call[0].body as { params: { SelectionCriteria: { CampaignIds: number[] } } }).params.SelectionCriteria.CampaignIds.length,
    );
    expect(chunkLengths).toEqual([10, 10, 8]);

    // Verify all 7 adjustment field sets were requested on every chunk
    const firstParams = (executeApiCallMock.mock.calls[0]![0].body as { params: Record<string, unknown> }).params;
    expect(firstParams.MobileAdjustmentFieldNames).toBeDefined();
    expect(firstParams.DesktopAdjustmentFieldNames).toBeDefined();
    expect(firstParams.DesktopOnlyAdjustmentFieldNames).toBeDefined();
    expect(firstParams.VideoAdjustmentFieldNames).toBeDefined();
    expect(firstParams.DemographicsAdjustmentFieldNames).toBeDefined();
    expect(firstParams.RegionalAdjustmentFieldNames).toBeDefined();
    expect(firstParams.RetargetingAdjustmentFieldNames).toBeDefined();

    const parsed = JSON.parse(res.content[0].text) as {
      mode: string;
      count: number;
      total_fetched: number;
      chunks: number;
      only_negative: boolean;
      modifiers: Array<{ Id: number }>;
    };

    expect(parsed.mode).toBe("get");
    expect(parsed.chunks).toBe(3);
    expect(parsed.total_fetched).toBe(5);
    expect(parsed.only_negative).toBe(true);
    expect(parsed.count).toBe(3);
    expect(parsed.modifiers.map((m) => m.Id)).toEqual([1, 4, 5]);
  });

  it("writes diagnostics to stderr without ever calling console.log", async () => {
    process.env.LOG_LEVEL = "debug";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [],
      report_name: "stats-log-test",
      attempts: 1,
      total_wait_ms: 1,
    });

    await runDirectGetStats({ report_name: "stats-log-test" });

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalled();
    expect(stderrSpy.mock.calls.some((c) => String(c[0]).includes("[direct-stats]"))).toBe(true);
  });
});
