import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockExecuteApiCall = vi.fn();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

import {
  DirectAuditKeywordsInputSchema,
  runDirectAuditKeywords,
} from "../src/tools/direct-audit-keywords.js";
import {
  DirectAuditCreativesInputSchema,
  runDirectAuditCreatives,
} from "../src/tools/direct-audit-creatives.js";
import {
  DirectListRetargetingInputSchema,
  runDirectListRetargeting,
} from "../src/tools/direct-list-retargeting.js";
import {
  DirectListClientsInputSchema,
  runDirectListClients,
} from "../src/tools/direct-list-clients.js";
import {
  DirectDictionariesInputSchema,
  runDirectDictionaries,
} from "../src/tools/direct-dictionaries.js";

function parseTextContent(res: { content: Array<{ type: string; text: string }> }) {
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

const originalLogLevel = process.env.LOG_LEVEL;
const originalDebug = process.env.DEBUG;

describe("direct audit & reference tools", () => {
  beforeEach(() => {
    mockExecuteApiCall.mockReset();
    process.env.LOG_LEVEL = "error";
    delete process.env.DEBUG;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = originalLogLevel;
    if (originalDebug === undefined) delete process.env.DEBUG;
    else process.env.DEBUG = originalDebug;
  });

  // -------------------------------------------------------------------------
  // 1. audit_keywords
  // -------------------------------------------------------------------------
  describe("runDirectAuditKeywords", () => {
    it("exports DirectAuditKeywordsInputSchema", () => {
      const parsed = DirectAuditKeywordsInputSchema.parse({});
      expect(parsed.top_n).toBe(50);
    });

    it("detects exact duplicates, cannibalization (respecting cross-negatives), negative self-blocking, and rarely_served", async () => {
      mockExecuteApiCall.mockImplementation(async (opts: { endpoint: string; body: { params: Record<string, unknown> } }) => {
        if (opts.endpoint === "/json/v5/campaigns") {
          expect(opts.body.params.SelectionCriteria).toEqual({ States: ["ON"] });
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                Campaigns: [
                  {
                    Id: 100,
                    Name: "Search Main",
                    State: "ON",
                    NegativeKeywords: { Items: ["бесплатно", "своими руками"] },
                  },
                ],
              },
            },
          };
        }
        if (opts.endpoint === "/json/v5/adgroups") {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                AdGroups: [
                  {
                    Id: 10,
                    Name: "Group Broad",
                    CampaignId: 100,
                    ServingStatus: "ELIGIBLE",
                    NegativeKeywords: { Items: ["оптом"] },
                  },
                  {
                    Id: 11,
                    Name: "Group Exact",
                    CampaignId: 100,
                    ServingStatus: "RARELY_SERVED",
                    NegativeKeywords: { Items: ["ремонт"] },
                  },
                  {
                    Id: 12,
                    Name: "Group CrossNegated",
                    CampaignId: 100,
                    ServingStatus: "ELIGIBLE",
                    NegativeKeywords: { Items: ["недорого"] },
                  },
                ],
              },
            },
          };
        }
        if (opts.endpoint === "/json/v5/keywords") {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                Keywords: [
                  // Autotargeting placeholders must be ignored
                  { Id: 1, AdGroupId: 10, CampaignId: 100, Keyword: "---autotargeting", State: "ON" },
                  { Id: 2, AdGroupId: 11, CampaignId: 100, Keyword: "-autotargeting", State: "ON" },
                  // Exact duplicate across groups 10 and 11 (operators stripped, sorted)
                  { Id: 3, AdGroupId: 10, CampaignId: 100, Keyword: "[!купить +диван]", State: "ON", ServingStatus: "ELIGIBLE" },
                  { Id: 4, AdGroupId: 11, CampaignId: 100, Keyword: "\"диван купить\"", State: "ON", ServingStatus: "RARELY_SERVED" },
                  // Narrower phrase in group 11: cannibalized by group 10 ("купить диван"), NOT by group 12 ("купить диван -недорого" via group negative)
                  { Id: 5, AdGroupId: 11, CampaignId: 100, Keyword: "купить диван недорого", State: "ON", ServingStatus: "RARELY_SERVED" },
                  { Id: 6, AdGroupId: 12, CampaignId: 100, Keyword: "купить диван", State: "ON", ServingStatus: "ELIGIBLE" },
                  // Blocked by campaign negative ("бесплатно") and multi-word campaign negative ("своими руками")
                  { Id: 7, AdGroupId: 10, CampaignId: 100, Keyword: "скачать каталог бесплатно", State: "ON" },
                  { Id: 8, AdGroupId: 10, CampaignId: 100, Keyword: "ремонт дивана своими руками", State: "ON" },
                  // Blocked by ad-group negative ("оптом" in group 10)
                  { Id: 9, AdGroupId: 10, CampaignId: 100, Keyword: "диваны оптом", State: "ON" },
                  // Paused keyword should NOT be flagged in active checks
                  { Id: 10, AdGroupId: 11, CampaignId: 100, Keyword: "диван бесплатно", State: "OFF" },
                ],
              },
            },
          };
        }
        throw new Error(`Unexpected endpoint: ${opts.endpoint}`);
      });

      const raw = await runDirectAuditKeywords({ account: "main", client_login: "sub" });
      const res = parseTextContent(raw);

      expect(res.ok).toBe(true);
      expect(res.summary).toEqual({
        campaigns_checked: 1,
        ad_groups_checked: 3,
        keywords_checked: 10,
        active_keywords: 9,
        exact_duplicate_groups: 1,
        exact_duplicate_keywords: 3,
        cannibalization_overlaps: 1,
        blocked_by_negatives: 3,
        rarely_served_ad_groups: 1,
        rarely_served_keywords: 2,
      });

      const duplicates = res.exact_duplicates as Array<{ normalized_phrase: string; occurrences: unknown[] }>;
      expect(duplicates).toHaveLength(1);
      expect(duplicates[0]!.normalized_phrase).toBe("диван купить");
      expect(duplicates[0]!.occurrences).toHaveLength(3);

      const blocked = res.blocked_by_negatives as Array<{ keyword_id: number; level: string; negative_keyword: string }>;
      expect(blocked).toHaveLength(3);
      expect(blocked.map((b) => [b.keyword_id, b.level, b.negative_keyword])).toEqual([
        [7, "campaign", "бесплатно"],
        [8, "campaign", "своими руками"],
        [9, "ad_group", "оптом"],
      ]);

      const rarely = res.rarely_served as {
        ad_groups: { count: number; total: number; share_pct: number };
        keywords: { count: number; total: number; share_pct: number };
      };
      expect(rarely.ad_groups.count).toBe(1);
      expect(rarely.ad_groups.total).toBe(3);
      expect(rarely.ad_groups.share_pct).toBeCloseTo(33.33, 2);
      expect(rarely.keywords.count).toBe(2);
      expect(rarely.keywords.total).toBe(10);
      expect(rarely.keywords.share_pct).toBe(20);
    });

    it("detects cannibalization only when cross-negation is absent (inline or group)", async () => {
      mockExecuteApiCall.mockImplementation(async (opts: { endpoint: string }) => {
        if (opts.endpoint === "/json/v5/campaigns") {
          return { ok: true, status: 200, data: { result: { Campaigns: [{ Id: 1, State: "ON" }] } } };
        }
        if (opts.endpoint === "/json/v5/adgroups") {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                AdGroups: [
                  { Id: 10, CampaignId: 1, NegativeKeywords: { Items: [] } },
                  { Id: 11, CampaignId: 1, NegativeKeywords: { Items: [] } },
                  { Id: 12, CampaignId: 1, NegativeKeywords: { Items: [] } },
                  { Id: 13, CampaignId: 1, NegativeKeywords: { Items: ["москва"] } },
                ],
              },
            },
          };
        }
        if (opts.endpoint === "/json/v5/keywords") {
          return {
            ok: true,
            status: 200,
            data: {
              result: {
                Keywords: [
                  // Group 10: unnegated broader phrase -> cannibalizes Group 11
                  { Id: 1, AdGroupId: 10, CampaignId: 1, Keyword: "купить диван", State: "ON" },
                  // Group 11: narrower phrase
                  { Id: 2, AdGroupId: 11, CampaignId: 1, Keyword: "купить диван москва", State: "ON" },
                  // Group 12: inline cross-negation -> should NOT cannibalize Group 11
                  { Id: 3, AdGroupId: 12, CampaignId: 1, Keyword: "купить диван -москва", State: "ON" },
                  // Group 13: group-level cross-negation -> should NOT cannibalize Group 11
                  { Id: 4, AdGroupId: 13, CampaignId: 1, Keyword: "купить диван", State: "ON" },
                ],
              },
            },
          };
        }
        throw new Error(`Unexpected endpoint: ${opts.endpoint}`);
      });

      const res = parseTextContent(await runDirectAuditKeywords({ campaign_ids: [1] }));
      expect(res.ok).toBe(true);
      const overlaps = res.cannibalization_overlaps as Array<{
        broader_keyword_id: number;
        narrower_keyword_id: number;
        missing_cross_negatives: string[];
      }>;
      expect(overlaps).toHaveLength(1);
      expect(overlaps[0]).toMatchObject({
        broader_keyword_id: 1,
        narrower_keyword_id: 2,
        missing_cross_negatives: ["москва"],
      });
    });
  });

  // -------------------------------------------------------------------------
  // 2. audit_creatives
  // -------------------------------------------------------------------------
  describe("runDirectAuditCreatives", () => {
    it("exports DirectAuditCreativesInputSchema", () => {
      const parsed = DirectAuditCreativesInputSchema.parse({});
      expect(parsed.top_n).toBe(50);
    });

    it("scores combinatorial pool fill, preserves 19-digit string ad_id, flags moderation and URL/UTM issues", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Ads: [
              {
                Id: "1914841739704982433",
                AdGroupId: 10,
                CampaignId: 100,
                Type: "RESPONSIVE_AD",
                Status: "REJECTED",
                State: "ON",
                StatusClarification: "Disallowed punctuation",
                ResponsiveAd: {
                  Titles: ["T1", "T2"],
                  Texts: ["Body 1"],
                  Href: "http://example.com/landing",
                  AdImageHashes: [],
                  SitelinkSetId: null,
                  AdExtensionIds: [],
                  VideoExtensionIds: [],
                  BusinessId: null,
                },
              },
              {
                Id: "1914841739704982999",
                AdGroupId: 11,
                CampaignId: 100,
                Type: "RESPONSIVE_AD",
                Status: "ACCEPTED",
                State: "ON",
                ResponsiveAd: {
                  Titles: ["T1", "T2", "T3", "T4", "T5", "T6", "T7"],
                  Texts: ["X1", "X2", "X3"],
                  Href: "https://example.com/?utm_source=yandex&utm_medium=cpc",
                  AdImageHashes: ["h1", "h2", "h3", "h4", "h5"],
                  SitelinkSetId: 555,
                  AdExtensionIds: [11, 12],
                  VideoExtensionIds: [901],
                  BusinessId: 777,
                },
              },
              {
                Id: "1914841739704983001",
                AdGroupId: 12,
                CampaignId: 100,
                Type: "TEXT_AD",
                Status: "ACCEPTED",
                State: "SUSPENDED",
                TextAd: {
                  Title: "Classic",
                  Text: "Classic text",
                  Href: "https://example.com/no-utm",
                },
              },
            ],
          },
        },
      });

      const raw = await runDirectAuditCreatives({ campaign_ids: [100] });
      const res = parseTextContent(raw);

      expect(res.ok).toBe(true);
      expect(res.summary).toEqual({
        campaigns_checked: 1,
        ads_checked: 3,
        responsive_ads_checked: 2,
        moderation_issues: 2,
        completeness_gaps: 1,
        url_utm_issues: 2,
        api_version: "v501",
      });

      const mod = res.moderation_issues as Array<{ ad_id: unknown; status_clarification: string | null }>;
      expect(typeof mod[0]!.ad_id).toBe("string");
      expect(mod[0]!.ad_id).toBe("1914841739704982433");
      expect(mod[0]!.status_clarification).toBe("Disallowed punctuation");
      expect(mod[1]!.ad_id).toBe("1914841739704983001");

      const gaps = res.completeness_gaps as Array<{
        ad_id: string;
        pool_fill: Record<string, unknown>;
        gaps: string[];
      }>;
      expect(gaps).toHaveLength(1);
      expect(gaps[0]!.ad_id).toBe("1914841739704982433");
      expect(gaps[0]!.pool_fill).toMatchObject({
        titles: "2/7",
        texts: "1/3",
        images: "0/5",
        videos: "0/6",
        has_sitelinks: false,
        has_callouts: false,
        has_business_id: false,
      });
      expect(gaps[0]!.gaps).toEqual([
        "low_titles (<3)",
        "low_texts (<2)",
        "no_images",
        "missing_sitelinks",
        "missing_callouts",
      ]);

      const urlIssues = res.url_utm_issues as Array<{ ad_id: string; issues: string[]; note?: string }>;
      expect(urlIssues).toHaveLength(2);
      expect(urlIssues[0]).toMatchObject({
        ad_id: "1914841739704982433",
        issues: ["non_https", "missing_utm"],
        note: "no utm in Href; check TrackingParams",
      });
      expect(urlIssues[1]).toMatchObject({
        ad_id: "1914841739704983001",
        issues: ["missing_utm"],
        note: "no utm in Href; check TrackingParams",
      });
    });

    it("falls back to /json/v5/ads when /json/v501/ads fails on classic-only accounts", async () => {
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: false,
          status: 200,
          body: { error: { error_code: 3500, error_string: "Unsupported v501" } },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            result: {
              Ads: [
                {
                  Id: 5001,
                  AdGroupId: 20,
                  CampaignId: 200,
                  Type: "TEXT_AD",
                  Status: "ACCEPTED",
                  State: "ON",
                  TextAd: { Title: "Hi", Text: "There" },
                },
              ],
            },
          },
        });

      const res = parseTextContent(await runDirectAuditCreatives({ campaign_ids: [200] }));
      expect(res.ok).toBe(true);
      expect((res.summary as { api_version: string }).api_version).toBe("v5");
      expect(mockExecuteApiCall).toHaveBeenCalledTimes(2);
      expect(mockExecuteApiCall.mock.calls[0]![0].endpoint).toBe("/json/v501/ads");
      expect(mockExecuteApiCall.mock.calls[1]![0].endpoint).toBe("/json/v5/ads");
      expect((res.url_utm_issues as Array<{ ad_id: string; issues: string[] }>)[0]).toMatchObject({
        ad_id: "5001",
        issues: ["missing_href"],
      });
    });
  });

  // -------------------------------------------------------------------------
  // 3. list_retargeting
  // -------------------------------------------------------------------------
  describe("runDirectListRetargeting", () => {
    it("exports DirectListRetargetingInputSchema", () => {
      const parsed = DirectListRetargetingInputSchema.parse({});
      expect(parsed.limit).toBe(100);
    });

    it("lists retargeting lists via /json/v5/retargetinglists", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            RetargetingLists: [
              {
                Id: 4001,
                Name: "Cart abandoners",
                Type: "RETARGETING",
                Description: "Visited cart without order",
                Rules: [{ Type: "ALL", Arguments: [{ MembershipLifeSpan: 30, ExternalId: 123 }] }],
                AvailableForTargetsInAdGroupTypes: ["TEXT_AD_GROUP"],
              },
            ],
          },
        },
      });

      const raw = await runDirectListRetargeting({
        types: ["RETARGETING"],
        ids: [4001],
        account: "acc",
        client_login: "sub",
      });
      const res = parseTextContent(raw);

      expect(res.ok).toBe(true);
      expect(res.count).toBe(1);
      expect(res.truncated).toBe(false);
      expect((res.retargeting_lists as Array<{ Id: number }>)[0]!.Id).toBe(4001);
      expect(mockExecuteApiCall).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "/json/v5/retargetinglists",
          account: "acc",
          client_login: "sub",
          body: {
            method: "get",
            params: {
              FieldNames: ["Id", "Name", "Type", "Description", "Rules", "AvailableForTargetsInAdGroupTypes"],
              SelectionCriteria: { Ids: [4001], Types: ["RETARGETING"] },
              Page: { Limit: 100 },
            },
          },
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // 4. list_clients
  // -------------------------------------------------------------------------
  describe("runDirectListClients", () => {
    it("exports DirectListClientsInputSchema", () => {
      const parsed = DirectListClientsInputSchema.parse({});
      expect(parsed.limit).toBe(100);
    });

    it("lists agency clients and filters by query", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Clients: [
              { Login: "alpha-shop", ClientInfo: "Alpha Store", Currency: "RUB", Archived: "NO" },
              { Login: "beta-clinic", ClientInfo: "Beta Medical", Currency: "USD", Archived: "NO" },
            ],
          },
        },
      });

      const res = parseTextContent(await runDirectListClients({ archived: "NO", query: "beta" }));
      expect(res.ok).toBe(true);
      expect(res.account_kind).toBe("agency");
      expect(res.count).toBe(1);
      expect((res.clients as Array<{ Login: string }>)[0]!.Login).toBe("beta-clinic");
    });

    it("falls back to /json/v5/clients on Direct error code 53/58/152 or empty agency list", async () => {
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: false,
          status: 200,
          body: { error: { error_code: 53, error_string: "Not an agency" } },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            result: {
              Clients: [{ Login: "solo-advertiser", ClientInfo: "Solo LLC", Currency: "RUB", Archived: "NO" }],
            },
          },
        });

      const res1 = parseTextContent(await runDirectListClients({}));
      expect(res1.ok).toBe(true);
      expect(res1.account_kind).toBe("direct");
      expect(res1.count).toBe(1);
      expect(mockExecuteApiCall.mock.calls[1]![0]).toMatchObject({
        endpoint: "/json/v5/clients",
        body: {
          method: "get",
          params: { FieldNames: ["Login", "ClientInfo", "Currency", "Archived", "Type"] },
        },
      });

      mockExecuteApiCall.mockReset();
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { Clients: [] } },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            result: {
              Clients: [{ Login: "direct-only", Currency: "USD" }],
            },
          },
        });

      const res2 = parseTextContent(await runDirectListClients({}));
      expect(res2.ok).toBe(true);
      expect(res2.account_kind).toBe("direct");
      expect(res2.count).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // 5. dictionaries
  // -------------------------------------------------------------------------
  describe("runDirectDictionaries", () => {
    it("exports DirectDictionariesInputSchema", () => {
      const parsed = DirectDictionariesInputSchema.parse({ dictionary: "Currencies" });
      expect(parsed.limit).toBe(50);
    });

    it("searches GeoRegions by query and resolves parent_chain", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            GeoRegions: [
              { GeoRegionId: 10000, GeoRegionName: "Весь мир", GeoRegionType: "WORLD", ParentId: null },
              { GeoRegionId: 225, GeoRegionName: "Россия", GeoRegionType: "COUNTRY", ParentId: 10000 },
              { GeoRegionId: 40, GeoRegionName: "Поволжье", GeoRegionType: "REGION", ParentId: 225 },
              { GeoRegionId: 11148, GeoRegionName: "Удмуртская Республика", GeoRegionType: "REGION", ParentId: 40 },
              { GeoRegionId: 44, GeoRegionName: "Ижевск", GeoRegionType: "CITY", ParentId: 11148 },
              { GeoRegionId: 213, GeoRegionName: "Москва", GeoRegionType: "CITY", ParentId: 1 },
            ],
          },
        },
      });

      const res = parseTextContent(await runDirectDictionaries({ dictionary: "GeoRegions", query: "ижевск" }));
      expect(res.ok).toBe(true);
      expect(res.dictionary).toBe("GeoRegions");
      expect(res.total_matched).toBe(1);
      expect(res.returned).toBe(1);

      const items = res.items as Array<{
        GeoRegionId: number;
        GeoRegionName: string;
        parent_chain: Array<{ GeoRegionId: number; GeoRegionName: string }>;
      }>;
      expect(items[0]!.GeoRegionId).toBe(44);
      expect(items[0]!.parent_chain.map((p) => p.GeoRegionName)).toEqual([
        "Весь мир",
        "Россия",
        "Поволжье",
        "Удмуртская Республика",
      ]);
    });

    it("fetches Currencies, Sitelinks, and AdExtensions", async () => {
      // Currencies
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Currencies: [
              { Currency: "RUB", Properties: [{ Name: "MinimumDailyBudget", Value: "300000000" }] },
              { Currency: "USD", Properties: [{ Name: "MinimumDailyBudget", Value: "10000000" }] },
            ],
          },
        },
      });
      const currRes = parseTextContent(await runDirectDictionaries({ dictionary: "Currencies", query: "usd" }));
      expect(currRes.ok).toBe(true);
      expect(currRes.total_matched).toBe(1);
      expect((currRes.items as Array<{ Currency: string }>)[0]!.Currency).toBe("USD");

      // Sitelinks
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            SitelinksSets: [
              { Id: 701, Sitelinks: [{ Title: "Prices", Href: "https://example.com/prices" }] },
            ],
          },
        },
      });
      const slRes = parseTextContent(await runDirectDictionaries({ dictionary: "Sitelinks", ids: [701] }));
      expect(slRes.ok).toBe(true);
      expect(slRes.returned).toBe(1);
      expect(mockExecuteApiCall.mock.calls[1]![0]).toMatchObject({
        endpoint: "/json/v5/sitelinks",
        body: {
          method: "get",
          params: {
            SelectionCriteria: { Ids: [701] },
            FieldNames: ["Id", "Sitelinks"],
            Page: { Limit: 50 },
          },
        },
      });

      // AdExtensions
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            AdExtensions: [
              { Id: 801, Type: "CALLOUT", State: "ON", Status: "ACCEPTED", Callout: { CalloutText: "Free delivery" } },
              { Id: 802, Type: "CALLOUT", State: "ON", Status: "ACCEPTED", Callout: { CalloutText: "24/7 support" } },
            ],
          },
        },
      });
      const extRes = parseTextContent(await runDirectDictionaries({ dictionary: "AdExtensions", query: "delivery" }));
      expect(extRes.ok).toBe(true);
      expect(extRes.total_matched).toBe(1);
      expect((extRes.items as Array<{ Id: number }>)[0]!.Id).toBe(801);
      expect(mockExecuteApiCall.mock.calls[2]![0]).toMatchObject({
        endpoint: "/json/v5/adextensions",
        body: {
          method: "get",
          params: {
            FieldNames: ["Id", "Type", "State", "Status", "StatusClarification"],
            CalloutFieldNames: ["CalloutText"],
          },
        },
      });
    });
  });
});
