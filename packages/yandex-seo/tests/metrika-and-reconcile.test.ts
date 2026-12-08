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

const { runMetrikaListGoals, MetrikaListGoalsInputSchema } = await import(
  "../src/tools/metrika-list-goals.js"
);
const { runMetrikaDirectReport, MetrikaDirectReportInputSchema } = await import(
  "../src/tools/metrika-direct-report.js"
);
const { runDirectMetrikaReconcile, DirectMetrikaReconcileInputSchema } = await import(
  "../src/tools/direct-metrika-reconcile.js"
);

const originalLogLevel = process.env.LOG_LEVEL;
const originalDebug = process.env.DEBUG;

function parseText(res: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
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

describe("runMetrikaListGoals", () => {
  it("lists and filters goals case-insensitively", async () => {
    executeApiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        goals: [
          {
            id: 254644847,
            name: "Заявка с сайта",
            type: "url",
            is_retargeting: 1,
            default_price: 1500,
            conditions: [{ type: "contain", url: "/thanks" }],
          },
          {
            id: 300111222,
            name: "Клик по телефону",
            type: "action",
            is_retargeting: 0,
            conditions: [{ type: "exact", url: "tel_click" }],
          },
        ],
      },
    });

    const parsedInput = MetrikaListGoalsInputSchema.parse({
      counter_id: 54918634,
      query: "ЗАЯВКА",
      account: "metrika-owner",
      force_refresh: true,
    });
    expect(parsedInput.counter_id).toBe(54918634);

    const res = await runMetrikaListGoals(parsedInput);
    expect((res as { isError?: boolean }).isError).toBeUndefined();

    expect(executeApiCallMock).toHaveBeenCalledWith({
      apiName: "metrika",
      endpoint: "/management/v1/counter/54918634/goals",
      method: "GET",
      account: "metrika-owner",
      force_refresh: true,
    });

    const body = parseText(res);
    expect(body).toEqual({
      ok: true,
      counter_id: "54918634",
      total_goals: 2,
      goals: [
        {
          id: 254644847,
          name: "Заявка с сайта",
          type: "url",
          is_retargeting: true,
          default_price: 1500,
          conditions_summary: "contain: /thanks",
        },
      ],
    });
  });

  it("propagates Metrika API failure cleanly with isError: true", async () => {
    executeApiCallMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      body: {
        errors: [{ error_type: "access_denied", message: "No access to counter 54918634" }],
      },
    });

    const res = await runMetrikaListGoals({ counter_id: "54918634" });
    expect((res as { isError?: boolean }).isError).toBe(true);
    const body = parseText(res);
    expect(body).toEqual({
      ok: false,
      status: 403,
      error: "access_denied: No access to counter 54918634",
    });
  });
});

