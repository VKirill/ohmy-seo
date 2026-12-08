import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportPollingOpts, ReportPollingResult } from "../src/lib/api/reports-polling.js";

const executeApiCallMock = vi.fn();
const pollReportMock = vi.fn<(opts: ReportPollingOpts) => Promise<ReportPollingResult>>();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => executeApiCallMock(...args),
}));

vi.mock("../src/lib/api/reports-polling.js", () => ({
  pollReport: pollReportMock,
}));

const { runDirectAccountHealth, DirectAccountHealthInputSchema } = await import(
  "../src/tools/direct-account-health.js"
);
const {
  runDirectComparePeriods,
  DirectComparePeriodsInputSchema,
  resolveComparisonWindows,
} = await import("../src/tools/direct-compare-periods.js");

const originalLogLevel = process.env.LOG_LEVEL;
const originalDebug = process.env.DEBUG;

function parseText(res: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

function moscowDateShift(deltaDays: number, now = new Date()): string {
  const moscowToday = new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
  const base = new Date(`${moscowToday}T00:00:00Z`);
  return new Date(base.getTime() + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

beforeEach(() => {
  executeApiCallMock.mockReset();
  pollReportMock.mockReset();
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

describe("runDirectAccountHealth", () => {
  it("inspects 28 active campaigns in 3 chunks (10+10+8), flags 7 tight regional budgets, negative modifiers, rejected 19-digit ads, RARELY_SERVED groups, and daily trend", async () => {
    const tightBudgetsRub = [300, 420, 550, 700, 850, 980, 1110];
    const activeCampaigns = Array.from({ length: 28 }, (_, i) => {
      const id = 1001 + i;
      const isTight = i < 7;
      // Mix DailyBudget and WeeklySpendLimit across tight & healthy campaigns
      if (isTight && i % 2 === 1) {
        return {
          Id: id,
          Name: `Region Tight ${i + 1}`,
          Type: "UNIFIED_CAMPAIGN",
          State: "ON",
          Status: "ACCEPTED",
          StatusPayment: "ALLOWED",
          Currency: "RUB",
          UnifiedCampaign: {
            BiddingStrategy: {
              Search: {
                BiddingStrategyType: "WB_MAXIMUM_CLICKS",
                WbMaximumClicks: {
                  WeeklySpendLimit: tightBudgetsRub[i]! * 7 * 1_000_000,
                },
              },
            },
          },
        };
      }
      const dailyRub = isTight ? tightBudgetsRub[i]! : 6000;
      return {
        Id: id,
        Name: isTight ? `Region Tight ${i + 1}` : `Search Healthy ${i + 1}`,
        Type: "TEXT_CAMPAIGN",
        State: "ON",
        Status: "ACCEPTED",
        StatusPayment: "ALLOWED",
        Currency: "RUB",
        DailyBudget: { Amount: dailyRub * 1_000_000, Mode: "STANDARD" },
      };
    });

    const allCampaigns = [
      ...activeCampaigns,
      {
        Id: 2001,
        Name: "Paused Promo",
        Type: "TEXT_CAMPAIGN",
        State: "SUSPENDED",
        Status: "ACCEPTED",
        StatusPayment: "ALLOWED",
        Currency: "RUB",
      },
      {
        Id: 2002,
        Name: "Old Archived",
        Type: "TEXT_CAMPAIGN",
        State: "ARCHIVED",
        Status: "ACCEPTED",
        Currency: "RUB",
      },
    ];

    const rejectedBigId = "1914841739704982433";
    const chunkCalls: Record<string, number[][]> = {
      "/json/v5/adgroups": [],
      "/json/v5/ads": [],
      "/json/v5/bidmodifiers": [],
    };
    const bidModifierFieldChecks: Array<Record<string, unknown>> = [];

    executeApiCallMock.mockImplementation(async (opts: { endpoint: string; body: { method: string; params: Record<string, unknown> } }) => {
      if (opts.endpoint === "/json/v501/campaigns") {
        return { ok: true, status: 200, data: { result: { Campaigns: allCampaigns } } };
      }

      if (opts.endpoint === "/json/v5/adgroups") {
        const ids = (opts.body.params.SelectionCriteria as { CampaignIds: number[] }).CampaignIds;
        chunkCalls["/json/v5/adgroups"]!.push(ids);
        const batchIdx = chunkCalls["/json/v5/adgroups"]!.length;
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              AdGroups:
                batchIdx === 2
                  ? [
                      {
                        Id: 5501,
                        Name: "Low Volume Group",
                        CampaignId: ids[0],
                        Status: "ACCEPTED",
                        ServingStatus: "RARELY_SERVED",
                      },
                      {
                        Id: 5502,
                        Name: "Normal Group",
                        CampaignId: ids[1],
                        Status: "ACCEPTED",
                        ServingStatus: "ELIGIBLE",
                      },
                    ]
                  : [],
            },
          },
        };
      }

      if (opts.endpoint === "/json/v5/ads") {
        const ids = (opts.body.params.SelectionCriteria as { CampaignIds: number[] }).CampaignIds;
        chunkCalls["/json/v5/ads"]!.push(ids);
        const batchIdx = chunkCalls["/json/v5/ads"]!.length;
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              Ads:
                batchIdx === 1
                  ? [
                      {
                        Id: rejectedBigId,
                        AdGroupId: 5501,
                        CampaignId: 1001,
                        Status: "REJECTED",
                        State: "ON",
                        Type: "COMBINATORIAL_AD",
                        StatusClarification: "Недопустимый текст объявления",
                      },
                      {
                        Id: "1914841739704982499",
                        AdGroupId: 5502,
                        CampaignId: 1002,
                        Status: "MODERATION",
                        State: "ON",
                        Type: "TEXT_AD",
                      },
                    ]
                  : [],
            },
          },
        };
      }

      if (opts.endpoint === "/json/v5/bidmodifiers") {
        const ids = (opts.body.params.SelectionCriteria as { CampaignIds: number[] }).CampaignIds;
        chunkCalls["/json/v5/bidmodifiers"]!.push(ids);
        bidModifierFieldChecks.push(opts.body.params);
        const batchIdx = chunkCalls["/json/v5/bidmodifiers"]!.length;
        if (batchIdx === 1) {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                BidModifiers: [
                  { Id: 11, CampaignId: 1001, Level: "CAMPAIGN", Type: "MOBILE_ADJUSTMENT", MobileAdjustment: { BidModifier: 70 } },
                  { Id: 12, CampaignId: 1002, Level: "CAMPAIGN", Type: "DESKTOP_ADJUSTMENT", DesktopAdjustment: { BidModifier: 120 } },
                ],
              },
            },
          };
        }
        if (batchIdx === 3) {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                BidModifiers: [
                  {
                    Id: 13,
                    CampaignId: 1025,
                    Level: "CAMPAIGN",
                    Type: "DEMOGRAPHICS_ADJUSTMENT",
                    DemographicsAdjustment: { BidModifier: 0, Age: "AGE_0_17" },
                  },
                ],
              },
            },
          };
        }
        return { ok: true, status: 200, data: { result: { BidModifiers: [] } } };
      }

      if (opts.endpoint === "/json/v5/changes") {
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              Timestamp: "2026-12-08T16:00:00Z",
              Modified: {
                CampaignIds: [1001, 1003],
                AdGroupIds: [5501],
                AdIds: [rejectedBigId],
              },
            },
          },
        };
      }

      throw new Error(`Unexpected endpoint: ${opts.endpoint}`);
    });

    const day1 = moscowDateShift(-2);
    const day2 = moscowDateShift(-1);
    const reportRows: Array<Record<string, string>> = [];

    for (let i = 0; i < 28; i++) {
      const id = String(1001 + i);
      const isTight = i < 7;
      // Tight campaigns have 500 RUB AvgCpc (1 click = 500_000_000 micros), healthy have 200 RUB AvgCpc
      const cpcMicros = isTight ? 500_000_000 : 200_000_000;
      const clicksPerDay = isTight ? 1 : 5;
      reportRows.push(
        {
          Date: day1,
          CampaignId: id,
          CampaignName: isTight ? `Region Tight ${i + 1}` : `Search Healthy ${i + 1}`,
          Impressions: "100",
          Clicks: String(clicksPerDay),
          Cost: String(cpcMicros * clicksPerDay),
          Conversions: isTight ? "0" : "1",
          AvgImpressionPosition: "2.5",
        },
        {
          Date: day2,
          CampaignId: id,
          CampaignName: isTight ? `Region Tight ${i + 1}` : `Search Healthy ${i + 1}`,
          Impressions: "120",
          Clicks: String(clicksPerDay),
          Cost: String(cpcMicros * clicksPerDay),
          Conversions: isTight ? "0" : "1",
          AvgImpressionPosition: "2.3",
        },
      );
    }

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: reportRows,
      report_name: "health-test-1",
      attempts: 1,
      total_wait_ms: 40,
    });

    const raw = await runDirectAccountHealth({ days: 14 });
    expect((raw as { isError?: boolean }).isError).toBeUndefined();
    const res = parseText(raw);

    expect(res.ok).toBe(true);
    expect(res.currency).toBe("RUB");

    // Verify 28 active campaigns were chunked 10 + 10 + 8 across all three structural endpoints
    expect(chunkCalls["/json/v5/adgroups"]!.map((c) => c.length)).toEqual([10, 10, 8]);
    expect(chunkCalls["/json/v5/ads"]!.map((c) => c.length)).toEqual([10, 10, 8]);
    expect(chunkCalls["/json/v5/bidmodifiers"]!.map((c) => c.length)).toEqual([10, 10, 8]);

    // Verify all 7 bid modifier field sets requested
    expect(bidModifierFieldChecks[0]).toMatchObject({
      MobileAdjustmentFieldNames: ["BidModifier", "OperatingSystemType"],
      DesktopAdjustmentFieldNames: ["BidModifier"],
      DesktopOnlyAdjustmentFieldNames: ["BidModifier"],
      VideoAdjustmentFieldNames: ["BidModifier"],
      DemographicsAdjustmentFieldNames: ["BidModifier", "Age", "Gender"],
      RegionalAdjustmentFieldNames: ["BidModifier", "RegionId"],
      RetargetingAdjustmentFieldNames: ["BidModifier", "RetargetingConditionId"],
    });

    const summary = res.summary as Record<string, unknown>;
    expect(summary.campaigns_total).toBe(29); // 28 ON + 1 SUSPENDED (ARCHIVED excluded)
    expect(summary.active_campaigns_inspected).toBe(28);
    expect(summary.tight_budgets_count).toBe(7);
    expect(summary.rejected_ads_count).toBe(1);
    expect(summary.moderation_ads_count).toBe(1);
    expect(summary.rarely_served_groups_count).toBe(1);
    expect(summary.negative_modifiers_count).toBe(2);

    const tightBudgets = res.tight_budgets as Array<{
      campaign_id: number;
      effective_daily_budget: number;
      avg_cpc: number;
      reasons: string[];
    }>;
    expect(tightBudgets).toHaveLength(7);
    expect(tightBudgets.map((t) => t.campaign_id)).toEqual([1001, 1002, 1003, 1004, 1005, 1006, 1007]);
    expect(tightBudgets.map((t) => t.effective_daily_budget)).toEqual(tightBudgetsRub);
    expect(tightBudgets.every((t) => t.avg_cpc === 500 && t.reasons.includes("budget_below_cpc_multiplier"))).toBe(true);

    const alerts = res.alerts as Array<{ code: string; severity: string; campaign_id?: number }>;
    const tightAlerts = alerts.filter((a) => a.code === "TIGHT_BUDGET");
    expect(tightAlerts).toHaveLength(7);
    expect(alerts.some((a) => a.code === "REJECTED_ADS" && a.severity === "high")).toBe(true);
    expect(alerts.some((a) => a.code === "RARELY_SERVED_GROUPS")).toBe(true);
    expect(alerts.some((a) => a.code === "NEGATIVE_BID_MODIFIERS")).toBe(true);
    expect(alerts.some((a) => a.code === "PAYMENT_OR_STATUS_ISSUE" && a.campaign_id === 2001)).toBe(true);

    const modIssues = res.moderation_issues as {
      rejected_count: number;
      moderation_count: number;
      items: Array<{ id: string; status: string }>;
    };
    expect(modIssues.rejected_count).toBe(1);
    expect(modIssues.items[0]!.id).toBe(rejectedBigId);
    expect(typeof modIssues.items[0]!.id).toBe("string");

    const rarelyGroups = res.rarely_served_groups as Array<{ id: number; serving_status: string }>;
    expect(rarelyGroups).toHaveLength(1);
    expect(rarelyGroups[0]!.serving_status).toBe("RARELY_SERVED");

    const negMods = res.negative_modifiers as Array<{ id: number; bid_modifier: number }>;
    expect(negMods.map((m) => m.id)).toEqual([11, 13]);
    expect(negMods.map((m) => m.bid_modifier)).toEqual([70, 0]);

    const dailyTrend = res.daily_trend as Array<{ Date: string; clicks: number; cost: number }>;
    expect(dailyTrend.map((d) => d.Date)).toEqual([day1, day2]);

    expect(res.recent_changes).toMatchObject({
      modified_campaign_ids: [1001, 1003],
      modified_ad_group_ids: [5501],
      modified_ad_ids: [rejectedBigId],
    });
    expect(res.pending_reports).toEqual([]);
  });

  it("falls back from v501 to v5 campaigns and degrades gracefully when performance report is pending", async () => {
    executeApiCallMock.mockImplementation(async (opts: { endpoint: string }) => {
      if (opts.endpoint === "/json/v501/campaigns") {
        return {
          ok: false,
          status: 200,
          body: { error: { error_code: 8000, error_string: "Invalid combined fields" } },
        };
      }
      if (opts.endpoint === "/json/v5/campaigns") {
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              Campaigns: [
                {
                  Id: 10,
                  Name: "Classic Search",
                  Type: "TEXT_CAMPAIGN",
                  State: "ON",
                  Status: "ACCEPTED",
                  StatusPayment: "DISALLOWED",
                  Currency: "RUB",
                  DailyBudget: { Amount: 500_000_000 },
                },
              ],
            },
          },
        };
      }
      if (opts.endpoint === "/json/v5/adgroups") {
        return { ok: true, status: 200, data: { result: { AdGroups: [] } } };
      }
      if (opts.endpoint === "/json/v5/ads") {
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              Ads: [{ Id: "1999999999999999999", AdGroupId: 50, CampaignId: 10, Status: "REJECTED" }],
            },
          },
        };
      }
      if (opts.endpoint === "/json/v5/bidmodifiers") {
        return { ok: true, status: 200, data: { result: { BidModifiers: [] } } };
      }
      throw new Error(`Unexpected endpoint: ${opts.endpoint}`);
    });

    pollReportMock.mockResolvedValueOnce({
      ok: false,
      pending: true,
      status: 202,
      report_name: "health-pending-abc",
      retry_after_ms: 10_000,
      attempts: 2,
      total_wait_ms: 15_000,
    });

    const raw = await runDirectAccountHealth({ include_changes: false });
    expect((raw as { isError?: boolean }).isError).toBeUndefined();
    const res = parseText(raw);

    expect(res.ok).toBe(true);
    expect(res.pending_reports).toEqual([{ report_name: "health-pending-abc", retry_after_ms: 10_000 }]);
    expect((res.warnings as string[]).some((w) => w.includes("v5"))).toBe(true);
    expect((res.warnings as string[]).some((w) => w.includes("health-pending-abc"))).toBe(true);

    const alerts = res.alerts as Array<{ code: string }>;
    expect(alerts.some((a) => a.code === "PAYMENT_OR_STATUS_ISSUE")).toBe(true);
    expect(alerts.some((a) => a.code === "REJECTED_ADS")).toBe(true);
    expect((res.summary as { performance: unknown }).performance).toBeNull();
  });

  it("emits SPEND_DROP when recent 3 completed days drop >= 50% vs earlier baseline and logs only to stderr", async () => {
    process.env.LOG_LEVEL = "debug";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    executeApiCallMock.mockImplementation(async (opts: { endpoint: string }) => {
      if (opts.endpoint === "/json/v501/campaigns") {
        return {
          ok: true,
          status: 200,
          data: {
            result: {
              Campaigns: [{ Id: 1, Name: "Main", State: "ON", Status: "ACCEPTED", Currency: "RUB" }],
            },
          },
        };
      }
      if (opts.endpoint === "/json/v5/adgroups") return { ok: true, status: 200, data: { result: { AdGroups: [] } } };
      if (opts.endpoint === "/json/v5/ads") return { ok: true, status: 200, data: { result: { Ads: [] } } };
      if (opts.endpoint === "/json/v5/bidmodifiers") return { ok: true, status: 200, data: { result: { BidModifiers: [] } } };
      throw new Error(`Unexpected endpoint: ${opts.endpoint}`);
    });

    const rows = [
      { Date: moscowDateShift(-6), CampaignId: "1", CampaignName: "Main", Impressions: "1000", Clicks: "50", Cost: "2000000000", Conversions: "5" },
      { Date: moscowDateShift(-5), CampaignId: "1", CampaignName: "Main", Impressions: "1000", Clicks: "50", Cost: "2000000000", Conversions: "5" },
      { Date: moscowDateShift(-4), CampaignId: "1", CampaignName: "Main", Impressions: "1000", Clicks: "50", Cost: "2000000000", Conversions: "5" },
      { Date: moscowDateShift(-3), CampaignId: "1", CampaignName: "Main", Impressions: "200", Clicks: "10", Cost: "400000000", Conversions: "1" },
      { Date: moscowDateShift(-2), CampaignId: "1", CampaignName: "Main", Impressions: "200", Clicks: "10", Cost: "400000000", Conversions: "1" },
      { Date: moscowDateShift(-1), CampaignId: "1", CampaignName: "Main", Impressions: "200", Clicks: "10", Cost: "400000000", Conversions: "1" },
    ];

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows,
      report_name: "health-drop",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = parseText(await runDirectAccountHealth({ days: 7, include_changes: false }));
    const alerts = res.alerts as Array<{ code: string; severity: string }>;
    expect(alerts.some((a) => a.code === "SPEND_DROP" && a.severity === "high")).toBe(true);

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalled();
    expect(stderrSpy.mock.calls.some((c) => String(c[0]).includes("[direct-account-health]"))).toBe(true);
    expect(() => DirectAccountHealthInputSchema.parse({})).not.toThrow();
  });
});

