import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runTriageDrop } from "../../../skills/ohmy-seo-mcp/scripts/triage-drop.mjs";
import { runAuditBids } from "../../../skills/ohmy-seo-mcp/scripts/audit-bids.mjs";
import { runCleanupWaste } from "../../../skills/ohmy-seo-mcp/scripts/cleanup-waste.mjs";
import { runClientReport } from "../../../skills/ohmy-seo-mcp/scripts/client-report.mjs";
import { runAccountAudit } from "../../../skills/ohmy-seo-mcp/scripts/account-audit.mjs";

const SCRIPTS_DIR = resolve(__dirname, "../../../skills/ohmy-seo-mcp/scripts");

afterEach(() => {
  vi.restoreAllMocks();
});

function createMockClient(
  handler: (toolName: string, args: Record<string, unknown>) => unknown,
) {
  return {
    callTool: vi.fn(async (toolName: string, args: Record<string, unknown> = {}) =>
      handler(toolName, args),
    ),
    close: vi.fn(async () => {}),
  };
}

describe("triage-drop.mjs", () => {
  it("reproduces tight regional budgets + slot shift + bid coverage + Nov 27 Metrika tracking cliff in Markdown and JSON", async () => {
    const client = createMockClient((name, args) => {
      if (name === "yandex_direct_account_health") {
        return {
          ok: true,
          currency: "RUB",
          summary: {
            campaigns_total: 4,
            active_campaigns_inspected: 3,
            alerts_count: 2,
            tight_budgets_count: 2,
            rejected_ads_count: 0,
            rarely_served_groups_count: 1,
            negative_modifiers_count: 1,
          },
          alerts: [
            {
              severity: "high",
              code: "TIGHT_BUDGET",
              campaign_id: 201,
              campaign_name: "Регионы — Поиск",
              message: "Effective daily budget (300) is below 5x AvgCpc (425).",
            },
            {
              severity: "medium",
              code: "RARELY_SERVED_GROUPS",
              message: "1 ad group(s) have ServingStatus=RARELY_SERVED.",
            },
          ],
          tight_budgets: [
            {
              campaign_id: 201,
              campaign_name: "Регионы — Поиск",
              effective_daily_budget: 300,
              avg_cpc: 85,
              recommended_min_daily_budget: 425,
              recent_daily_spend: 294,
              utilization_pct: 98.0,
              reasons: ["budget_below_cpc_multiplier", "near_daily_cap"],
            },
            {
              campaign_id: 202,
              campaign_name: "СПб — Поиск",
              effective_daily_budget: 500,
              avg_cpc: 110,
              recommended_min_daily_budget: 550,
              recent_daily_spend: 480,
              utilization_pct: 96.0,
              reasons: ["budget_below_cpc_multiplier", "near_daily_cap"],
            },
          ],
          rarely_served_groups: [{ id: 901, name: "Узкие фразы", campaign_id: 201 }],
          top_campaigns: [{ CampaignId: 201, CounterIds: { Items: [54918634] } }],
          warnings: [],
        };
      }

      if (name === "yandex_direct_compare_periods") {
        if (args.dimension === "campaign") {
          return {
            ok: true,
            dimension: "campaign",
            totals_a: { impressions: 10000, clicks: 820, cost: 65000, avg_cpc: 79.27, conversions: 41 },
            totals_b: { impressions: 7200, clicks: 490, cost: 43000, avg_cpc: 87.76, conversions: 18 },
            total_delta: {
              impressions: { diff: -2800, pct_change: -28 },
              clicks: { diff: -330, pct_change: -40.24 },
              cost: { diff: -22000, pct_change: -33.85 },
              avg_cpc: { diff: 8.49, pct_change: 10.71 },
              conversions: { diff: -23, pct_change: -56.1 },
            },
            top_drops: [
              {
                key: { CampaignId: "201", CampaignName: "Регионы — Поиск" },
                period_a: { clicks: 420, cost: 34000, conversions: 22 },
                period_b: { clicks: 210, cost: 19000, conversions: 8 },
                delta: {
                  clicks: { diff: -210, pct_change: -50 },
                  cost: { diff: -15000, pct_change: -44.12 },
                  conversions: { diff: -14, pct_change: -63.64 },
                },
              },
            ],
            top_gains: [],
          };
        }
        if (args.dimension === "slot") {
          return {
            ok: true,
            dimension: "slot",
            top_drops: [
              {
                key: { Slot: "PREMIUMBLOCK" },
                period_a: { clicks: 640, cost: 52000, conversions: 35 },
                period_b: { clicks: 310, cost: 28000, conversions: 12 },
                delta: {
                  clicks: { diff: -330, pct_change: -51.56 },
                  cost: { diff: -24000, pct_change: -46.15 },
                  conversions: { diff: -23, pct_change: -65.71 },
                },
              },
            ],
            top_gains: [],
          };
        }
        if (args.dimension === "geo") {
          return {
            ok: true,
            dimension: "geo",
            top_drops: [
              {
                key: { LocationOfPresenceName: "Санкт-Петербург" },
                period_a: { clicks: 290, cost: 22000, conversions: 15 },
                period_b: { clicks: 130, cost: 11000, conversions: 5 },
                delta: {
                  clicks: { diff: -160, pct_change: -55.17 },
                  cost: { diff: -11000, pct_change: -50 },
                  conversions: { diff: -10, pct_change: -66.67 },
                },
              },
            ],
            top_gains: [],
          };
        }
      }

      if (name === "yandex_direct_audit_bids") {
        return {
          ok: true,
          target_volume: 95,
          campaigns_audited: 3,
          total_keywords: 120,
          summary_buckets: {
            managed: 100,
            under_target: 48,
            under_85: 29,
            zero: 6,
            overpaid: 4,
          },
          by_campaign: [
            {
              campaign_id: 201,
              campaign_name: "Регионы — Поиск",
              managed: 60,
              under_target: 38,
              under_85: 22,
              zero: 5,
              overpaid: 2,
              max_gap_to_target: 95,
            },
          ],
          lagging_keywords: [],
          overpaid_keywords: [],
          warnings: [],
        };
      }

      if (name === "yandex_direct_metrika_reconcile") {
        return {
          ok: true,
          counter_id: String(args.counter_id ?? "54918634"),
          overall: {
            direct_clicks: 1310,
            metrika_visits: 690,
            visit_to_click_ratio: 0.53,
            direct_conversions: 59,
            metrika_goal_reaches: 31,
          },
          baseline_ratio: 0.91,
          recent_ratio: 0.14,
          suspected_break_date: "2025-11-27",
          anomalies: [
            {
              severity: "high",
              code: "SUSTAINED_TRACKING_CLIFF",
              date: "2025-11-27",
              message: "Visit-to-click ratio dropped 84.6% from 2025-11-27 (0.91 -> 0.14).",
            },
          ],
          daily_comparison: [
            {
              date: "2025-11-26",
              direct_clicks: 110,
              metrika_visits: 100,
              visit_to_click_ratio: 0.91,
              direct_conversions: 6,
              metrika_goal_reaches: 6,
            },
            {
              date: "2025-11-27",
              direct_clicks: 105,
              metrika_visits: 15,
              visit_to_click_ratio: 0.14,
              direct_conversions: 1,
              metrika_goal_reaches: 1,
            },
          ],
          warnings: [],
        };
      }

      throw new Error(`Unexpected tool call: ${name}`);
    });

    const mdRes = await runTriageDrop(client, {
      from: "2025-11-27",
      to: "2025-12-03",
      compareFrom: "2025-11-20",
      compareTo: "2025-11-26",
      format: "md",
    });

    expect(mdRes.format).toBe("md");
    expect(mdRes.output).toContain("# Traffic / Conversion Drop Triage Report");
    expect(mdRes.output).toContain("Регионы — Поиск");
    expect(mdRes.output).toContain("PREMIUMBLOCK");
    expect(mdRes.output).toContain("Санкт-Петербург");
    expect(mdRes.output).toContain("48/100 managed keywords");
    expect(mdRes.output).toContain("2025-11-27");
    expect(mdRes.output).toContain("54918634");

    // Auto-detected counter_id from account_health top_campaigns.CounterIds must be forwarded
    const reconcileCall = client.callTool.mock.calls.find(
      ([toolName]) => toolName === "yandex_direct_metrika_reconcile",
    );
    expect(reconcileCall?.[1]).toMatchObject({
      counter_id: "54918634",
      date_from: "2025-11-20",
      date_to: "2025-12-03",
    });

    const jsonRes = await runTriageDrop(client, {
      from: "2025-11-27",
      to: "2025-12-03",
      compareFrom: "2025-11-20",
      compareTo: "2025-11-26",
      format: "json",
    });
    const parsedJson = JSON.parse(jsonRes.output);
    expect(parsedJson.metrika_reconcile.suspected_break_date).toBe("2025-11-27");
    expect(parsedJson.root_causes.some((c: { code: string }) => c.code === "TRACKING_CLIFF")).toBe(true);
    expect(parsedJson.root_causes.some((c: { code: string }) => c.code === "TIGHT_BUDGET")).toBe(true);
    expect(parsedJson.root_causes.some((c: { code: string }) => c.code === "SLOT_SHIFT")).toBe(true);
    expect(parsedJson.root_causes.some((c: { code: string }) => c.code === "GEO_DROP")).toBe(true);
    expect(parsedJson.root_causes.some((c: { code: string }) => c.code === "UNDER_TARGET_BIDS")).toBe(true);
  });
});