describe("runMetrikaDirectReport", () => {
  it("passes slice, goal_ids, campaign_ids and returns normalized behavioral metrics", async () => {
    executeApiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        sampled: false,
        total_rows: 2,
        sample_share: 1,
        data_lag: 0,
        totals: [150, 120, 28.5, 2.4, 94.2, 18, 12.0],
        data: [
          {
            dimensions: [{ id: "1001", name: "Search Brand" }],
            metrics: [100, 82, 22.0, 2.8, 112.5, 14, 14.0],
          },
          {
            dimensions: [{ id: "1002", name: "RSYA Generic" }],
            metrics: [50, 38, 41.5, 1.6, 57.6, 4, 8.0],
          },
        ],
      },
    });

    const parsedInput = MetrikaDirectReportInputSchema.parse({
      counter_id: 54918634,
      date_from: "2026-11-19",
      date_to: "2026-12-04",
      slice: "landing_page",
      goal_ids: [254644847],
      campaign_ids: [1001, 1002],
      top_n: 15,
      account: "client-metrika",
      force_refresh: true,
    });
    expect(parsedInput.slice).toBe("landing_page");

    const res = await runMetrikaDirectReport(parsedInput);
    expect((res as { isError?: boolean }).isError).toBeUndefined();

    expect(executeApiCallMock).toHaveBeenCalledWith({
      apiName: "metrika",
      endpoint: "/stat/v1/data",
      method: "GET",
      params: {
        ids: "54918634",
        date1: "2026-11-19",
        date2: "2026-12-04",
        accuracy: "full",
        filters: "ym:s:lastsignTrafficSource=='ad' AND ym:s:lastsignDirectClickOrder=.('1001','1002')",
        dimensions: "ym:s:startURL",
        metrics:
          "ym:s:visits,ym:s:users,ym:s:bounceRate,ym:s:pageDepth,ym:s:avgVisitDurationSeconds,ym:s:goal254644847reaches,ym:s:goal254644847conversionRate",
        sort: "-ym:s:visits",
        limit: 15,
      },
      account: "client-metrika",
      force_refresh: true,
    });

    const body = parseText(res);
    expect(body.ok).toBe(true);
    expect(body.slice).toBe("landing_page");
    expect(body.sampled).toBe(false);
    expect(body.summary).toEqual({
      visits: 150,
      users: 120,
      bounce_rate: 28.5,
      page_depth: 2.4,
      avg_visit_duration_sec: 94.2,
      goals: {
        "254644847": { reaches: 18, conversion_rate: 12 },
      },
    });
    expect(body.rows).toHaveLength(2);
    expect((body.rows as Array<Record<string, unknown>>)[0]).toEqual({
      key: "1001",
      dimension_id: "1001",
      dimension_name: "Search Brand",
      visits: 100,
      users: 82,
      bounce_rate: 22,
      page_depth: 2.8,
      avg_visit_duration_sec: 112.5,
      goals: {
        "254644847": { reaches: 14, conversion_rate: 14 },
      },
    });
  });

  it("returns isError: true when Metrika Stat API fails", async () => {
    executeApiCallMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      body: { message: "Invalid dimension" },
    });

    const res = await runMetrikaDirectReport({
      counter_id: 54918634,
      date_from: "2026-11-19",
      date_to: "2026-12-04",
    });

    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(parseText(res)).toEqual({
      ok: false,
      status: 400,
      error: "Invalid dimension",
    });
  });
});