describe("runDirectComparePeriods", () => {
  it("compares campaign dimension for last_7_vs_prev_7 with exact Moscow windows and top_drops / top_gains", async () => {
    const now = new Date("2026-12-08T10:00:00Z"); // 13:00 MSK -> yesterday is 2026-12-07
    const windows = resolveComparisonWindows("last_7_vs_prev_7", undefined, undefined, now);
    expect(windows).toEqual({
      period_a: { from: "2026-11-24", to: "2026-11-30", days: 7 },
      period_b: { from: "2026-12-01", to: "2026-12-07", days: 7 },
    });

    pollReportMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          { CampaignId: "1", CampaignName: "Brand", Impressions: "1000", Clicks: "100", Cost: "5000000000", Conversions: "10", AvgImpressionPosition: "1.5" },
          { CampaignId: "2", CampaignName: "Generic", Impressions: "2000", Clicks: "50", Cost: "2000000000", Conversions: "2", AvgImpressionPosition: "3.0" },
        ],
        report_name: "cmp-a",
        attempts: 1,
        total_wait_ms: 10,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          { CampaignId: "1", CampaignName: "Brand", Impressions: "600", Clicks: "60", Cost: "3000000000", Conversions: "6", AvgImpressionPosition: "2.2" },
          { CampaignId: "2", CampaignName: "Generic", Impressions: "3000", Clicks: "90", Cost: "3600000000", Conversions: "5", AvgImpressionPosition: "2.5" },
        ],
        report_name: "cmp-b",
        attempts: 1,
        total_wait_ms: 10,
      });

    const raw = await runDirectComparePeriods({
      dimension: "campaign",
      preset_window: "last_7_vs_prev_7",
    });

    expect(pollReportMock).toHaveBeenCalledTimes(2);
    const paramsA = (pollReportMock.mock.calls[0]![0].body as { params: Record<string, unknown> }).params;
    const paramsB = (pollReportMock.mock.calls[1]![0].body as { params: Record<string, unknown> }).params;
    expect(paramsA.ReportType).toBe("CAMPAIGN_PERFORMANCE_REPORT");
    expect(paramsB.ReportType).toBe("CAMPAIGN_PERFORMANCE_REPORT");
    expect(paramsA.FieldNames).toEqual([
      "CampaignId",
      "CampaignName",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
    ]);

    const res = parseText(raw);
    expect(res.ok).toBe(true);
    expect(res.dimension).toBe("campaign");
    expect(res.normalized_per_day).toBe(false);
    expect(res.total_entities).toBe(2);

    const drops = res.top_drops as Array<{ key: { CampaignId: string }; delta: { cost: { diff: number; pct_change: number }; pos_diff: number } }>;
    const gains = res.top_gains as Array<{ key: { CampaignId: string }; delta: { cost: { diff: number; pct_change: number }; pos_diff: number } }>;
    expect(drops).toHaveLength(1);
    expect(drops[0]!.key.CampaignId).toBe("1");
    expect(drops[0]!.delta.cost).toEqual({ diff: -2000, pct_change: -40 });
    expect(drops[0]!.delta.pos_diff).toBe(0.7);

    expect(gains).toHaveLength(1);
    expect(gains[0]!.key.CampaignId).toBe("2");
    expect(gains[0]!.delta.cost).toEqual({ diff: 1600, pct_change: 80 });
    expect(gains[0]!.delta.pos_diff).toBe(-0.5);
  });

  it("compares slot dimension showing PREMIUMBLOCK drop vs OTHER rise", async () => {
    pollReportMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          { Slot: "PREMIUMBLOCK", Impressions: "5000", Clicks: "400", Cost: "8000000000", Conversions: "20", AvgImpressionPosition: "1.8" },
          { Slot: "OTHER", Impressions: "2000", Clicks: "40", Cost: "500000000", Conversions: "1", AvgImpressionPosition: "5.2" },
        ],
        report_name: "cmp-slot-a",
        attempts: 1,
        total_wait_ms: 10,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          { Slot: "PREMIUMBLOCK", Impressions: "1500", Clicks: "100", Cost: "2000000000", Conversions: "4", AvgImpressionPosition: "2.9" },
          { Slot: "OTHER", Impressions: "6000", Clicks: "120", Cost: "1800000000", Conversions: "3", AvgImpressionPosition: "4.8" },
        ],
        report_name: "cmp-slot-b",
        attempts: 1,
        total_wait_ms: 10,
      });

    const raw = await runDirectComparePeriods({
      dimension: "slot",
      preset_window: "last_14_vs_prev_14",
      campaign_ids: [1001, 1002],
    });

    const sentParams = (pollReportMock.mock.calls[0]![0].body as { params: Record<string, unknown> }).params;
    expect(sentParams.ReportType).toBe("CUSTOM_REPORT");
    expect(sentParams.FieldNames).toEqual([
      "Slot",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
    ]);

    const res = parseText(raw);
    expect(res.ok).toBe(true);
    const drops = res.top_drops as Array<{ key: { Slot: string }; delta: { cost: { diff: number } } }>;
    const gains = res.top_gains as Array<{ key: { Slot: string }; delta: { cost: { diff: number } } }>;
    expect(drops[0]!.key.Slot).toBe("PREMIUMBLOCK");
    expect(drops[0]!.delta.cost.diff).toBe(-6000);
    expect(gains[0]!.key.Slot).toBe("OTHER");
    expect(gains[0]!.delta.cost.diff).toBe(1300);
  });

  it("supports geo dimension using LocationOfPresenceName", async () => {
    pollReportMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          { LocationOfPresenceName: "Москва", Impressions: "4000", Clicks: "200", Cost: "4000000000", Conversions: "10", AvgImpressionPosition: "2.1" },
          { LocationOfPresenceName: "Казань", Impressions: "1000", Clicks: "50", Cost: "500000000", Conversions: "2", AvgImpressionPosition: "3.0" },
        ],
        report_name: "cmp-geo-a",
        attempts: 1,
        total_wait_ms: 10,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          { LocationOfPresenceName: "Москва", Impressions: "2500", Clicks: "120", Cost: "2400000000", Conversions: "6", AvgImpressionPosition: "2.7" },
          { LocationOfPresenceName: "Казань", Impressions: "1500", Clicks: "75", Cost: "900000000", Conversions: "4", AvgImpressionPosition: "2.6" },
        ],
        report_name: "cmp-geo-b",
        attempts: 1,
        total_wait_ms: 10,
      });

    const raw = await runDirectComparePeriods({
      dimension: "geo",
      preset_window: "last_7_vs_prev_7",
    });

    const sentParams = (pollReportMock.mock.calls[0]![0].body as { params: Record<string, unknown> }).params;
    expect(sentParams.ReportType).toBe("CUSTOM_REPORT");
    expect(sentParams.FieldNames).toContain("LocationOfPresenceName");

    const res = parseText(raw);
    expect(res.ok).toBe(true);
    expect((res.top_drops as Array<{ key: { LocationOfPresenceName: string } }>)[0]!.key.LocationOfPresenceName).toBe("Москва");
    expect((res.top_gains as Array<{ key: { LocationOfPresenceName: string } }>)[0]!.key.LocationOfPresenceName).toBe("Казань");
  });

  it("auto-enables daily normalization for unequal day counts (1 day vs 5 days) and supports normalize_daily=false", async () => {
    const periodARows = [
      { CampaignId: "1", CampaignName: "Regional", Impressions: "5000", Clicks: "250", Cost: "5000000000", Conversions: "10", AvgImpressionPosition: "2.0" },
    ];
    const periodBRows = [
      { CampaignId: "1", CampaignName: "Regional", Impressions: "1200", Clicks: "60", Cost: "1200000000", Conversions: "3", AvgImpressionPosition: "1.8" },
    ];

    pollReportMock
      .mockResolvedValueOnce({ ok: true, status: 200, tsv: "", rows: periodARows, report_name: "a1", attempts: 1, total_wait_ms: 5 })
      .mockResolvedValueOnce({ ok: true, status: 200, tsv: "", rows: periodBRows, report_name: "b1", attempts: 1, total_wait_ms: 5 });

    const normRes = parseText(
      await runDirectComparePeriods({
        dimension: "campaign",
        preset_window: "custom",
        period_a: { from: "2026-11-30", to: "2026-12-04" }, // 5 days
        period_b: { from: "2026-12-05", to: "2026-12-05" }, // 1 day
      }),
    );

    expect(normRes.normalized_per_day).toBe(true);
    expect(normRes.period_a).toEqual({ from: "2026-11-30", to: "2026-12-04", days: 5 });
    expect(normRes.period_b).toEqual({ from: "2026-12-05", to: "2026-12-05", days: 1 });
    // Period A: 5000 / 5 = 1000/day; Period B: 1200 / 1 = 1200/day -> +200 (+20%)
    expect((normRes.totals_a as { cost: number; avg_cpc: number }).cost).toBe(1000);
    expect((normRes.totals_a as { avg_cpc: number }).avg_cpc).toBe(20); // rate stays 5000/250 = 20
    expect((normRes.totals_b as { cost: number }).cost).toBe(1200);
    expect((normRes.total_delta as { cost: { diff: number; pct_change: number } }).cost).toEqual({
      diff: 200,
      pct_change: 20,
    });

    // When normalize_daily is explicitly false, raw totals are compared
    pollReportMock
      .mockResolvedValueOnce({ ok: true, status: 200, tsv: "", rows: periodARows, report_name: "a2", attempts: 1, total_wait_ms: 5 })
      .mockResolvedValueOnce({ ok: true, status: 200, tsv: "", rows: periodBRows, report_name: "b2", attempts: 1, total_wait_ms: 5 });

    const rawRes = parseText(
      await runDirectComparePeriods({
        dimension: "campaign",
        preset_window: "custom",
        period_a: { from: "2026-11-30", to: "2026-12-04" },
        period_b: { from: "2026-12-05", to: "2026-12-05" },
        normalize_daily: false,
      }),
    );

    expect(rawRes.normalized_per_day).toBe(false);
    expect((rawRes.totals_a as { cost: number }).cost).toBe(5000);
    expect((rawRes.total_delta as { cost: { diff: number; pct_change: number } }).cost).toEqual({
      diff: -3800,
      pct_change: -76,
    });
  });

  it("passes through pending: true without isError when either period report is still building", async () => {
    pollReportMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [],
        report_name: "cmp-ready",
        attempts: 1,
        total_wait_ms: 10,
      })
      .mockResolvedValueOnce({
        ok: false,
        pending: true,
        status: 202,
        report_name: "cmp-building-b",
        retry_after_ms: 12_000,
        attempts: 3,
        total_wait_ms: 30_000,
      });

    const raw = await runDirectComparePeriods({
      dimension: "device",
      preset_window: "yesterday_vs_prev_7_avg",
    });

    expect((raw as { isError?: boolean }).isError).toBeUndefined();
    const res = parseText(raw);
    expect(res).toMatchObject({
      ok: false,
      pending: true,
      dimension: "device",
      retry_after_ms: 12_000,
      pending_reports: [
        {
          period: "period_b",
          report_name: "cmp-building-b",
          retry_after_ms: 12_000,
        },
      ],
    });
  });

  it("validates custom date ranges and logs diagnostics to stderr without console.log", async () => {
    // Missing period_a / period_b when preset_window = 'custom'
    await expect(
      runDirectComparePeriods({
        preset_window: "custom",
      }),
    ).rejects.toThrow();

    // Invalid calendar date (Feb 30)
    expect(() =>
      DirectComparePeriodsInputSchema.parse({
        preset_window: "custom",
        period_a: { from: "2026-02-30", to: "2026-03-01" },
        period_b: { from: "2026-03-02", to: "2026-03-03" },
      }),
    ).toThrow();

    // Reversed range (from > to)
    expect(() =>
      DirectComparePeriodsInputSchema.parse({
        preset_window: "custom",
        period_a: { from: "2026-03-10", to: "2026-03-01" },
        period_b: { from: "2026-03-11", to: "2026-03-15" },
      }),
    ).toThrow();

    expect(pollReportMock).not.toHaveBeenCalled();

    // Verify stderr logger and zero console.log
    process.env.LOG_LEVEL = "debug";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    pollReportMock
      .mockResolvedValueOnce({ ok: true, status: 200, tsv: "", rows: [], report_name: "a", attempts: 1, total_wait_ms: 1 })
      .mockResolvedValueOnce({ ok: true, status: 200, tsv: "", rows: [], report_name: "b", attempts: 1, total_wait_ms: 1 });

    await runDirectComparePeriods({ dimension: "placement", preset_window: "last_7_vs_prev_7" });

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalled();
    expect(stderrSpy.mock.calls.some((c) => String(c[0]).includes("[direct-compare-periods]"))).toBe(true);
  });
});