describe("audit-bids.mjs", () => {
  const sampleAuditPayload = {
    ok: true,
    target_volume: 95,
    campaigns_audited: 2,
    total_keywords: 50,
    summary_buckets: {
      managed: 40,
      gte_100: 10,
      "95_99": 12,
      "85_94": 8,
      "65_84": 5,
      lt_65: 3,
      zero: 2,
      overpaid: 3,
      parked: 5,
      skipped: 5,
      no_forecast: 0,
      under_target: 18,
      under_85: 10,
    },
    by_campaign: [
      {
        campaign_id: 101,
        campaign_name: "Поиск Основная",
        managed: 40,
        under_target: 18,
        under_85: 10,
        under_65: 5,
        zero: 2,
        overpaid: 3,
        max_gap_to_target: 95,
      },
    ],
    lagging_keywords: [
      {
        keyword_id: 5001,
        campaign_id: 101,
        campaign_name: "Поиск Основная",
        keyword: "купить септик",
        bid_currency: 40,
        current_volume_pct: 65,
        need95: 75,
        need100: 95,
        need_target: 75,
        gap_to_target: 30,
        cost: 1200,
        clicks: 30,
        impressions: 400,
      },
    ],
    overpaid_keywords: [
      {
        keyword_id: 5002,
        campaign_id: 101,
        campaign_name: "Поиск Основная",
        keyword: "установка септика",
        bid_currency: 250,
        current_volume_pct: 100,
        need95: 80,
        need100: 100,
        bid_to_need100_ratio: 2.5,
        excess_bid: 150,
        cost: 3000,
        clicks: 25,
        impressions: 200,
      },
    ],
    proposed_updates: [
      {
        keyword_id: 5001,
        campaign_id: 101,
        campaign_name: "Поиск Основная",
        keyword: "купить септик",
        current_bid: 40,
        proposed_bid: 75,
        proposed_bid_micros: 75_000_000,
        delta: 35,
        reason: "raise_to_95_pct_volume",
      },
    ],
    warnings: [],
  };

  it("enforces dry-run safety: never sends confirm=true unless apply, confirm, and acknowledge_live are all set, and exports CSV", async () => {
    const client = createMockClient((name) => {
      if (name === "yandex_direct_audit_bids") return sampleAuditPayload;
      if (name === "yandex_direct_set_bids") {
        return {
          dry_run: true,
          mode: "set",
          count: 1,
          currency: "RUB",
          preview: [
            {
              id: 5001,
              scope: "keyword_id",
              keyword: "купить септик",
              current_bid: 40,
              new_bid: 75,
              delta: 35,
            },
          ],
          safety: { safe: true, violations: [], warnings: [] },
          expected_ack: "I-UNDERSTAND-BIDS-LIVE:main:1:75000000",
          warnings: [],
        };
      }
      throw new Error(`Unexpected tool: ${name}`);
    });

    // 1. --apply without --confirm / --acknowledge-live MUST still send confirm: false
    const blockedRes = await runAuditBids(client, {
      account: "main",
      apply: true,
      confirm: false,
      format: "csv",
    });

    const setCalls = client.callTool.mock.calls.filter(([n]) => n === "yandex_direct_set_bids");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]![1]).toMatchObject({
      mode: "set",
      confirm: false,
      updates: [{ keyword_id: 5001, search_bid: 75 }],
    });
    expect(setCalls[0]![1]).not.toHaveProperty("acknowledge_live");
    expect(blockedRes.warnings.some((w: string) => w.includes("Live bid write blocked"))).toBe(true);
    expect(blockedRes.output).toContain("lagging,101,Поиск Основная,5001,купить септик");
    expect(blockedRes.output).toContain("overpaid,101,Поиск Основная,5002,установка септика");

    // 2. --apply + --confirm WITHOUT --acknowledge-live MUST STILL send confirm: false
    client.callTool.mockClear();
    await runAuditBids(client, {
      account: "main",
      apply: true,
      confirm: true,
      format: "md",
    });
    const setCallsNoAck = client.callTool.mock.calls.filter(([n]) => n === "yandex_direct_set_bids");
    expect(setCallsNoAck[0]![1]).toMatchObject({ confirm: false });

    // 3. --apply + --confirm + --acknowledge-live sends confirm: true
    const liveClient = createMockClient((name) => {
      if (name === "yandex_direct_audit_bids") return sampleAuditPayload;
      if (name === "yandex_direct_set_bids") {
        return { ok: true, mode: "set", count: 1, currency: "RUB", results: [{ id: 5001, ok: true }], errors: [], warnings: [] };
      }
      throw new Error(`Unexpected tool: ${name}`);
    });
    const liveRes = await runAuditBids(liveClient, {
      account: "main",
      apply: true,
      confirm: true,
      acknowledgeLive: "I-UNDERSTAND-BIDS-LIVE:main:1:75000000",
      format: "md",
    });
    expect(liveRes.report.mode).toBe("live_apply");
    const liveCall = liveClient.callTool.mock.calls.find(([n]) => n === "yandex_direct_set_bids");
    expect(liveCall?.[1]).toMatchObject({
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BIDS-LIVE:main:1:75000000",
    });
  });
});