describe("runDirectMetrikaReconcile", () => {
  it("detects suspected_break_date 2026-11-27 on representative thr_gqr8ng49zu tracking cliff fixture", async () => {
    const dates = [
      "2026-11-19",
      "2026-11-20",
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
    ];

    const directRows = dates.map((date, idx) => ({
      Date: date,
      Impressions: "1200",
      Clicks: String(58 + (idx % 5)), // ~60/day across Nov 19 - Dec 04
      Cost: "3000000000", // 3000 RUB
      Conversions: idx < 8 ? "4" : "0",
    }));

    const metrikaData = dates.map((date, idx) => ({
      dimensions: [{ id: date, name: date }],
      // Drop from ~100/day to ~10/day starting 2026-11-27 (index 8)
      metrics: idx < 8 ? [98 + (idx % 5), 85, 22, 2.5, 95] : [9 + (idx % 3), 8, 65, 1.1, 18],
    }));

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      pending: false,
      status: 200,
      rows: directRows,
      tsv: "",
      report_name: "reconcile-cliff",
      attempts: 1,
      total_wait_ms: 100,
    });

    executeApiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        sampled: false,
        total_rows: dates.length,
        totals: [880, 744, 40, 1.8, 56],
        data: metrikaData,
      },
    });

    const parsedInput = DirectMetrikaReconcileInputSchema.parse({
      counter_id: 54918634,
      date_from: "2026-11-19",
      date_to: "2026-12-04",
    });

    const res = await runDirectMetrikaReconcile(parsedInput);
    expect((res as { isError?: boolean }).isError).toBeUndefined();

    const body = parseText(res);
    expect(body.ok).toBe(true);
    expect(body.counter_id).toBe("54918634");
    expect(body.counter_resolved_from_direct).toBe(false);
    expect(body.period).toEqual({ from: "2026-11-19", to: "2026-12-04" });
    expect(body.suspected_break_date).toBe("2026-11-27");
    expect(Number(body.baseline_ratio)).toBeGreaterThan(1.4);
    expect(Number(body.recent_ratio)).toBeLessThan(0.25);
    expect(body.metrika_sampled).toBe(false);
    expect(body.daily_comparison).toHaveLength(16);

    const anomalies = body.anomalies as Array<{ severity: string; code: string; date?: string }>;
    expect(anomalies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "high",
          code: "TRACKING_CLIFF_DETECTED",
          date: "2026-11-27",
        }),
      ]),
    );
  });

  it("auto-resolves counter_id from Direct campaign CounterIds when omitted", async () => {
    executeApiCallMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Campaigns: [
              {
                Id: 101,
                Name: "Search Main",
                State: "ON",
                UnifiedCampaign: { CounterIds: { Items: [54918634] } },
              },
              {
                Id: 102,
                Name: "RSYA Main",
                State: "ON",
                TextCampaign: { CounterIds: { Items: [54918634] } },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          sampled: false,
          total_rows: 2,
          totals: [100, 90, 20, 2.5, 90],
          data: [
            { dimensions: [{ id: "2026-12-01", name: "2026-12-01" }], metrics: [50, 45, 20, 2.5, 90] },
            { dimensions: [{ id: "2026-12-02", name: "2026-12-02" }], metrics: [50, 45, 20, 2.5, 90] },
          ],
        },
      });

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      pending: false,
      status: 200,
      rows: [
        { Date: "2026-12-01", Impressions: "500", Clicks: "50", Cost: "1000000000", Conversions: "3" },
        { Date: "2026-12-02", Impressions: "520", Clicks: "52", Cost: "1100000000", Conversions: "4" },
      ],
      tsv: "",
      report_name: "reconcile-auto-counter",
      attempts: 1,
      total_wait_ms: 50,
    });

    const res = await runDirectMetrikaReconcile({
      date_from: "2026-12-01",
      date_to: "2026-12-02",
    });

    expect((res as { isError?: boolean }).isError).toBeUndefined();
    expect(executeApiCallMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        apiName: "direct",
        endpoint: "/json/v501/campaigns",
        method: "POST",
        body: expect.objectContaining({
          method: "get",
          params: expect.objectContaining({
            UnifiedCampaignFieldNames: ["CounterIds"],
            TextCampaignFieldNames: ["CounterIds"],
          }),
        }),
      }),
    );
    expect(executeApiCallMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        apiName: "metrika",
        endpoint: "/stat/v1/data",
        params: expect.objectContaining({
          ids: "54918634",
        }),
      }),
    );

    const body = parseText(res);
    expect(body.ok).toBe(true);
    expect(body.counter_id).toBe("54918634");
    expect(body.counter_resolved_from_direct).toBe(true);
  });

  it("returns clear error listing found counters when CounterIds are ambiguous or missing", async () => {
    executeApiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          Campaigns: [
            { Id: 1, State: "ON", UnifiedCampaign: { CounterIds: { Items: [111111] } } },
            { Id: 2, State: "ON", TextCampaign: { CounterIds: { Items: [222222] } } },
          ],
        },
      },
    });

    const ambiguousRes = await runDirectMetrikaReconcile({
      date_from: "2026-12-01",
      date_to: "2026-12-02",
    });

    expect((ambiguousRes as { isError?: boolean }).isError).toBe(true);
    const ambiguousBody = parseText(ambiguousRes);
    expect(ambiguousBody.ok).toBe(false);
    expect(ambiguousBody.found_counters).toEqual([111111, 222222]);
    expect(String(ambiguousBody.error)).toContain("111111");
    expect(String(ambiguousBody.error)).toContain("222222");
    expect(pollReportMock).not.toHaveBeenCalled();

    executeApiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          Campaigns: [{ Id: 1, State: "ON", UnifiedCampaign: {} }],
        },
      },
    });

    const noneRes = await runDirectMetrikaReconcile({
      date_from: "2026-12-01",
      date_to: "2026-12-02",
    });

    expect((noneRes as { isError?: boolean }).isError).toBe(true);
    const noneBody = parseText(noneRes);
    expect(noneBody.ok).toBe(false);
    expect(noneBody.found_counters).toEqual([]);
  });

  it("routes direct_account and metrika_account separately", async () => {
    executeApiCallMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Campaigns: [
              { Id: 501, State: "ON", TextCampaign: { CounterIds: { Items: [777888] } } },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          sampled: true,
          total_rows: 1,
          totals: [25, 22, 18, 2.9, 100, 5, 20],
          data: [
            { dimensions: [{ id: "2026-12-01", name: "2026-12-01" }], metrics: [25, 22, 18, 2.9, 100, 5, 20] },
          ],
        },
      });

    pollReportMock.mockResolvedValueOnce({
      ok: true,
      pending: false,
      status: 200,
      rows: [
        {
          Date: "2026-12-01",
          Impressions: "400",
          Clicks: "25",
          Cost: "500000000",
          Conversions_254644847_LSC: "5",
        },
      ],
      tsv: "",
      report_name: "reconcile-accounts",
      attempts: 1,
      total_wait_ms: 40,
    });

    const res = await runDirectMetrikaReconcile({
      date_from: "2026-12-01",
      date_to: "2026-12-01",
      campaign_ids: [501],
      goal_ids: [254644847],
      account: "fallback-acc",
      direct_account: "direct-agency",
      metrika_account: "client-metrika",
      client_login: "subclient-1",
    });

    expect((res as { isError?: boolean }).isError).toBeUndefined();

    expect(executeApiCallMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        apiName: "direct",
        account: "direct-agency",
        client_login: "subclient-1",
      }),
    );
    expect(pollReportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        accountLabel: "direct-agency",
        clientLogin: "subclient-1",
      }),
    );
    expect(executeApiCallMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        apiName: "metrika",
        account: "client-metrika",
        params: expect.objectContaining({
          ids: "777888",
          filters: "ym:s:lastsignTrafficSource=='ad' AND ym:s:lastsignDirectClickOrder=.('501')",
        }),
      }),
    );

    const body = parseText(res);
    expect(body.ok).toBe(true);
    expect(body.metrika_sampled).toBe(true);
    expect(body.overall).toEqual({
      direct_clicks: 25,
      metrika_visits: 25,
      visit_to_click_ratio: 1,
      direct_conversions: 5,
      metrika_goal_reaches: 5,
    });
    expect(body.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("sampled=true")]),
    );
  });

  it("passes through pending: true cleanly without isError when Direct report is still building", async () => {
    pollReportMock.mockResolvedValueOnce({
      ok: false,
      pending: true,
      status: 202,
      retry_after_ms: 12000,
      report_name: "reconcile-abc123",
      attempts: 3,
      total_wait_ms: 15000,
    });

    executeApiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { sampled: false, total_rows: 0, totals: [0, 0, 0, 0, 0], data: [] },
    });

    const res = await runDirectMetrikaReconcile({
      counter_id: 54918634,
      date_from: "2026-12-01",
      date_to: "2026-12-04",
    });

    expect((res as { isError?: boolean }).isError).toBeUndefined();
    expect(parseText(res)).toEqual({
      ok: false,
      pending: true,
      report_name: "reconcile-abc123",
      retry_after_ms: 12000,
      message: "Report is still being built. Repeat the call with the same report_name after retry_after_ms.",
    });
  });
});
