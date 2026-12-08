import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportPollingOpts, ReportPollingResult } from "../src/lib/api/reports-polling.js";

const pollReportMock = vi.fn<(opts: ReportPollingOpts) => Promise<ReportPollingResult>>();

vi.mock("../src/lib/api/reports-polling.js", () => ({
  pollReport: pollReportMock,
}));

const {
  buildStableReportName,
  runDirectReport,
  parseNumber,
  parseGoalMetrics,
  aggregateReportRows,
} = await import("../src/lib/direct-reports.js");

const originalLogLevel = process.env.LOG_LEVEL;
const originalDebug = process.env.DEBUG;

beforeEach(() => {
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

describe("buildStableReportName", () => {
  const baseParams = {
    ReportType: "CAMPAIGN_PERFORMANCE_REPORT",
    DateRangeType: "LAST_7_DAYS",
    FieldNames: ["CampaignId", "Impressions", "Clicks", "Cost", "Conversions"],
    SelectionCriteria: { Filter: [{ Field: "CampaignId", Operator: "IN", Values: ["101"] }] },
    Goals: [12345],
    AttributionModels: ["LSC"],
  };

  it("produces deterministic prefix-hash16 and responds to Goals and AttributionModels", () => {
    const now = new Date("2026-10-22T10:15:00Z"); // 13:15 MSK
    const name = buildStableReportName("analyst", baseParams, undefined, now);
    expect(name).toMatch(/^analyst-[0-9a-f]{16}$/);

    // Same Moscow day (20:59 UTC = 23:59 MSK) -> same hash
    expect(buildStableReportName("analyst", { ...baseParams }, undefined, new Date("2026-10-22T20:59:00Z"))).toBe(name);

    // Next Moscow day (21:00 UTC = 00:00 MSK) -> fresh hash
    expect(buildStableReportName("analyst", baseParams, undefined, new Date("2026-10-22T21:00:00Z"))).not.toBe(name);

    // Sensitive to Goals, AttributionModels, and clientLogin
    expect(buildStableReportName("analyst", { ...baseParams, Goals: [12345, 67890] }, undefined, now)).not.toBe(name);
    expect(
      buildStableReportName("analyst", { ...baseParams, AttributionModels: ["FC"] }, undefined, now),
    ).not.toBe(name);
    expect(buildStableReportName("analyst", baseParams, "agency-sub", now)).not.toBe(name);
  });

  it("uses Moscow hour buckets when DateRangeType is TODAY", () => {
    const todayParams = { ...baseParams, DateRangeType: "TODAY" };
    const t1 = new Date("2026-10-22T10:05:00Z"); // 13:05 MSK
    const t2 = new Date("2026-10-22T10:55:00Z"); // 13:55 MSK (same hour)
    const t3 = new Date("2026-10-22T11:05:00Z"); // 14:05 MSK (next hour)

    const n1 = buildStableReportName("today", todayParams, undefined, t1);
    expect(buildStableReportName("today", todayParams, undefined, t2)).toBe(n1);
    expect(buildStableReportName("today", todayParams, undefined, t3)).not.toBe(n1);
  });
});

describe("runDirectReport", () => {
  it("builds Reports v5 body with SelectionCriteria dates, merged filters, Goals, AttributionModels, and returns rows on success", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "CampaignId\tClicks\n111\t12\n",
      rows: [{ CampaignId: "111", Clicks: "12" }],
      report_name: "camp-abc",
      attempts: 2,
      total_wait_ms: 150,
    });

    const inputSelectionCriteria = {
      Filter: [{ Field: "Clicks", Operator: "GREATER_THAN", Values: ["0"] }],
    };

    const res = await runDirectReport({
      report_type: "CAMPAIGN_PERFORMANCE_REPORT",
      date_range_type: "CUSTOM_DATE",
      date_from: "2026-10-01",
      date_to: "2026-10-07",
      field_names: ["CampaignId", "Clicks", "Conversions"],
      campaign_ids: [111, 222],
      selection_criteria: inputSelectionCriteria,
      goals: [9001],
      attribution_models: ["LSC"],
      report_prefix: "camp",
      account: "main",
      client_login: "sub-client",
    });

    expect(res).toEqual({
      ok: true,
      rows: [{ CampaignId: "111", Clicks: "12" }],
      tsv: "CampaignId\tClicks\n111\t12\n",
      report_name: "camp-abc",
      attempts: 2,
      total_wait_ms: 150,
    });

    expect(pollReportMock).toHaveBeenCalledTimes(1);
    const call = pollReportMock.mock.calls[0]![0];
    expect(call.accountLabel).toBe("main");
    expect(call.clientLogin).toBe("sub-client");

    const params = call.body.params as Record<string, unknown>;
    expect(params.DateFrom).toBeUndefined();
    expect(params.DateTo).toBeUndefined();
    expect(params.Goals).toEqual([9001]);
    expect(params.AttributionModels).toEqual(["LSC"]);
    expect(params.IncludeVAT).toBe("YES");
    expect(params.ReportName).toMatch(/^camp-[0-9a-f]{16}$/);
    expect(params.SelectionCriteria).toEqual({
      DateFrom: "2026-10-01",
      DateTo: "2026-10-07",
      Filter: [
        { Field: "Clicks", Operator: "GREATER_THAN", Values: ["0"] },
        { Field: "CampaignId", Operator: "IN", Values: ["111", "222"] },
      ],
    });
    // Caller's input Filter array was not mutated
    expect(inputSelectionCriteria.Filter).toHaveLength(1);
  });

  it("preserves pending: true without treating it as empty rows", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: false,
      pending: true,
      status: 201,
      retry_after_ms: 12_000,
      report_name: "report-pending123",
      attempts: 4,
      total_wait_ms: 45_000,
    });

    const res = await runDirectReport({
      report_type: "SEARCH_QUERY_PERFORMANCE_REPORT",
      date_range_type: "LAST_7_DAYS",
      field_names: ["Query", "Clicks"],
      report_name: "report-pending123",
    });

    expect(res).toEqual({
      ok: false,
      pending: true,
      retry_after_ms: 12_000,
      report_name: "report-pending123",
      attempts: 4,
      total_wait_ms: 45_000,
      message: "Report is still being built. Repeat the call with the same report_name after retry_after_ms.",
    });
    expect("rows" in res).toBe(false);
  });

  it("preserves hard failure status and Direct error_code", async () => {
    const directErr = { error: { error_code: 8000, error_string: "Invalid field", error_detail: "Bad field" } };
    pollReportMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      error_code: 8000,
      error: directErr,
      attempts: 1,
      total_wait_ms: 85,
    });

    const res = await runDirectReport({
      report_type: "CUSTOM_REPORT",
      date_range_type: "YESTERDAY",
      field_names: ["BadField"],
    });

    expect(res.ok).toBe(false);
    if (!res.ok && !res.pending) {
      expect(res.status).toBe(400);
      expect(res.error_code).toBe(8000);
      expect(res.error).toEqual(directErr);
      expect(res.report_name).toMatch(/^report-[0-9a-f]{16}$/);
      expect(res.attempts).toBe(1);
      expect(res.total_wait_ms).toBe(85);
    } else {
      throw new Error("Expected hard failure result");
    }
    expect("rows" in res).toBe(false);
  });

  it("rejects CUSTOM_DATE without date_from/date_to before polling", async () => {
    const res = await runDirectReport({
      report_type: "CUSTOM_REPORT",
      date_range_type: "CUSTOM_DATE",
      field_names: ["Date", "Clicks"],
    });

    expect(pollReportMock).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      ok: false,
      pending: false,
      status: 400,
    });
  });
});