describe("cleanup-waste.mjs", () => {
  it("renders CSV and Markdown with ExcludedSites 1,000-site headroom and keyword conflicts", async () => {
    const client = createMockClient((name) => {
      if (name === "yandex_direct_waste_audit") {
        return {
          ok: true,
          estimated_waste_summary: {
            search_queries_cost: 1800,
            placements_cost: 2400,
            keywords_cost: 950,
            segments_cost: 400,
          },
          search_query_candidates: [
            {
              Query: "скачать бесплатно реферат",
              CampaignId: 101,
              CampaignName: "Поиск",
              impressions: 500,
              clicks: 14,
              cost: 1800,
              conversions: 0,
            },
          ],
          placement_candidates: [
            {
              Placement: "dsp.junk-games.example",
              CampaignId: 102,
              CampaignName: "РСЯ",
              impressions: 12000,
              clicks: 80,
              cost: 2400,
              conversions: 0,
            },
          ],
          campaign_excluded_sites_capacity: [
            {
              campaign_id: 102,
              campaign_name: "РСЯ",
              state: "ON",
              excluded_sites_count: 850,
              max_excluded_sites: 1000,
              remaining_capacity: 150,
            },
          ],
          keyword_candidates: [
            {
              CriterionId: 701,
              Criterion: "общий запрос",
              CampaignId: 101,
              CampaignName: "Поиск",
              impressions: 300,
              clicks: 9,
              cost: 950,
              conversions: 0,
            },
          ],
          rarely_served_groups: [],
          warnings: [],
        };
      }
      if (name === "yandex_direct_audit_keywords") {
        return {
          ok: true,
          summary: {
            keywords_checked: 150,
            exact_duplicate_groups: 1,
            exact_duplicate_keywords: 2,
            cannibalization_overlaps: 1,
            blocked_by_negatives: 1,
          },
          exact_duplicates: [
            {
              normalized_phrase: "купить товар",
              ad_group_count: 2,
              campaign_count: 1,
              occurrences: [
                { keyword_id: 1, keyword: "купить товар", ad_group_id: 10, campaign_id: 101, campaign_name: "Поиск" },
                { keyword_id: 2, keyword: "товар купить", ad_group_id: 11, campaign_id: 101, campaign_name: "Поиск" },
              ],
            },
          ],
          cannibalization_overlaps: [
            {
              broader_keyword_id: 10,
              broader_keyword: "ремонт квартир",
              broader_campaign_id: 101,
              narrower_keyword_id: 11,
              narrower_keyword: "ремонт квартир под ключ",
              narrower_campaign_id: 101,
              missing_cross_negatives: ["под", "ключ"],
            },
          ],
          blocked_by_negatives: [
            {
              keyword_id: 12,
              keyword: "септик недорого",
              ad_group_id: 15,
              campaign_id: 101,
              campaign_name: "Поиск",
              level: "campaign",
              negative_keyword: "недорого",
            },
          ],
          warnings: [],
        };
      }
      throw new Error(`Unexpected tool: ${name}`);
    });

    const mdRes = await runCleanupWaste(client, { format: "md" });
    expect(mdRes.output).toContain("ExcludedSites Capacity (1,000-Site Limit Headroom)");
    expect(mdRes.output).toContain("850");
    expect(mdRes.output).toContain("150");
    expect(mdRes.output).toContain("dsp.junk-games.example");
    expect(mdRes.output).toContain("скачать бесплатно реферат");
    expect(mdRes.output).toContain("ремонт квартир под ключ");
    expect(mdRes.output).toContain("септик недорого");

    const csvRes = await runCleanupWaste(client, { format: "csv" });
    expect(csvRes.output).toContain("placement,102,РСЯ,dsp.junk-games.example,12000,80,2400,0,rsya_exclude_candidate,850,150");
    expect(csvRes.output).toContain("search_query,101,Поиск,скачать бесплатно реферат");
    expect(csvRes.output).toContain("blocked_by_negative,101,Поиск,септик недорого");
  });
});

