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

const { DIRECT_ANALYTICS_PRESETS, runDirectAnalytics } = await import("../src/tools/direct-analytics.js");
const { runDirectWasteAudit } = await import("../src/tools/direct-waste-audit.js");

const originalLogLevel = process.env.LOG_LEVEL;
const originalDebug = process.env.DEBUG;

function parseMcpText(res: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

function getSentParams(callIndex = 0): Record<string, unknown> {
  return (pollReportMock.mock.calls[callIndex]![0].body as { params: Record<string, unknown> }).params;
}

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

describe("runDirectAnalytics", () => {
  it("exports all 11 presets in DIRECT_ANALYTICS_PRESETS", () => {
    expect(Object.keys(DIRECT_ANALYTICS_PRESETS)).toEqual([
      "campaigns",
      "keywords",
      "search_queries",
      "goals",
      "slots_devices",
      "placements",
      "geo",
      "demographics",
      "day_of_week",
      "ads",
      "executive_summary",
    ]);
  });

  it("campaigns preset aggregates by CampaignId+CampaignName, converts micros, and truncates via top_n", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          CampaignId: "101",
          CampaignName: "Search Brand",
          Impressions: "1000",
          Clicks: "100",
          Cost: "500000000", // 500.00
          Conversions: "10",
          AvgImpressionPosition: "1.5",
          AvgClickPosition: "1.2",
        },
        {
          CampaignId: "102",
          CampaignName: "Search Non-Brand",
          Impressions: "2000",
          Clicks: "80",
          Cost: "800000000", // 800.00
          Conversions: "4",
          AvgImpressionPosition: "3.0",
          AvgClickPosition: "2.5",
        },
      ],
      report_name: "analytics-campaigns-1",
      attempts: 1,
      total_wait_ms: 15,
    });

    const res = await runDirectAnalytics({
      preset: "campaigns",
      date_range_type: "LAST_7_DAYS",
      top_n: 1,
    });

    expect(res.isError).toBeUndefined();
    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("CAMPAIGN_PERFORMANCE_REPORT");
    expect(sent.FieldNames).toEqual([
      "CampaignId",
      "CampaignName",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
      "AvgImpressionPosition",
      "AvgClickPosition",
    ]);

    const body = parseMcpText(res);
    expect(body.ok).toBe(true);
    expect(body.preset).toBe("campaigns");
    expect(body.total_rows).toBe(2);
    expect(body.returned_rows).toBe(1);
    expect(body.truncated_count).toBe(1);
    expect((body.summary as Record<string, unknown>).cost).toBe(1300);
    expect((body.rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      CampaignId: "102",
      CampaignName: "Search Non-Brand",
      cost: 800,
      conversions: 4,
      cpa: 200,
    });
  });

  it("keywords preset uses CRITERIA_PERFORMANCE_REPORT and expected fields", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          CampaignId: "1",
          CampaignName: "C1",
          AdGroupId: "10",
          CriterionId: "555",
          Criterion: "купить окна",
          Impressions: "400",
          Clicks: "20",
          Cost: "200000000",
          Conversions: "2",
          AvgImpressionPosition: "2.0",
        },
      ],
      report_name: "analytics-keywords-1",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = await runDirectAnalytics({ preset: "keywords" });
    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("CRITERIA_PERFORMANCE_REPORT");
    expect(sent.FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.keywords.field_names);

    const body = parseMcpText(res);
    expect(body.ok).toBe(true);
    expect((body.rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      CriterionId: "555",
      Criterion: "купить окна",
      cost: 200,
    });
  });

  it("search_queries preset uses SEARCH_QUERY_PERFORMANCE_REPORT and applies filters", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          Query: "окна бесплатно",
          CampaignId: "1",
          CampaignName: "C1",
          AdGroupId: "10",
          Impressions: "200",
          Clicks: "10",
          Cost: "150000000",
          Conversions: "0",
          AvgImpressionPosition: "2.1",
        },
        {
          Query: "окна заказать",
          CampaignId: "1",
          CampaignName: "C1",
          AdGroupId: "11",
          Impressions: "300",
          Clicks: "25",
          Cost: "300000000",
          Conversions: "3",
          AvgImpressionPosition: "1.4",
        },
      ],
      report_name: "analytics-sq-1",
      attempts: 1,
      total_wait_ms: 12,
    });

    const res = await runDirectAnalytics({
      preset: "search_queries",
      filters: { zero_conversions_only: true, min_cost: 100 },
    });

    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("SEARCH_QUERY_PERFORMANCE_REPORT");
    expect(sent.FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.search_queries.field_names);

    const body = parseMcpText(res);
    expect(body.total_rows).toBe(1);
    expect((body.rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      Query: "окна бесплатно",
      cost: 150,
      conversions: 0,
    });
  });

  it("goals preset forwards Goals and AttributionModels and breaks down by_goal in summary and rows, warning if omitted", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          CampaignId: "10",
          CampaignName: "LeadGen",
          Impressions: "500",
          Clicks: "50",
          Cost: "1000000000", // 1000
          Conversions_901_LSC: "5",
          Revenue_901_LSC: "5000000000", // 5000
          Conversions_902_LSC: "2",
          Revenue_902_LSC: "1000000000", // 1000
        },
      ],
      report_name: "analytics-goals-1",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = await runDirectAnalytics({
      preset: "goals",
      goals: [901, 902],
      attribution_models: ["LSC"],
    });

    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("CAMPAIGN_PERFORMANCE_REPORT");
    expect(sent.Goals).toEqual([901, 902]);
    expect(sent.AttributionModels).toEqual(["LSC"]);
    expect(sent.FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.goals.field_names);

    const body = parseMcpText(res);
    expect(body.warnings).toBeUndefined();
    expect((body.summary as { by_goal: unknown }).by_goal).toEqual({
      "901": { conversions: 5, revenue: 5000 },
      "902": { conversions: 2, revenue: 1000 },
    });
    expect((body.rows as Array<{ by_goal: unknown }>)[0]!.by_goal).toEqual({
      "901": { conversions: 5, revenue: 5000 },
      "902": { conversions: 2, revenue: 1000 },
    });

    // When goals is omitted, emits a warning
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [],
      report_name: "analytics-goals-2",
      attempts: 1,
      total_wait_ms: 5,
    });
    const noGoalsRes = await runDirectAnalytics({ preset: "goals" });
    const noGoalsBody = parseMcpText(noGoalsRes);
    expect(Array.isArray(noGoalsBody.warnings)).toBe(true);
    expect((noGoalsBody.warnings as string[]).length).toBeGreaterThan(0);
  });

  it("slots_devices preset uses CUSTOM_REPORT and computes premium_share_pct in summary across all filtered rows", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          Slot: "PREMIUMBLOCK",
          Device: "DESKTOP",
          Impressions: "600",
          Clicks: "60",
          Cost: "600000000",
          Conversions: "6",
          AvgImpressionPosition: "1.2",
        },
        {
          Slot: "PREMIUMBLOCK",
          Device: "MOBILE",
          Impressions: "150",
          Clicks: "15",
          Cost: "150000000",
          Conversions: "1",
          AvgImpressionPosition: "1.8",
        },
        {
          Slot: "OTHER",
          Device: "DESKTOP",
          Impressions: "250",
          Clicks: "10",
          Cost: "100000000",
          Conversions: "0",
          AvgImpressionPosition: "5.0",
        },
      ],
      report_name: "analytics-slots-1",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = await runDirectAnalytics({
      preset: "slots_devices",
      top_n: 1,
    });

    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("CUSTOM_REPORT");
    expect(sent.FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.slots_devices.field_names);

    const body = parseMcpText(res);
    expect(body.returned_rows).toBe(1);
    expect(body.total_rows).toBe(3);
    expect(body.truncated_count).toBe(2);
    // (600 + 150) / 1000 * 100 = 75% even with top_n = 1
    expect((body.summary as { premium_share_pct: number }).premium_share_pct).toBe(75);
  });

  it("placements preset filters AdNetworkType=AD_NETWORK and merges campaign_ids", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          Placement: "avito.ru",
          CampaignId: "12",
          CampaignName: "RSYA",
          Impressions: "5000",
          Clicks: "50",
          Cost: "300000000",
          Conversions: "1",
        },
      ],
      report_name: "analytics-placements-1",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = await runDirectAnalytics({
      preset: "placements",
      campaign_ids: [12, 13],
    });

    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("CUSTOM_REPORT");
    expect(sent.FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.placements.field_names);
    expect(sent.SelectionCriteria).toEqual({
      Filter: [
        { Field: "AdNetworkType", Operator: "EQUALS", Values: ["AD_NETWORK"] },
        { Field: "CampaignId", Operator: "IN", Values: ["12", "13"] },
      ],
    });

    const body = parseMcpText(res);
    expect((body.rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      Placement: "avito.ru",
      cost: 300,
    });
  });

  it("geo and demographics presets map to CUSTOM_REPORT with expected dimensions", async () => {
    pollReportMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            LocationOfPresenceName: "Москва",
            Impressions: "1000",
            Clicks: "50",
            Cost: "400000000",
            Conversions: "5",
            AvgImpressionPosition: "2.0",
          },
        ],
        report_name: "analytics-geo-1",
        attempts: 1,
        total_wait_ms: 8,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            Gender: "FEMALE",
            Age: "AGE_25_34",
            Impressions: "800",
            Clicks: "40",
            Cost: "250000000",
            Conversions: "4",
          },
        ],
        report_name: "analytics-demo-1",
        attempts: 1,
        total_wait_ms: 8,
      });

    const geoRes = await runDirectAnalytics({ preset: "geo" });
    expect(getSentParams(0).ReportType).toBe("CUSTOM_REPORT");
    expect(getSentParams(0).FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.geo.field_names);
    expect((parseMcpText(geoRes).rows as Array<Record<string, unknown>>)[0]!.LocationOfPresenceName).toBe("Москва");

    const demoRes = await runDirectAnalytics({ preset: "demographics" });
    expect(getSentParams(1).ReportType).toBe("CUSTOM_REPORT");
    expect(getSentParams(1).FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.demographics.field_names);
    expect((parseMcpText(demoRes).rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      Gender: "FEMALE",
      Age: "AGE_25_34",
      cost: 250,
    });
  });

  it("day_of_week preset groups Mon..Sun and computes average per weekday occurrence", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        // 2026-10-05 is Monday (two rows on same Monday -> still 1 occurrence)
        { Date: "2026-10-05", Impressions: "400", Clicks: "20", Cost: "100000000", Conversions: "1", AvgImpressionPosition: "2.0" },
        { Date: "2026-10-05", Impressions: "600", Clicks: "30", Cost: "200000000", Conversions: "2", AvgImpressionPosition: "3.0" },
        // 2026-10-12 is Monday (2nd occurrence)
        { Date: "2026-10-12", Impressions: "1000", Clicks: "50", Cost: "300000000", Conversions: "3", AvgImpressionPosition: "2.0" },
        // 2026-10-04 is Sunday (1 occurrence)
        { Date: "2026-10-04", Impressions: "500", Clicks: "25", Cost: "100000000", Conversions: "1", AvgImpressionPosition: "1.5" },
      ],
      report_name: "analytics-dow-1",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = await runDirectAnalytics({ preset: "day_of_week" });
    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("CAMPAIGN_PERFORMANCE_REPORT");
    expect(sent.FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.day_of_week.field_names);

    const body = parseMcpText(res);
    const rows = body.rows as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.weekday)).toEqual(["Mon", "Sun"]);

    expect(rows[0]).toMatchObject({
      weekday: "Mon",
      occurrences: 2,
      impressions: 2000,
      clicks: 100,
      cost: 600,
      conversions: 6,
      avg_per_occurrence: {
        impressions: 1000,
        clicks: 50,
        cost: 300,
        conversions: 3,
        revenue: 0,
      },
    });
    expect(rows[1]).toMatchObject({
      weekday: "Sun",
      occurrences: 1,
      cost: 100,
      avg_per_occurrence: { cost: 100 },
    });
    expect((body.summary as { cost: number }).cost).toBe(700);
  });

  it("ads preset uses AD_PERFORMANCE_REPORT and preserves 19-digit combinatorial AdId as string", async () => {
    const bigAdId = "1914841739704982433";
    pollReportMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      tsv: "",
      rows: [
        {
          AdId: bigAdId,
          CampaignId: "55",
          CampaignName: "Combo",
          AdGroupId: "77",
          Impressions: "900",
          Clicks: "45",
          Cost: "450000000",
          Conversions: "3",
          AvgImpressionPosition: "1.7",
        },
      ],
      report_name: "analytics-ads-1",
      attempts: 1,
      total_wait_ms: 10,
    });

    const res = await runDirectAnalytics({ preset: "ads" });
    const sent = getSentParams(0);
    expect(sent.ReportType).toBe("AD_PERFORMANCE_REPORT");
    expect(sent.FieldNames).toEqual(DIRECT_ANALYTICS_PRESETS.ads.field_names);

    const body = parseMcpText(res);
    const row = (body.rows as Array<Record<string, unknown>>)[0]!;
    expect(typeof row.AdId).toBe("string");
    expect(row.AdId).toBe(bigAdId);
  });

  it("executive_summary runs campaigns + daily trend and returns expected summary, top_campaigns, daily_trend, and by_goal", async () => {
    pollReportMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            CampaignId: "1",
            CampaignName: "Main",
            Impressions: "1000",
            Clicks: "100",
            Cost: "1000000000",
            Conversions_777_LSC: "10",
            Revenue_777_LSC: "4000000000",
            AvgImpressionPosition: "1.5",
            AvgClickPosition: "1.2",
          },
        ],
        report_name: "exec-c-1",
        attempts: 1,
        total_wait_ms: 10,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            Date: "2026-10-02",
            Impressions: "600",
            Clicks: "60",
            Cost: "600000000",
            Conversions_777_LSC: "6",
            Revenue_777_LSC: "2400000000",
            AvgImpressionPosition: "1.4",
          },
          {
            Date: "2026-10-01",
            Impressions: "400",
            Clicks: "40",
            Cost: "400000000",
            Conversions_777_LSC: "4",
            Revenue_777_LSC: "1600000000",
            AvgImpressionPosition: "1.6",
          },
        ],
        report_name: "exec-d-1",
        attempts: 1,
        total_wait_ms: 12,
      });

    const res = await runDirectAnalytics({
      preset: "executive_summary",
      date_range_type: "CUSTOM_DATE",
      date_from: "2026-10-01",
      date_to: "2026-10-02",
      goals: [777],
      attribution_models: ["LSC"],
    });

    expect(pollReportMock).toHaveBeenCalledTimes(2);
    const body = parseMcpText(res);
    expect(body.ok).toBe(true);
    expect(body.preset).toBe("executive_summary");
    expect(body.period).toEqual({
      date_range_type: "CUSTOM_DATE",
      date_from: "2026-10-01",
      date_to: "2026-10-02",
    });
    expect((body.summary as { cost: number }).cost).toBe(1000);
    expect((body.top_campaigns as Array<Record<string, unknown>>)).toHaveLength(1);
    expect((body.daily_trend as Array<{ Date: string }>).map((d) => d.Date)).toEqual([
      "2026-10-01",
      "2026-10-02",
    ]);
    expect(body.by_goal).toEqual({
      "777": { conversions: 10, revenue: 4000 },
    });
  });

  it("preserves pending: true without empty rows on standard and executive_summary presets, and marks hard errors", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: false,
      pending: true,
      status: 202,
      retry_after_ms: 15_000,
      report_name: "analytics-pending-1",
      attempts: 3,
      total_wait_ms: 30_000,
    });

    const pendingRes = await runDirectAnalytics({
      preset: "search_queries",
      report_name: "analytics-pending-1",
    });
    expect(pendingRes.isError).toBeUndefined();
    const pendingBody = parseMcpText(pendingRes);
    expect(pendingBody).toMatchObject({
      ok: false,
      pending: true,
      preset: "search_queries",
      report_name: "analytics-pending-1",
      retry_after_ms: 15_000,
    });
    expect("rows" in pendingBody).toBe(false);

    // executive_summary pending when daily report is pending
    pollReportMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [],
        report_name: "exec-c-ok",
        attempts: 1,
        total_wait_ms: 5,
      })
      .mockResolvedValueOnce({
        ok: false,
        pending: true,
        status: 201,
        retry_after_ms: 10_000,
        report_name: "exec-d-pend",
        attempts: 2,
        total_wait_ms: 20_000,
      });

    const execPending = await runDirectAnalytics({ preset: "executive_summary" });
    expect(execPending.isError).toBeUndefined();
    const execPendingBody = parseMcpText(execPending);
    expect(execPendingBody.pending).toBe(true);
    expect("top_campaigns" in execPendingBody).toBe(false);
    expect("daily_trend" in execPendingBody).toBe(false);

    // Hard error
    pollReportMock.mockResolvedValueOnce({
      ok: false,
      pending: false,
      status: 400,
      error_code: 8000,
      error: { error: { error_code: 8000 } },
      report_name: "analytics-err-1",
      attempts: 1,
      total_wait_ms: 5,
    });
    const errRes = await runDirectAnalytics({ preset: "geo" });
    expect(errRes.isError).toBe(true);
    expect(parseMcpText(errRes)).toMatchObject({
      ok: false,
      pending: false,
      status: 400,
      error_code: 8000,
    });

    // CUSTOM_DATE missing dates
    const badDateRes = await runDirectAnalytics({
      preset: "campaigns",
      date_range_type: "CUSTOM_DATE",
    });
    expect(badDateRes.isError).toBe(true);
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
      report_name: "analytics-log-test",
      attempts: 1,
      total_wait_ms: 5,
    });

    await runDirectAnalytics({ preset: "campaigns", report_name: "analytics-log-test" });

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(stderrSpy.mock.calls.some(([chunk]) => String(chunk).includes("[direct-analytics]"))).toBe(true);
  });
});

