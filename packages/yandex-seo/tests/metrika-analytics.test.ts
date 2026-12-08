import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockExecuteApiCall = vi.fn();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

import {
  fetchMetrikaGoals,
  fetchMetrikaDirectStats,
  detectTrackingDivergence,
  type MetrikaSlice,
} from "../src/lib/metrika-analytics.js";

describe("fetchMetrikaGoals", () => {
  beforeEach(() => {
    mockExecuteApiCall.mockReset();
  });

  it("fetches and normalizes goals across condition formats", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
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
            conditions: [{ type: "contain", url: "/thank-you" }],
          },
          {
            id: 300111222,
            name: "Клик по телефону",
            type: "action",
            is_retargeting: 0,
            conditions: [{ type: "exact", url: "tel_click" }],
          },
          {
            id: 300111333,
            name: "Воронка оформления",
            type: "step",
            is_retargeting: false,
            steps: [{ name: "Корзина" }, { name: "Оплата" }],
          },
          {
            id: 300111444,
            name: "Глубокий просмотр",
            type: "number",
            depth: 4,
          },
        ],
      },
    });

    const result = await fetchMetrikaGoals({
      counter_id: 54918634,
      account: "client-main",
      force_refresh: true,
    });

    expect(mockExecuteApiCall).toHaveBeenCalledWith({
      apiName: "metrika",
      endpoint: "/management/v1/counter/54918634/goals",
      method: "GET",
      account: "client-main",
      force_refresh: true,
    });

    expect(result).toEqual({
      ok: true,
      counter_id: "54918634",
      total_goals: 4,
      goals: [
        {
          id: 254644847,
          name: "Заявка с сайта",
          type: "url",
          is_retargeting: true,
          default_price: 1500,
          conditions_summary: "contain: /thank-you",
        },
        {
          id: 300111222,
          name: "Клик по телефону",
          type: "action",
          is_retargeting: false,
          default_price: null,
          conditions_summary: "exact: tel_click",
        },
        {
          id: 300111333,
          name: "Воронка оформления",
          type: "step",
          is_retargeting: false,
          default_price: null,
          conditions_summary: "steps(2): Корзина -> Оплата",
        },
        {
          id: 300111444,
          name: "Глубокий просмотр",
          type: "number",
          is_retargeting: false,
          default_price: null,
          conditions_summary: "depth >= 4",
        },
      ],
    });
  });

  it("filters goals case-insensitively by query on name or type", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        goals: [
          { id: 1, name: "Lead Form", type: "form", is_retargeting: 0 },
          { id: 2, name: "Phone Click", type: "action", is_retargeting: 0 },
          { id: 3, name: "Order Thank You", type: "url", is_retargeting: 1 },
        ],
      },
    });

    const byName = await fetchMetrikaGoals({ counter_id: "54918634", query: "PHONE" });
    expect(byName.ok).toBe(true);
    if (byName.ok) {
      expect(byName.total_goals).toBe(3);
      expect(byName.goals.map((g) => g.id)).toEqual([2]);
    }

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        goals: [
          { id: 1, name: "Lead Form", type: "form", is_retargeting: 0 },
          { id: 2, name: "Phone Click", type: "action", is_retargeting: 0 },
        ],
      },
    });

    const byType = await fetchMetrikaGoals({ counter_id: "54918634", query: "FORM" });
    expect(byType.ok).toBe(true);
    if (byType.ok) {
      expect(byType.goals.map((g) => g.id)).toEqual([1]);
    }
  });

  it("returns structured error when Metrika API fails", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: false,
      status: 403,
      body: {
        errors: [{ error_type: "access_denied", message: "No read permission for counter" }],
      },
    });

    const result = await fetchMetrikaGoals({ counter_id: 999999 });
    expect(result).toEqual({
      ok: false,
      status: 403,
      error: "access_denied: No read permission for counter",
    });
  });
});