describe("parseNumber & parseGoalMetrics", () => {
  it("parses empty and '--' placeholders as 0", () => {
    expect(parseNumber(undefined)).toBe(0);
    expect(parseNumber("")).toBe(0);
    expect(parseNumber("  --  ")).toBe(0);
    expect(parseNumber("not-a-num")).toBe(0);
    expect(parseNumber("42.5")).toBe(42.5);
  });

  it("extracts goal metrics across _<goalId>_<model>, _<goalId>, and base columns", () => {
    expect(
      parseGoalMetrics(
        {
          Conversions_12345_LSC: "4",
          Revenue_12345_LSC: "12000000",
          Conversions_67890_LSC: "--",
          Revenue_67890_LSC: "--",
        },
        [12345, 67890],
      ),
    ).toEqual({
      conversions: 4,
      revenue: 12_000_000,
      by_goal: {
        "12345": { conversions: 4, revenue: 12_000_000 },
        "67890": { conversions: 0, revenue: 0 },
      },
    });

    expect(
      parseGoalMetrics(
        {
          Conversions_12345: "3",
          Revenue_12345: "5000000",
        },
        [12345],
      ),
    ).toEqual({
      conversions: 3,
      revenue: 5_000_000,
      by_goal: {
        "12345": { conversions: 3, revenue: 5_000_000 },
      },
    });

    expect(parseGoalMetrics({ Conversions: "7", Revenue: "9000000" })).toEqual({
      conversions: 7,
      revenue: 9_000_000,
      by_goal: {},
    });
  });
});