describe("client-report.mjs", () => {
  it("renders Markdown executive report with goals and Metrika behavioral/landing-page tables", async () => {
    const client = createMockClient((name, args) => {
      if (name === "yandex_direct_analytics") {
        if (args.preset === "executive_summary") {
          return {
            ok: true,
            summary: {
              impressions: 50000,
              clicks: 2500,
              ctr: 5.0,
              avg_cpc: 32.0,
              cost: 80000,
              conversions: 125,
              conversion_rate: 5.0,
              cpa: 640,
              revenue: 375000,
              by_goal: { "111": { conversions: 90, revenue: 270000 }, "222": { conversions: 35, revenue: 105000 } },
            },
            top_campaigns: [],
          };
        }
        if (args.preset === "campaigns") {
          return {
            ok: true,
            summary: {},
            rows: [
              {
                CampaignId: "101",
                CampaignName: "Бренд + Поиск",
                impressions: 30000,
                clicks: 1800,
                ctr: 6.0,
                avg_cpc: 30,
                cost: 54000,
                conversions: 100,
                cpa: 540,
                revenue: 300000,
              },
            ],
          };
        }
        if (args.preset === "slots_devices") {
          return {
            ok: true,
            summary: { premium_share_pct: 74.5 },
            rows: [
              {
                Slot: "PREMIUMBLOCK",
                Device: "DESKTOP",
                impressions: 37250,
                clicks: 2000,
                ctr: 5.37,
                avg_cpc: 33,
                cost: 66000,
                conversions: 110,
              },
            ],
          };
        }
        if (args.preset === "goals") {
          return {
            ok: true,
            summary: {
              by_goal: {
                "111": { conversions: 90, revenue: 270000 },
                "222": { conversions: 35, revenue: 105000 },
              },
            },
            rows: [],
          };
        }
      }

      if (name === "yandex_direct_compare_periods") {
        return {
          ok: true,
          total_delta: {
            impressions: { diff: 5000, pct_change: 11.1 },
            clicks: { diff: 300, pct_change: 13.6 },
            cost: { diff: 8000, pct_change: 11.1 },
            avg_cpc: { diff: -1.5, pct_change: -4.48 },
            conversions: { diff: 20, pct_change: 19.05 },
          },
          top_gains: [
            {
              key: { CampaignId: "101", CampaignName: "Бренд + Поиск" },
              delta: { clicks: { diff: 250, pct_change: 16.1 } },
            },
          ],
          top_drops: [],
        };
      }

      if (name === "yandex_metrika_direct_report") {
        if (args.slice === "campaign") {
          return {
            ok: true,
            counter_id: "54918634",
            summary: {
              visits: 2350,
              users: 2100,
              bounce_rate: 18.4,
              page_depth: 3.45,
              avg_visit_duration_sec: 145,
            },
            rows: [
              {
                key: "101",
                dimension_name: "Бренд + Поиск",
                visits: 1720,
                users: 1550,
                bounce_rate: 15.2,
                page_depth: 3.8,
                avg_visit_duration_sec: 162,
                goals: { "111": { reaches: 88, conversion_rate: 5.12 } },
              },
            ],
          };
        }
        if (args.slice === "landing_page") {
          return {
            ok: true,
            counter_id: "54918634",
            rows: [
              {
                key: "https://example.ru/catalog",
                dimension_name: "https://example.ru/catalog",
                visits: 1400,
                bounce_rate: 14.5,
                page_depth: 4.1,
                avg_visit_duration_sec: 185,
                goals: { "111": { reaches: 75, conversion_rate: 5.36 } },
              },
            ],
          };
        }
      }

      throw new Error(`Unexpected tool: ${name}`);
    });

    const res = await runClientReport(client, {
      from: "2026-02-01",
      to: "2026-02-07",
      counterId: "54918634",
      goals: [111, 222],
      format: "md",
    });

    expect(res.output).toContain("# Client Performance Report");
    expect(res.output).toContain("Goal Conversions Breakdown");
    expect(res.output).toContain("111");
    expect(res.output).toContain("222");
    expect(res.output).toContain("Premium slot share:");
    expect(res.output).toContain("74.50%");
    expect(res.output).toContain("Metrika Behavioral & Landing Page Engagement");
    expect(res.output).toContain("https://example.ru/catalog");
    expect(res.output).toContain("3m 05s");
  });
});