describe("fetchMetrikaDirectStats", () => {
  beforeEach(() => {
    mockExecuteApiCall.mockReset();
  });

  const sliceExpectations: Array<{
    slice: MetrikaSlice;
    dimension: string;
    sort: string;
  }> = [
    { slice: "date", dimension: "ym:s:date", sort: "ym:s:date" },
    { slice: "campaign", dimension: "ym:s:lastsignDirectClickOrder", sort: "-ym:s:visits" },
    { slice: "landing_page", dimension: "ym:s:startURL", sort: "-ym:s:visits" },
    { slice: "device", dimension: "ym:s:deviceCategory", sort: "-ym:s:visits" },
    { slice: "geo", dimension: "ym:s:regionCity", sort: "-ym:s:visits" },
    { slice: "goal", dimension: "ym:s:goal", sort: "-ym:s:visits" },
  ];

  it.each(sliceExpectations)(
    "maps slice=$slice to dimension=$dimension and sort=$sort",
    async ({ slice, dimension, sort }) => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          sampled: false,
          total_rows: 1,
          totals: [120, 100, 22.5, 2.5, 91.4],
          data: [
            {
              dimensions: [{ id: "dim-1", name: "Dim One" }],
              metrics: [120, 100, 22.5, 2.5, 91.4],
            },
          ],
        },
      });

      const res = await fetchMetrikaDirectStats({
        counter_id: 54918634,
        date_from: "2026-11-01",
        date_to: "2026-11-30",
        slice,
      });

      expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
      const callArg = mockExecuteApiCall.mock.calls[0]![0] as {
        endpoint: string;
        params: Record<string, unknown>;
      };
      expect(callArg.endpoint).toBe("/stat/v1/data");
      expect(callArg.params.dimensions).toBe(dimension);
      expect(callArg.params.sort).toBe(sort);
      expect(callArg.params.accuracy).toBe("full");
      expect(callArg.params.filters).toBe("ym:s:lastsignTrafficSource=='ad'");
      expect(callArg.params.metrics).toBe(
        "ym:s:visits,ym:s:users,ym:s:bounceRate,ym:s:pageDepth,ym:s:avgVisitDurationSeconds",
      );

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.slice).toBe(slice);
        expect(res.period).toEqual({ from: "2026-11-01", to: "2026-11-30" });
        expect(res.returned_rows).toBe(1);
        expect(res.total_rows).toBe(1);
        expect(res.rows[0]).toEqual({
          key: "dim-1",
          dimension_id: "dim-1",
          dimension_name: "Dim One",
          visits: 120,
          users: 100,
          bounce_rate: 22.5,
          page_depth: 2.5,
          avg_visit_duration_sec: 91.4,
        });
      }
    },
  );

  it("includes per-goal metrics, campaign_filter, limit caps, and sampled metadata", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        sampled: true,
        sample_share: 0.42,
        data_lag: 20,
        total_rows: 350,
        totals: [500, 420, 31.234, 1.856, 64.12, 25, 5.0, 10, 2.0],
        data: [
          {
            dimensions: [{ id: "N-714787614", name: "Search Brand" }],
            metrics: [300, 250, 28.0, 2.1, 75.5, 18, 6.0, 7, 2.333],
          },
        ],
      },
    });

    const res = await fetchMetrikaDirectStats({
      counter_id: "54918634",
      date_from: "2026-11-01",
      date_to: "2026-11-30",
      slice: "campaign",
      goal_ids: [1001, 1002, 1001],
      campaign_filter: "N-714787614, 714787615",
      top_n: 999,
      account: "main",
      force_refresh: true,
    });

    const callArg = mockExecuteApiCall.mock.calls[0]![0] as {
      params: Record<string, unknown>;
      account?: string;
      force_refresh?: boolean;
    };
    expect(callArg.account).toBe("main");
    expect(callArg.force_refresh).toBe(true);
    expect(callArg.params.limit).toBe(200);
    expect(callArg.params.filters).toBe(
      "ym:s:lastsignTrafficSource=='ad' AND ym:s:lastsignDirectClickOrder=.('N-714787614','714787615')",
    );
    expect(callArg.params.metrics).toBe(
      "ym:s:visits,ym:s:users,ym:s:bounceRate,ym:s:pageDepth,ym:s:avgVisitDurationSeconds,ym:s:goal1001reaches,ym:s:goal1001conversionRate,ym:s:goal1002reaches,ym:s:goal1002conversionRate",
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.sampled).toBe(true);
      expect(res.total_rows).toBe(350);
      expect(res.returned_rows).toBe(1);
      expect(res.summary).toEqual({
        visits: 500,
        users: 420,
        bounce_rate: 31.23,
        page_depth: 1.86,
        avg_visit_duration_sec: 64.1,
        goals: {
          "1001": { reaches: 25, conversion_rate: 5 },
          "1002": { reaches: 10, conversion_rate: 2 },
        },
      });
      expect(res.rows[0]?.goals).toEqual({
        "1001": { reaches: 18, conversion_rate: 6 },
        "1002": { reaches: 7, conversion_rate: 2.33 },
      });
      expect(res.query_meta.sample_share).toBe(0.42);
      expect(res.query_meta.data_lag).toBe(20);
      expect(res.query_meta.goal_ids).toEqual([1001, 1002]);
    }
  });

  it("allows up to 500 rows for date slice and sorts chronologically", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        sampled: false,
        total_rows: 2,
        totals: [100, 90, 20, 2, 60],
        data: [
          { dimensions: [{ id: "2026-11-02", name: "2026-11-02" }], metrics: [60, 55, 18, 2.2, 65] },
          { dimensions: [{ id: "2026-11-01", name: "2026-11-01" }], metrics: [40, 35, 22, 1.8, 55] },
        ],
      },
    });

    const res = await fetchMetrikaDirectStats({
      counter_id: 54918634,
      date_from: "2026-11-01",
      date_to: "2026-11-02",
      slice: "date",
      top_n: 600,
    });

    const callArg = mockExecuteApiCall.mock.calls[0]![0] as {
      params: Record<string, unknown>;
    };
    expect(callArg.params.limit).toBe(500);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rows.map((r) => r.key)).toEqual(["2026-11-01", "2026-11-02"]);
    }
  });

  it("returns 400 error for invalid date ranges without calling API", async () => {
    const res = await fetchMetrikaDirectStats({
      counter_id: 54918634,
      date_from: "2026-11-30",
      date_to: "2026-11-01",
      slice: "date",
    });

    expect(mockExecuteApiCall).not.toHaveBeenCalled();
    expect(res).toEqual({
      ok: false,
      status: 400,
      error: "date_from must be <= date_to",
    });
  });

  it("returns structured error when Stat v1 returns failure", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: false,
      status: 400,
      body: { message: "Wrong metric name" },
    });

    const res = await fetchMetrikaDirectStats({
      counter_id: 54918634,
      date_from: "2026-11-01",
      date_to: "2026-11-10",
      slice: "campaign",
    });

    expect(res).toEqual({
      ok: false,
      status: 400,
      error: "Wrong metric name",
    });
  });
});

