import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockExecuteApiCall = vi.fn();

// Mock transitive dependencies that import @ohmy-seo/mcp-core subpaths
// (and wire executeApiCall for direct-update-budgets tests).
vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));
vi.mock("../src/lib/account-resolver.js", () => ({}));
vi.mock("../src/lib/csv-parser.js", () => ({}));
vi.mock("../src/lib/bundle-ledger.js", () => ({}));
vi.mock("../src/lib/payload-builder.js", () => ({}));

import { resolveDailyBudgetMicros } from "../src/lib/upload-pipeline.js";
import { runDirectUpdateBudgets } from "../src/tools/direct-update-budgets.js";

// ---------------------------------------------------------------------------
// Existing legacy tests — preserved unchanged
// ---------------------------------------------------------------------------

describe("resolveDailyBudgetMicros", () => {
  it("EUR budget passes through correctly: 8_500_000 micros stays 8_500_000 (not 8)", () => {
    const micros = resolveDailyBudgetMicros({ daily_budget_amount: 8_500_000 });
    expect(micros).toBe(8_500_000);
    // Verify the old Math.floor(/1_000_000) approach would have lost precision
    expect(micros).not.toBe(8);
  });

  it("deprecated daily_budget_rub still multiplies by 1_000_000: rub=100 → 100_000_000 micros", () => {
    const micros = resolveDailyBudgetMicros({ daily_budget_rub: 100 });
    expect(micros).toBe(100_000_000);
  });

  it("daily_budget_amount takes priority over daily_budget_rub when both present", () => {
    const micros = resolveDailyBudgetMicros({
      daily_budget_amount: 8_500_000,
      daily_budget_rub: 100,
    });
    expect(micros).toBe(8_500_000);
  });

  it("defaults to 0 micros when neither field is provided", () => {
    const micros = resolveDailyBudgetMicros({});
    expect(micros).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// runDirectUpdateBudgets tests
// ---------------------------------------------------------------------------

const SAMPLE_CAMPAIGNS = [
  {
    Id: 101,
    Name: "EPK Manual Search",
    Type: "UNIFIED_CAMPAIGN",
    DailyBudget: { Amount: 10_000_000, Mode: "STANDARD" },
    UnifiedCampaign: {
      BiddingStrategy: {
        Search: {
          BiddingStrategyType: "HIGHEST_POSITION",
          PlacementTypes: {
            SearchResults: "YES",
            ProductGallery: "NO",
            DynamicPlaces: "YES",
            Maps: "YES",
            SearchOrganizationList: "NO",
          },
        },
        Network: { BiddingStrategyType: "SERVING_OFF" },
      },
    },
  },
  {
    Id: 102,
    Name: "Classic Text Manual",
    Type: "TEXT_CAMPAIGN",
    DailyBudget: { Amount: 300_000_000, Mode: "STANDARD" },
    TextCampaign: {
      BiddingStrategy: {
        Search: {
          BiddingStrategyType: "HIGHEST_POSITION",
        },
        Network: { BiddingStrategyType: "SERVING_OFF" },
      },
    },
  },
  {
    Id: 103,
    Name: "EPK Auto Conversions",
    Type: "UNIFIED_CAMPAIGN",
    UnifiedCampaign: {
      BiddingStrategy: {
        Search: {
          BiddingStrategyType: "WB_MAXIMUM_CONVERSION_RATE",
          WbMaximumConversionRate: {
            WeeklySpendLimit: 25_000_000,
            GoalId: 777001,
            BidCeiling: 3_000_000,
          },
          PlacementTypes: {
            SearchResults: "YES",
            ProductGallery: "YES",
            DynamicPlaces: "NO",
            Maps: "NO",
            SearchOrganizationList: "NO",
          },
        },
        Network: { BiddingStrategyType: "NETWORK_DEFAULT" },
      },
    },
  },
];

function mockUsdCabinetAndCampaigns(
  updateHandler?: (req: { endpoint: string; body: Record<string, unknown> }) => unknown,
) {
  mockExecuteApiCall.mockImplementation(
    async (req: { endpoint: string; body: { method: string; params?: Record<string, unknown> } }) => {
      if (req.endpoint === "/json/v5/clients") {
        return {
          ok: true,
          status: 200,
          data: { result: { Clients: [{ Login: "usd-client", Currency: "USD" }] } },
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
                  Currency: "USD",
                  Properties: [
                    { Name: "MinimumDailyBudget", Value: "10000000" },
                    { Name: "MinimumWeeklySpendLimit", Value: "10000000" },
                  ],
                },
                {
                  Currency: "RUB",
                  Properties: [
                    { Name: "MinimumDailyBudget", Value: "300000000" },
                    { Name: "MinimumWeeklySpendLimit", Value: "300000000" },
                  ],
                },
              ],
            },
          },
        };
      }
      if (req.body.method === "get") {
        return {
          ok: true,
          status: 200,
          data: { result: { Campaigns: SAMPLE_CAMPAIGNS } },
        };
      }
      if (req.body.method === "update" && updateHandler) {
        return updateHandler({ endpoint: req.endpoint, body: req.body });
      }
      return {
        ok: true,
        status: 200,
        data: { result: { UpdateResults: [] } },
      };
    },
  );
}