describe("aggregateReportRows", () => {
  it("computes impression-weighted AvgImpressionPosition, click-weighted AvgClickPosition, and micros-to-currency conversion", () => {
    const rows = [
      {
        CampaignId: "10",
        CampaignName: "Brand",
        Impressions: "100",
        Clicks: "10",
        Cost: "1500000", // 1.50
        AvgImpressionPosition: "1.0",
        AvgClickPosition: "1.0",
        Conversions_12345_LSC: "2",
        Revenue_12345_LSC: "4000000", // 4.00
      },
      {
        CampaignId: "10",
        CampaignName: "Brand",
        Impressions: "300",
        Clicks: "30",
        Cost: "4500000", // 4.50
        AvgImpressionPosition: "3.0",
        AvgClickPosition: "2.0",
        Conversions_12345_LSC: "1",
        Revenue_12345_LSC: "2000000", // 2.00
      },
      {
        CampaignId: "10",
        CampaignName: "Brand",
        Impressions: "50",
        Clicks: "0",
        Cost: "0",
        AvgImpressionPosition: "--",
        AvgClickPosition: "--",
        Conversions_12345_LSC: "--",
        Revenue_12345_LSC: "--",
      },
    ];

    const res = aggregateReportRows(rows, {
      group_by: ["CampaignId", "CampaignName"],
      goals: [12345],
    });

    expect(res.total_rows).toBe(1);
    expect(res.returned_rows).toBe(1);
    expect(res.truncated_count).toBe(0);

    const row = res.rows[0]!;
    expect(row.CampaignId).toBe("10");
    expect(row.CampaignName).toBe("Brand");
    expect(row.impressions).toBe(450);
    expect(row.clicks).toBe(40);
    expect(row.cost).toBe(6);
    expect(row.conversions).toBe(3);
    expect(row.revenue).toBe(6);
    // Weighted by impressions with position: (1.0*100 + 3.0*300) / 400 = 2.5
    expect(row.avg_impression_position).toBe(2.5);
    // Weighted by clicks with position: (1.0*10 + 2.0*30) / 40 = 1.75
    expect(row.avg_click_position).toBe(1.75);
    expect(row.ctr).toBeCloseTo((40 / 450) * 100, 3);
    expect(row.avg_cpc).toBe(0.15);
    expect(row.conversion_rate).toBe(7.5);
    expect(row.cpa).toBe(2);
    expect(row.by_goal).toEqual({
      "12345": { conversions: 3, revenue: 6 },
    });

    // currency_units: false keeps raw micros
    const rawRes = aggregateReportRows(rows, {
      group_by: ["CampaignId"],
      goals: [12345],
      currency_units: false,
    });
    expect(rawRes.rows[0]!.cost).toBe(6_000_000);
    expect(rawRes.rows[0]!.revenue).toBe(6_000_000);
    expect(rawRes.rows[0]!.by_goal["12345"]).toEqual({ conversions: 3, revenue: 6_000_000 });
  });

  it("applies zero_conversions_only + min_cost filters, computes summary over full filtered set, and slices to top_n", () => {
    const rows = [
      { Query: "waste big", CampaignId: "1", Impressions: "500", Clicks: "50", Cost: "300000000", Conversions: "0" }, // 300
      { Query: "waste mid", CampaignId: "1", Impressions: "400", Clicks: "40", Cost: "200000000", Conversions: "0" }, // 200
      { Query: "waste low", CampaignId: "1", Impressions: "200", Clicks: "20", Cost: "100000000", Conversions: "0" }, // 100
      { Query: "cheap waste", CampaignId: "1", Impressions: "50", Clicks: "5", Cost: "10000000", Conversions: "0" }, // 10 (< min_cost 50)
      { Query: "converting", CampaignId: "1", Impressions: "600", Clicks: "60", Cost: "500000000", Conversions: "4" }, // 500 (has conversions)
    ];

    const res = aggregateReportRows(rows, {
      group_by: ["Query", "CampaignId"],
      filters: { zero_conversions_only: true, min_cost: 50 },
      sort_by: "cost",
      top_n: 2,
    });

    // Filtered set has 3 queries: 300 + 200 + 100 = 600 cost, 1100 imp, 110 clicks, 0 conversions
    expect(res.total_rows).toBe(3);
    expect(res.returned_rows).toBe(2);
    expect(res.truncated_count).toBe(1);

    expect(res.rows.map((r) => r.Query)).toEqual(["waste big", "waste mid"]);
    expect(res.rows[0]!.cpa).toBeNull();

    // Summary reflects ALL 3 matching rows before top_n slicing
    expect(res.summary.impressions).toBe(1100);
    expect(res.summary.clicks).toBe(110);
    expect(res.summary.cost).toBe(600);
    expect(res.summary.conversions).toBe(0);
    expect(res.summary.cpa).toBeNull();
  });

  it("supports date asc default sort, min_position filter, and unbounded top_n=0", () => {
    const rows = [
      { Date: "2026-10-03", Impressions: "100", Clicks: "5", Cost: "5000000", AvgImpressionPosition: "4.5" },
      { Date: "2026-10-01", Impressions: "100", Clicks: "10", Cost: "10000000", AvgImpressionPosition: "2.0" },
      { Date: "2026-10-02", Impressions: "100", Clicks: "8", Cost: "8000000", AvgImpressionPosition: "3.5" },
    ];

    const res = aggregateReportRows(rows, {
      group_by: ["Date"],
      filters: { min_position: 3.0 },
      sort_by: "date",
      top_n: 0,
    });

    expect(res.total_rows).toBe(2);
    expect(res.returned_rows).toBe(2);
    expect(res.truncated_count).toBe(0);
    expect(res.rows.map((r) => r.Date)).toEqual(["2026-10-02", "2026-10-03"]);
  });

  it("writes level-gated [direct-reports] diagnostics to stderr without leaking raw TSV or queries", async () => {
    process.env.LOG_LEVEL = "debug";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "Query\tClicks\nsecret query\t5\n",
      rows: [{ Query: "secret query", Clicks: "5" }],
      report_name: "diag-test",
      attempts: 1,
      total_wait_ms: 20,
    });

    const report = await runDirectReport({
      report_type: "SEARCH_QUERY_PERFORMANCE_REPORT",
      date_range_type: "YESTERDAY",
      field_names: ["Query", "Clicks"],
      report_name: "diag-test",
    });

    if (report.ok) {
      aggregateReportRows(report.rows, { group_by: ["Query"] });
    }

    const logged = stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(logged).toContain("[direct-reports]");
    expect(logged).not.toContain("secret query");
  });
});