describe("detectTrackingDivergence", () => {
  it("reports no anomalies on a healthy Direct vs Metrika daily series", () => {
    const directDaily = [
      { date: "2026-11-18", clicks: 58, impressions: 1200, cost: 3200, conversions: 3 },
      { date: "2026-11-19", clicks: 62, impressions: 1300, cost: 3400, conversions: 4 },
      { date: "2026-11-20", clicks: 60, impressions: 1250, cost: 3300, conversions: 2 },
      { date: "2026-11-21", clicks: 55, impressions: 1180, cost: 3000, conversions: 3 },
      { date: "2026-11-22", clicks: 64, impressions: 1320, cost: 3500, conversions: 4 },
      { date: "2026-11-23", clicks: 59, impressions: 1210, cost: 3150, conversions: 2 },
      { date: "2026-11-24", clicks: 61, impressions: 1260, cost: 3350, conversions: 3 },
      { date: "2026-11-25", clicks: 63, impressions: 1290, cost: 3420, conversions: 3 },
    ];
    const metrikaDaily = [
      { date: "2026-11-18", visits: 55, goal_reaches: 3 },
      { date: "2026-11-19", visits: 60, goal_reaches: 4 },
      { date: "2026-11-20", visits: 57, goal_reaches: 2 },
      { date: "2026-11-21", visits: 52, goal_reaches: 3 },
      { date: "2026-11-22", visits: 61, goal_reaches: 4 },
      { date: "2026-11-23", visits: 56, goal_reaches: 2 },
      { date: "2026-11-24", visits: 58, goal_reaches: 3 },
      { date: "2026-11-25", visits: 59, goal_reaches: 3 },
    ];

    const report = detectTrackingDivergence(directDaily, metrikaDaily);

    expect(report.suspected_break_date).toBeNull();
    expect(report.anomalies).toEqual([]);
    expect(report.overall.direct_clicks).toBe(482);
    expect(report.overall.metrika_visits).toBe(458);
    expect(report.overall.visit_to_click_ratio).toBe(0.95);
    expect(report.baseline_ratio).toBeGreaterThan(0.9);
    expect(report.recent_ratio).toBeGreaterThan(0.9);
    expect(report.daily_comparison).toHaveLength(8);
  });

  it("detects the Nov 27 tracking cliff when visits plunge while clicks stay active", () => {
    const directDaily = [
      { date: "2026-11-20", clicks: 60 },
      { date: "2026-11-21", clicks: 58 },
      { date: "2026-11-22", clicks: 62 },
      { date: "2026-11-23", clicks: 59 },
      { date: "2026-11-24", clicks: 61 },
      { date: "2026-11-25", clicks: 60 },
      { date: "2026-11-26", clicks: 63 },
      { date: "2026-11-27", clicks: 61 },
      { date: "2026-11-28", clicks: 59 },
      { date: "2026-11-29", clicks: 62 },
      { date: "2026-11-30", clicks: 60 },
      { date: "2026-12-01", clicks: 58 },
    ];
    const metrikaDaily = [
      { date: "2026-11-20", visits: 100 },
      { date: "2026-11-21", visits: 96 },
      { date: "2026-11-22", visits: 103 },
      { date: "2026-11-23", visits: 98 },
      { date: "2026-11-24", visits: 101 },
      { date: "2026-11-25", visits: 99 },
      { date: "2026-11-26", visits: 104 },
      { date: "2026-11-27", visits: 10 },
      { date: "2026-11-28", visits: 9 },
      { date: "2026-11-29", visits: 11 },
      { date: "2026-11-30", visits: 10 },
      { date: "2026-12-01", visits: 10 },
    ];

    const report = detectTrackingDivergence(directDaily, metrikaDaily);

    expect(report.suspected_break_date).toBe("2026-11-27");
    expect(report.baseline_ratio).toBeGreaterThan(1.5);
    expect(report.recent_ratio).toBeLessThan(0.2);

    const highAnomalies = report.anomalies.filter((a) => a.severity === "high");
    expect(highAnomalies.length).toBeGreaterThanOrEqual(1);
    expect(highAnomalies[0]).toMatchObject({
      severity: "high",
      code: "TRACKING_CLIFF_DETECTED",
      date: "2026-11-27",
    });
  });

  it("flags zero Metrika visits despite active Direct clicks", () => {
    const report = detectTrackingDivergence(
      [
        { date: "2026-11-01", clicks: 30 },
        { date: "2026-11-02", clicks: 25 },
      ],
      [],
    );

    expect(report.overall.visit_to_click_ratio).toBe(0);
    expect(report.anomalies.some((a) => a.severity === "high" && a.code === "ZERO_METRIKA_VISITS")).toBe(true);
  });

  it("flags conversion tracking mismatch when both sides report conversion fields", () => {
    const report = detectTrackingDivergence(
      [
        { date: "2026-11-01", clicks: 50, conversions: 4 },
        { date: "2026-11-02", clicks: 50, conversions: 3 },
      ],
      [
        { date: "2026-11-01", visits: 48, goal_reaches: 0 },
        { date: "2026-11-02", visits: 49, goal_reaches: 0 },
      ],
    );

    expect(
      report.anomalies.some((a) => a.code === "CONVERSION_TRACKING_MISMATCH" && a.severity === "medium"),
    ).toBe(true);
  });
});

describe("metrika-analytics stderr logging", () => {
  const prevLogLevel = process.env.LOG_LEVEL;

  afterEach(() => {
    if (prevLogLevel === undefined) {
      delete process.env.LOG_LEVEL;
    } else {
      process.env.LOG_LEVEL = prevLogLevel;
    }
    vi.restoreAllMocks();
  });

  it("logs to stderr when LOG_LEVEL=debug and never uses console.log", async () => {
    process.env.LOG_LEVEL = "debug";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { goals: [] },
    });

    await fetchMetrikaGoals({ counter_id: 54918634 });

    expect(consoleLogSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalled();
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(logged).toContain("[metrika-analytics]");
  });
});