describe("runDirectUpdateBudgets", () => {
  const origGlobalFlag = process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS;
  const origDirectFlag = process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;

  beforeEach(() => {
    mockExecuteApiCall.mockReset();
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origGlobalFlag === undefined) delete process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS;
    else process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = origGlobalFlag;
    if (origDirectFlag === undefined) delete process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;
    else process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = origDirectFlag;
  });

  it("legacy single-amount daily budget remains backward-compatible even without /clients or /dictionaries mocks", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    mockExecuteApiCall.mockImplementation(async (req: { endpoint: string; body: { method: string } }) => {
      if (req.body.method === "update") {
        return {
          ok: true,
          status: 200,
          data: { result: { UpdateResults: [{ Id: 101 }] } },
        };
      }
      // Deliberately return undefined to simulate legacy tests that only mock update
      return undefined;
    });

    const res = await runDirectUpdateBudgets({
      campaign_ids: [101],
      daily_budget_micros: 15_000_000,
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BUDGET-LIVE:default:101:15000000",
    });

    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.updated).toBe(true);
    expect(parsed.daily_budget_micros).toBe(15_000_000);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0].ok).toBe(true);
    // Deprecation warning for DailyBudget (10179) + soft currency warning surfaced
    expect(parsed.warnings.some((w: string) => w.includes("10179"))).toBe(true);
    expect(consoleSpy).not.toHaveBeenCalled();

    const updateCalls = mockExecuteApiCall.mock.calls.filter(
      (c) => c[0]?.body?.method === "update",
    );
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0][0].endpoint).toBe("/json/v501/campaigns");
    expect(updateCalls[0][0].body.params.Campaigns).toEqual([
      { Id: 101, DailyBudget: { Amount: 15_000_000, Mode: "STANDARD" } },
    ]);
  });

  it("preserves MISSING_CONFIRM and ACK_MISMATCH errors on legacy confirm/ack gate calls", async () => {
    const missingConfirm = await runDirectUpdateBudgets({
      campaign_ids: [200, 100],
      daily_budget_micros: 12_000_000,
      confirm: false,
      acknowledge_live: "I-UNDERSTAND-BUDGET-LIVE:default:100,200:12000000",
    });
    const body1 = JSON.parse(missingConfirm.content[0].text);
    expect(body1.error).toBe("MISSING_CONFIRM");
    expect(body1.expected_ack).toBe("I-UNDERSTAND-BUDGET-LIVE:default:100,200:12000000");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    const ackMismatch = await runDirectUpdateBudgets({
      campaign_ids: [200, 100],
      daily_budget_micros: 12_000_000,
      confirm: true,
      acknowledge_live: "WRONG-ACK",
    });
    const body2 = JSON.parse(ackMismatch.content[0].text);
    expect(body2.error).toBe("ACK_MISMATCH");
    expect(body2.expected_ack).toBe("I-UNDERSTAND-BUDGET-LIVE:default:100,200:12000000");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();
  });

  it("dry-run preview on updates[] returns before -> after + expected_ack with ZERO write calls", async () => {
    delete process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS;
    delete process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;

    mockUsdCabinetAndCampaigns();

    const res = await runDirectUpdateBudgets({
      account: "prod",
      updates: [
        { campaign_id: 103, weekly_budget: 80 }, // 80_000_000 micros
        { campaign_id: 101, weekly_budget_micros: 50_000_000 },
        { campaign_id: 102, weekly_budget: 35.5 }, // 35_500_000 micros
      ],
    });

    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.dry_run).toBe(true);
    expect(parsed.currency).toBe("USD");
    expect(parsed.total_budget_micros).toBe(165_500_000);
    expect(parsed.expected_ack).toBe("I-UNDERSTAND-BUDGET-LIVE:prod:101,102,103:165500000");
    expect(parsed.preview).toHaveLength(3);

    expect(parsed.preview[0]).toMatchObject({
      campaign_id: 103,
      campaign_type: "UNIFIED_CAMPAIGN",
      endpoint: "/json/v501/campaigns",
      budget_type: "weekly",
      strategy_type: "WB_MAXIMUM_CONVERSION_RATE",
      before: { weekly_spend_limit_micros: 25_000_000 },
      after: { weekly_spend_limit_micros: 80_000_000 },
      before_amount: 25,
      after_amount: 80,
      status: "ready",
    });

    expect(parsed.preview[1]).toMatchObject({
      campaign_id: 101,
      campaign_type: "UNIFIED_CAMPAIGN",
      endpoint: "/json/v501/campaigns",
      before: { daily_budget_micros: 10_000_000, weekly_spend_limit_micros: null },
      after: { weekly_spend_limit_micros: 50_000_000 },
      status: "ready",
    });

    expect(parsed.preview[2]).toMatchObject({
      campaign_id: 102,
      campaign_type: "TEXT_CAMPAIGN",
      endpoint: "/json/v5/campaigns",
      after: { weekly_spend_limit_micros: 35_500_000 },
      after_amount: 35.5,
      status: "ready",
    });

    const writeCalls = mockExecuteApiCall.mock.calls.filter(
      (c) => c[0]?.body?.method === "update",
    );
    expect(writeCalls).toHaveLength(0);
  });

  it("batches 3 distinct weekly updates: routes UNIFIED_CAMPAIGN to v501 and TEXT_CAMPAIGN to v5, preserving GoalId and PlacementTypes", async () => {
    const updateCalls: Array<{ endpoint: string; campaigns: Array<Record<string, unknown>> }> = [];

    mockUsdCabinetAndCampaigns(({ endpoint, body }) => {
      const campaigns = (body.params as { Campaigns: Array<Record<string, unknown>> }).Campaigns;
      updateCalls.push({ endpoint, campaigns });
      return {
        ok: true,
        status: 200,
        data: {
          result: {
            UpdateResults: campaigns.map((c) => ({ Id: c.Id, Errors: [], Warnings: [] })),
          },
        },
      };
    });

    const res = await runDirectUpdateBudgets({
      account: "usd-acc",
      updates: [
        { campaign_id: 101, weekly_budget_micros: 40_000_000 },
        { campaign_id: 102, weekly_budget: 25 },
        { campaign_id: 103, weekly_budget_micros: 90_000_000 },
      ],
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BUDGET-LIVE:usd-acc:101,102,103:155000000",
    });

    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.updated).toBe(true);
    expect(parsed.total_budget_micros).toBe(155_000_000);
    expect(parsed.results.map((r: { campaign_id: number; ok: boolean }) => [r.campaign_id, r.ok])).toEqual([
      [101, true],
      [102, true],
      [103, true],
    ]);

    expect(updateCalls).toHaveLength(2);
    const v501Call = updateCalls.find((c) => c.endpoint === "/json/v501/campaigns")!;
    const v5Call = updateCalls.find((c) => c.endpoint === "/json/v5/campaigns")!;

    expect(v501Call.campaigns).toHaveLength(2);
    expect(v5Call.campaigns).toHaveLength(1);

    // 101: UNIFIED_CAMPAIGN HIGHEST_POSITION -> HighestPosition.WeeklySpendLimit + PlacementTypes preserved
    expect(v501Call.campaigns[0]).toEqual({
      Id: 101,
      UnifiedCampaign: {
        BiddingStrategy: {
          Search: {
            BiddingStrategyType: "HIGHEST_POSITION",
            HighestPosition: { WeeklySpendLimit: 40_000_000 },
            PlacementTypes: {
              SearchResults: "YES",
              ProductGallery: "NO",
              DynamicPlaces: "YES",
              Maps: "YES",
              SearchOrganizationList: "NO",
            },
          },
          Network: { BiddingStrategyType: "SERVING_OFF" },
        },
      },
    });

    // 103: UNIFIED_CAMPAIGN WB_MAXIMUM_CONVERSION_RATE -> GoalId, BidCeiling, PlacementTypes preserved
    expect(v501Call.campaigns[1]).toEqual({
      Id: 103,
      UnifiedCampaign: {
        BiddingStrategy: {
          Search: {
            BiddingStrategyType: "WB_MAXIMUM_CONVERSION_RATE",
            WbMaximumConversionRate: {
              WeeklySpendLimit: 90_000_000,
              GoalId: 777001,
              BidCeiling: 3_000_000,
            },
            PlacementTypes: {
              SearchResults: "YES",
              ProductGallery: "YES",
              DynamicPlaces: "NO",
              Maps: "NO",
              SearchOrganizationList: "NO",
            },
          },
          Network: { BiddingStrategyType: "NETWORK_DEFAULT" },
        },
      },
    });

    // 102: TEXT_CAMPAIGN HIGHEST_POSITION -> TextCampaign on /json/v5/campaigns
    expect(v5Call.campaigns[0]).toEqual({
      Id: 102,
      TextCampaign: {
        BiddingStrategy: {
          Search: {
            BiddingStrategyType: "HIGHEST_POSITION",
            HighestPosition: { WeeklySpendLimit: 25_000_000 },
          },
          Network: { BiddingStrategyType: "SERVING_OFF" },
        },
      },
    });
  });

  it("rejects updates below currency MinimumWeeklySpendLimit (USD and RUB) with ZERO write calls", async () => {
    // 1. USD floor: 10_000_000 micros ($10)
    mockUsdCabinetAndCampaigns();
    const usdRes = await runDirectUpdateBudgets({
      updates: [{ campaign_id: 101, weekly_budget: 5 }], // $5 < $10 floor
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BUDGET-LIVE:default:101:5000000",
    });
    const usdBody = JSON.parse(usdRes.content[0].text);
    expect(usdBody.error).toBe("BELOW_CURRENCY_MINIMUM");
    expect(usdBody.currency).toBe("USD");
    expect(usdBody.violations).toEqual([
      {
        campaign_id: 101,
        budget_type: "weekly",
        requested_micros: 5_000_000,
        requested_amount: 5,
        minimum_micros: 10_000_000,
        minimum_amount: 10,
        currency: "USD",
      },
    ]);
    expect(mockExecuteApiCall.mock.calls.filter((c) => c[0]?.body?.method === "update")).toHaveLength(0);

    // 2. RUB floor: 300_000_000 micros (300 RUB)
    mockExecuteApiCall.mockReset();
    mockExecuteApiCall.mockImplementation(async (req: { endpoint: string }) => {
      if (req.endpoint === "/json/v5/clients") {
        return {
          ok: true,
          status: 200,
          data: { result: { Clients: [{ Login: "rub-client", Currency: "RUB" }] } },
        };
      }
      return {
        ok: true,
        status: 200,
        data: {
          result: {
            Currencies: [
              {
                Currency: "RUB",
                Properties: [
                  { Name: "MinimumDailyBudget", Value: "300000000" },
                  { Name: "MinimumWeeklySpendLimit", Value: "300000000" },
                ],
              },
            ],
          },
        },
      };
    });

    const rubRes = await runDirectUpdateBudgets({
      updates: [{ campaign_id: 102, weekly_budget_micros: 150_000_000 }], // 150 RUB < 300 RUB
    });
    const rubBody = JSON.parse(rubRes.content[0].text);
    expect(rubBody.error).toBe("BELOW_CURRENCY_MINIMUM");
    expect(rubBody.currency).toBe("RUB");
    expect(rubBody.violations[0].minimum_micros).toBe(300_000_000);
    expect(mockExecuteApiCall.mock.calls.filter((c) => c[0]?.body?.method === "update")).toHaveLength(0);
  });

  it("enforces confirm + acknowledge_live + env flags on live batch write", async () => {
    const resMissingAck = await runDirectUpdateBudgets({
      account: "prod",
      updates: [{ campaign_id: 101, weekly_budget_micros: 20_000_000 }],
      confirm: true,
    });
    const body1 = JSON.parse(resMissingAck.content[0].text);
    expect(body1.error).toBe("ACK_MISMATCH");
    expect(body1.expected_ack).toBe("I-UNDERSTAND-BUDGET-LIVE:prod:101:20000000");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();

    delete process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;
    const resMissingFlag = await runDirectUpdateBudgets({
      account: "prod",
      updates: [{ campaign_id: 101, weekly_budget_micros: 20_000_000 }],
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BUDGET-LIVE:prod:101:20000000",
    });
    const body2 = JSON.parse(resMissingFlag.content[0].text);
    expect(body2.error).toBe("MISSING_PLATFORM_FLAG");
    expect(body2.expected_ack).toBe("I-UNDERSTAND-BUDGET-LIVE:prod:101:20000000");
    expect(mockExecuteApiCall).not.toHaveBeenCalled();
  });

  it("surfaces Direct UpdateResults[].Warnings (code 10179) and marks campaign ok: false on UpdateResults[].Errors", async () => {
    mockUsdCabinetAndCampaigns(({ body }) => {
      const campaigns = (body.params as { Campaigns: Array<{ Id: number }> }).Campaigns;
      return {
        ok: true,
        status: 200,
        data: {
          result: {
            UpdateResults: campaigns.map((c) => {
              if (c.Id === 101) {
                return {
                  Id: 101,
                  Warnings: [
                    {
                      Code: 10179,
                      Message: "DailyBudget is deprecated",
                      Details: "Use WeeklySpendLimit instead",
                    },
                  ],
                  Errors: [],
                };
              }
              return {
                Id: 103,
                Errors: [
                  {
                    Code: 5000,
                    Message: "Invalid WeeklySpendLimit",
                    Details: "Strategy requires higher limit",
                  },
                ],
              };
            }),
          },
        },
      };
    });

    const res = await runDirectUpdateBudgets({
      updates: [
        { campaign_id: 101, daily_budget_micros: 15_000_000, budget_mode: "DISTRIBUTED" },
        { campaign_id: 103, weekly_budget_micros: 20_000_000 },
      ],
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-BUDGET-LIVE:default:101,103:35000000",
    });

    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.updated).toBe(false);
    expect(parsed.results).toHaveLength(2);

    expect(parsed.results[0].campaign_id).toBe(101);
    expect(parsed.results[0].ok).toBe(true);
    expect(parsed.results[0].warnings).toEqual([
      {
        Code: 10179,
        Message: "DailyBudget is deprecated",
        Details: "Use WeeklySpendLimit instead",
      },
    ]);

    expect(parsed.results[1].campaign_id).toBe(103);
    expect(parsed.results[1].ok).toBe(false);
    expect(parsed.results[1].errors).toEqual([
      {
        Code: 5000,
        Message: "Invalid WeeklySpendLimit",
        Details: "Strategy requires higher limit",
      },
    ]);

    expect(parsed.warnings.some((w: string) => w.includes("10179"))).toBe(true);
    expect(parsed.warnings.some((w: string) => w.includes("DailyBudget is deprecated"))).toBe(true);
  });

  it("supports MANUAL_CPM ManualCpm.WeeklySpendLimit and campaign_ids + weekly_budget_micros total ack", async () => {
    const updateCalls: Array<{ endpoint: string; campaigns: Array<Record<string, unknown>> }> = [];
    mockExecuteApiCall.mockImplementation(
      async (req: { endpoint: string; body: { method: string; params?: Record<string, unknown> } }) => {
        if (req.endpoint === "/json/v5/clients") {
          return { ok: true, status: 200, data: { result: { Clients: [{ Login: "usd", Currency: "USD" }] } } };
        }
        if (req.endpoint === "/json/v5/dictionaries") {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                Currencies: [
                  {
                    Currency: "USD",
                    Properties: [{ Name: "MinimumWeeklySpendLimit", Value: "10000000" }],
                  },
                ],
              },
            },
          };
        }
        if (req.body.method === "get") {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                Campaigns: [
                  {
                    Id: 201,
                    Type: "UNIFIED_CAMPAIGN",
                    UnifiedCampaign: {
                      BiddingStrategy: {
                        Search: { BiddingStrategyType: "MANUAL_CPM" },
                        Network: { BiddingStrategyType: "SERVING_OFF" },
                      },
                    },
                  },
                  {
                    Id: 202,
                    Type: "UNIFIED_CAMPAIGN",
                    UnifiedCampaign: {
                      BiddingStrategy: {
                        Search: { BiddingStrategyType: "AVERAGE_CPC", AverageCpc: { AverageCpc: 500_000 } },
                        Network: { BiddingStrategyType: "NETWORK_DEFAULT" },
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        const campaigns = (req.body.params as { Campaigns: Array<Record<string, unknown>> }).Campaigns;
        updateCalls.push({ endpoint: req.endpoint, campaigns });
        return {
          ok: true,
          status: 200,
          data: { result: { UpdateResults: campaigns.map((c) => ({ Id: c.Id, Errors: [] })) } },
        };
      },
    );

    // Dry-run first checks total_budget_micros ack format (2 * 25_000_000 = 50_000_000)
    const dryRes = await runDirectUpdateBudgets({
      campaign_ids: [202, 201],
      weekly_budget_micros: 25_000_000,
    });
    const dryBody = JSON.parse(dryRes.content[0].text);
    expect(dryBody.dry_run).toBe(true);
    expect(dryBody.expected_ack).toBe("I-UNDERSTAND-BUDGET-LIVE:default:201,202:50000000");

    // Live execution with expected_ack
    const liveRes = await runDirectUpdateBudgets({
      campaign_ids: [202, 201],
      weekly_budget_micros: 25_000_000,
      confirm: true,
      acknowledge_live: dryBody.expected_ack,
    });
    const liveBody = JSON.parse(liveRes.content[0].text);
    expect(liveBody.updated).toBe(true);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].campaigns[0]).toEqual({
      Id: 202,
      UnifiedCampaign: {
        BiddingStrategy: {
          Search: {
            BiddingStrategyType: "AVERAGE_CPC",
            AverageCpc: { AverageCpc: 500_000, WeeklySpendLimit: 25_000_000 },
          },
          Network: { BiddingStrategyType: "NETWORK_DEFAULT" },
        },
      },
    });
    expect(updateCalls[0].campaigns[1]).toEqual({
      Id: 201,
      UnifiedCampaign: {
        BiddingStrategy: {
          Search: {
            BiddingStrategyType: "MANUAL_CPM",
            ManualCpm: { WeeklySpendLimit: 25_000_000 },
          },
          Network: { BiddingStrategyType: "SERVING_OFF" },
        },
      },
    });
  });

  it("rejects invalid update payloads (mixing daily + weekly on one item or duplicate campaign_ids)", async () => {
    await expect(
      runDirectUpdateBudgets({
        updates: [{ campaign_id: 101, weekly_budget_micros: 10_000_000, daily_budget_micros: 10_000_000 }],
      }),
    ).rejects.toThrow();

    await expect(
      runDirectUpdateBudgets({
        updates: [
          { campaign_id: 101, weekly_budget_micros: 10_000_000 },
          { campaign_id: 101, weekly_budget_micros: 20_000_000 },
        ],
      }),
    ).rejects.toThrow();
  });
});