describe("runDirectWasteAudit", () => {
  it("aggregates all 4 leakage buckets, ExcludedSites 1000-cap capacity, and RARELY_SERVED ad groups", async () => {
    pollReportMock
      // 1. SEARCH_QUERY_PERFORMANCE_REPORT
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            Query: "скачать бесплатно",
            CampaignId: "100",
            CampaignName: "Search",
            AdGroupId: "10",
            Impressions: "500",
            Clicks: "12",
            Cost: "900000000", // 900
            Conversions: "0",
            AvgImpressionPosition: "2.2",
          },
          {
            // Below min_clicks (3) -> filtered out
            Query: "два клика",
            CampaignId: "100",
            CampaignName: "Search",
            AdGroupId: "10",
            Impressions: "100",
            Clicks: "2",
            Cost: "600000000",
            Conversions: "0",
            AvgImpressionPosition: "3.0",
          },
          {
            // Has conversions -> filtered out
            Query: "купить",
            CampaignId: "100",
            CampaignName: "Search",
            AdGroupId: "10",
            Impressions: "400",
            Clicks: "20",
            Cost: "1200000000",
            Conversions: "2",
            AvgImpressionPosition: "1.5",
          },
        ],
        report_name: "waste-queries-1",
        attempts: 1,
        total_wait_ms: 10,
      })
      // 2. CUSTOM_REPORT (placements AD_NETWORK)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            Placement: "com.game.trash",
            CampaignId: "200",
            CampaignName: "RSYA",
            Impressions: "10000",
            Clicks: "40",
            Cost: "1200000000", // 1200
            Conversions: "0",
          },
          {
            // Below min_waste_cost (500) -> filtered out
            Placement: "minor.site",
            CampaignId: "200",
            CampaignName: "RSYA",
            Impressions: "1000",
            Clicks: "5",
            Cost: "100000000", // 100
            Conversions: "0",
          },
        ],
        report_name: "waste-placements-1",
        attempts: 1,
        total_wait_ms: 10,
      })
      // 3. CRITERIA_PERFORMANCE_REPORT (keywords)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            CampaignId: "100",
            CampaignName: "Search",
            AdGroupId: "10",
            CriterionId: "301",
            Criterion: "общие фразы",
            Impressions: "800",
            Clicks: "15",
            Cost: "750000000", // 750
            Conversions: "0",
            AvgImpressionPosition: "2.8",
          },
        ],
        report_name: "waste-keywords-1",
        attempts: 1,
        total_wait_ms: 10,
      })
      // 4. CUSTOM_REPORT (segments Device, Gender, Age)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            Device: "MOBILE",
            Gender: "MALE",
            Age: "AGE_0_17",
            Impressions: "3000",
            Clicks: "30",
            Cost: "650000000", // 650
            Conversions: "0",
          },
        ],
        report_name: "waste-segments-1",
        attempts: 1,
        total_wait_ms: 10,
      });

    executeApiCallMock
      // campaigns.get with ExcludedSites
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Campaigns: [
              {
                Id: 100,
                Name: "Search",
                State: "ON",
                Status: "ACCEPTED",
                ExcludedSites: { Items: ["bad1.ru", "bad2.ru"] },
              },
              {
                Id: 200,
                Name: "RSYA",
                State: "ON",
                Status: "ACCEPTED",
                ExcludedSites: { Items: Array.from({ length: 950 }, (_, i) => `site-${i}.ru`) },
              },
            ],
          },
        },
      })
      // adgroups.get with RARELY_SERVED
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            AdGroups: [
              {
                Id: 501,
                Name: "Low Volume Group",
                CampaignId: 100,
                Status: "ACCEPTED",
                Type: "TEXT_AD_GROUP",
                ServingStatus: "RARELY_SERVED",
              },
            ],
          },
        },
      });

    const res = await runDirectWasteAudit({
      date_range_type: "LAST_30_DAYS",
      min_waste_cost: 500,
      min_clicks: 3,
      top_n: 20,
    });

    expect(res.isError).toBeUndefined();
    expect(pollReportMock).toHaveBeenCalledTimes(4);

    // Check report types & AdNetworkType filter on placements
    expect(getSentParams(0).ReportType).toBe("SEARCH_QUERY_PERFORMANCE_REPORT");
    expect(getSentParams(1).ReportType).toBe("CUSTOM_REPORT");
    expect(getSentParams(1).SelectionCriteria).toEqual({
      Filter: [{ Field: "AdNetworkType", Operator: "EQUALS", Values: ["AD_NETWORK"] }],
    });
    expect(getSentParams(2).ReportType).toBe("CRITERIA_PERFORMANCE_REPORT");
    expect(getSentParams(3).ReportType).toBe("CUSTOM_REPORT");
    expect(getSentParams(3).FieldNames).toEqual([
      "Device",
      "Gender",
      "Age",
      "Impressions",
      "Clicks",
      "Cost",
      "Conversions",
    ]);

    // Check campaigns & adgroups API calls
    expect(executeApiCallMock).toHaveBeenCalledTimes(2);
    expect(executeApiCallMock.mock.calls[0]![0].endpoint).toBe("/json/v5/campaigns");
    expect(executeApiCallMock.mock.calls[0]![0].body.params.FieldNames).toContain("ExcludedSites");
    expect(executeApiCallMock.mock.calls[1]![0].endpoint).toBe("/json/v5/adgroups");
    expect(executeApiCallMock.mock.calls[1]![0].body.params.SelectionCriteria).toEqual({
      CampaignIds: [100, 200],
      ServingStatuses: ["RARELY_SERVED"],
    });

    const body = parseMcpText(res);
    expect(body.ok).toBe(true);
    expect(body.partial).toBeUndefined();
    expect(body.estimated_waste_summary).toEqual({
      search_queries_cost: 900,
      placements_cost: 1200,
      keywords_cost: 750,
      segments_cost: 650,
    });

    expect((body.search_query_candidates as Array<Record<string, unknown>>)).toHaveLength(1);
    expect((body.search_query_candidates as Array<Record<string, unknown>>)[0]).toMatchObject({
      Query: "скачать бесплатно",
      cost: 900,
    });

    expect((body.placement_candidates as Array<Record<string, unknown>>)).toHaveLength(1);
    expect((body.placement_candidates as Array<Record<string, unknown>>)[0]).toMatchObject({
      Placement: "com.game.trash",
      CampaignId: "200",
      cost: 1200,
    });

    expect(body.campaign_excluded_sites_capacity).toEqual([
      {
        campaign_id: 100,
        campaign_name: "Search",
        state: "ON",
        status: "ACCEPTED",
        excluded_sites_count: 2,
        max_excluded_sites: 1000,
        remaining_capacity: 998,
      },
      {
        campaign_id: 200,
        campaign_name: "RSYA",
        state: "ON",
        status: "ACCEPTED",
        excluded_sites_count: 950,
        max_excluded_sites: 1000,
        remaining_capacity: 50,
      },
    ]);

    expect((body.keyword_candidates as Array<Record<string, unknown>>)[0]).toMatchObject({
      CriterionId: "301",
      Criterion: "общие фразы",
      cost: 750,
    });

    expect(body.rarely_served_groups).toEqual([
      {
        ad_group_id: 501,
        ad_group_name: "Low Volume Group",
        campaign_id: 100,
        status: "ACCEPTED",
        type: "TEXT_AD_GROUP",
        serving_status: "RARELY_SERVED",
      },
    ]);

    expect((body.segment_candidates as Array<Record<string, unknown>>)[0]).toMatchObject({
      Device: "MOBILE",
      Gender: "MALE",
      Age: "AGE_0_17",
      cost: 650,
    });

    expect(body.pending_reports).toEqual([]);
    expect(body.warnings).toEqual([]);
  });

  it("handles partial pending reports cleanly without collapsing pending buckets into zero waste", async () => {
    pollReportMock
      // search_queries pending
      .mockResolvedValueOnce({
        ok: false,
        pending: true,
        status: 201,
        retry_after_ms: 10_000,
        report_name: "waste-queries-pend",
        attempts: 2,
        total_wait_ms: 20_000,
      })
      // placements ok
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [
          {
            Placement: "spam.app",
            CampaignId: "100",
            CampaignName: "RSYA",
            Impressions: "2000",
            Clicks: "20",
            Cost: "700000000",
            Conversions: "0",
          },
        ],
        report_name: "waste-placements-ok",
        attempts: 1,
        total_wait_ms: 10,
      })
      // keywords ok (0 waste)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        tsv: "",
        rows: [],
        report_name: "waste-keywords-ok",
        attempts: 1,
        total_wait_ms: 8,
      })
      // segments pending
      .mockResolvedValueOnce({
        ok: false,
        pending: true,
        status: 202,
        retry_after_ms: 15_000,
        report_name: "waste-segments-pend",
        attempts: 3,
        total_wait_ms: 30_000,
      });

    executeApiCallMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 100, Name: "RSYA", ExcludedSites: null }] } },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { AdGroups: [] } },
      });

    const res = await runDirectWasteAudit({
      campaign_ids: [100],
      min_waste_cost: 500,
    });

    expect(res.isError).toBeUndefined();
    const body = parseMcpText(res);
    expect(body.ok).toBe(true);
    expect(body.partial).toBe(true);
    expect(body.estimated_waste_summary).toEqual({
      search_queries_cost: null,
      placements_cost: 700,
      keywords_cost: 0,
      segments_cost: null,
    });
    expect(body.search_query_candidates).toBeNull();
    expect(body.segment_candidates).toBeNull();
    expect((body.placement_candidates as Array<Record<string, unknown>>)).toHaveLength(1);
    expect(body.keyword_candidates).toEqual([]);
    expect(body.campaign_excluded_sites_capacity).toEqual([
      {
        campaign_id: 100,
        campaign_name: "RSYA",
        excluded_sites_count: 0,
        max_excluded_sites: 1000,
        remaining_capacity: 1000,
      },
    ]);
    expect(body.pending_reports).toEqual([
      {
        bucket: "search_queries",
        report_name: "waste-queries-pend",
        retry_after_ms: 10_000,
        attempts: 2,
        total_wait_ms: 20_000,
        message: "Report is still being built. Repeat the call with the same report_name after retry_after_ms.",
      },
      {
        bucket: "segments",
        report_name: "waste-segments-pend",
        retry_after_ms: 15_000,
        attempts: 3,
        total_wait_ms: 30_000,
        message: "Report is still being built. Repeat the call with the same report_name after retry_after_ms.",
      },
    ]);
    expect((body.warnings as string[]).length).toBe(2);
  });

  it("writes diagnostics to stderr without calling console.log", async () => {
    process.env.LOG_LEVEL = "debug";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    pollReportMock.mockResolvedValue({
      ok: true,
      status: 200,
      tsv: "",
      rows: [],
      report_name: "waste-ok",
      attempts: 1,
      total_wait_ms: 5,
    });
    executeApiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, data: { result: { Campaigns: [] } } });

    await runDirectWasteAudit({});

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(stderrSpy.mock.calls.some(([chunk]) => String(chunk).includes("[direct-waste-audit]"))).toBe(true);
  });
});