describe("account-audit.mjs", () => {
  it("degrades gracefully when optional Metrika stages fail and still renders prioritized dossier", async () => {
    const client = createMockClient((name) => {
      if (name === "yandex_direct_account_health") {
        return {
          ok: true,
          currency: "RUB",
          summary: {
            campaigns_total: 2,
            active_campaigns_inspected: 2,
            alerts_count: 1,
            tight_budgets_count: 1,
          },
          alerts: [
            {
              severity: "high",
              code: "TIGHT_BUDGET",
              campaign_id: 101,
              campaign_name: "Main",
              message: "Budget too tight",
            },
          ],
          tight_budgets: [],
          warnings: [],
        };
      }
      if (name === "yandex_direct_audit_creatives") {
        return {
          ok: true,
          summary: {
            ads_checked: 20,
            moderation_issues: 1,
            completeness_gaps: 4,
            url_utm_issues: 2,
          },
          warnings: [],
        };
      }
      if (name === "yandex_direct_audit_keywords") {
        return {
          ok: true,
          summary: {
            keywords_checked: 80,
            exact_duplicate_groups: 2,
            exact_duplicate_keywords: 4,
            cannibalization_overlaps: 3,
            blocked_by_negatives: 1,
            rarely_served_ad_groups: 0,
          },
          warnings: [],
        };
      }
      if (name === "yandex_direct_audit_bids") {
        return {
          ok: true,
          target_volume: 95,
          summary_buckets: { managed: 70, under_target: 15, under_85: 5, zero: 1, overpaid: 2 },
          warnings: [],
        };
      }
      if (name === "yandex_direct_waste_audit") {
        return {
          ok: true,
          estimated_waste_summary: { search_queries_cost: 900, placements_cost: 0, keywords_cost: 300 },
          campaign_excluded_sites_capacity: [],
          warnings: [],
        };
      }
      if (name === "yandex_direct_metrika_reconcile") {
        throw new Error("Metrika OAuth token expired (401)");
      }
      if (name === "yandex_metrika_list_goals") {
        return { ok: false, status: 401, error: "Unauthorized Metrika access" };
      }
      throw new Error(`Unexpected tool: ${name}`);
    });

    const res = await runAccountAudit(client, {
      counterId: "54918634",
      from: "2026-01-01",
      to: "2026-01-30",
      format: "md",
    });

    expect(res.output).toContain("# Full Account Audit Dossier");
    expect(res.output).toContain("Critical Findings");
    expect(res.output).toContain("TIGHT_BUDGET");
    expect(res.output).toContain("blocked by own negative keywords");
    expect(res.output).toContain("Unavailable / Skipped");
    expect(res.warnings.some((w: string) => w.includes("Metrika OAuth token expired"))).toBe(true);
    expect(res.warnings.some((w: string) => w.includes("Unauthorized Metrika access"))).toBe(true);

    const jsonRes = await runAccountAudit(client, {
      counterId: "54918634",
      from: "2026-01-01",
      to: "2026-01-30",
      format: "json",
    });
    const parsed = JSON.parse(jsonRes.output);
    expect(parsed.findings.critical.length).toBeGreaterThanOrEqual(3);
    expect(parsed.findings.medium.length).toBeGreaterThanOrEqual(2);
    expect(parsed.findings.hygiene.length).toBeGreaterThanOrEqual(2);
  });
});

describe("CLI --help across all 5 scripts", () => {
  const scripts = [
    "triage-drop.mjs",
    "audit-bids.mjs",
    "cleanup-waste.mjs",
    "client-report.mjs",
    "account-audit.mjs",
  ];

  for (const script of scripts) {
    it(`${script} prints usage cleanly with exit code 0`, () => {
      const stdout = execFileSync(process.execPath, [resolve(SCRIPTS_DIR, script), "--help"], {
        encoding: "utf8",
      });
      expect(stdout).toContain(`Usage: ${script}`);
      expect(stdout).toContain("--format");
      expect(stdout).toContain("--account");
    });
  }
});
