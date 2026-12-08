import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockExecuteApiCall = vi.fn();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

import { runDirectListAdGroups } from "../src/tools/direct-list-adgroups.js";
import { runDirectListAds } from "../src/tools/direct-list-ads.js";
import { runDirectListKeywords } from "../src/tools/direct-list-keywords.js";
import { runDirectGetCampaignDetails } from "../src/tools/direct-get-campaign-details.js";

function parseTextContent(res: { content: Array<{ type: string; text: string }> }) {
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

describe("direct read hardening", () => {
  beforeEach(() => {
    mockExecuteApiCall.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("runDirectListAdGroups", () => {
    it("auto-chunks 28 campaign_ids into 3 batches and includes ServingStatus", async () => {
      const campaignIds = Array.from({ length: 28 }, (_, i) => 1000 + i);
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            result: {
              AdGroups: [{ Id: 1, Name: "G1", CampaignId: 1000, ServingStatus: "ELIGIBLE" }],
            },
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            result: {
              AdGroups: [{ Id: 2, Name: "G2", CampaignId: 1010, ServingStatus: "RARELY_SERVED" }],
            },
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            result: {
              AdGroups: [{ Id: 3, Name: "G3", CampaignId: 1020, ServingStatus: "ELIGIBLE" }],
            },
          },
        });

      const raw = await runDirectListAdGroups({ campaign_ids: campaignIds });
      const body = parseTextContent(raw);

      expect(mockExecuteApiCall).toHaveBeenCalledTimes(3);
      const firstCall = mockExecuteApiCall.mock.calls[0]![0];
      const secondCall = mockExecuteApiCall.mock.calls[1]![0];
      const thirdCall = mockExecuteApiCall.mock.calls[2]![0];

      expect(firstCall.endpoint).toBe("/json/v5/adgroups");
      expect(firstCall.body.params.FieldNames).toContain("ServingStatus");
      expect(firstCall.body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
      expect(secondCall.body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
      expect(thirdCall.body.params.SelectionCriteria.CampaignIds).toHaveLength(8);

      expect(body.ok).toBe(true);
      expect(body.status).toBe(200);
      expect((body.data as { result: { AdGroups: unknown[] } }).result.AdGroups).toHaveLength(3);
      expect(body.meta).toEqual({
        chunks: 3,
        total_fetched: 3,
        truncated: false,
      });
    });

    it("follows LimitedBy pagination up to limit and returns error envelope on failure", async () => {
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { AdGroups: [{ Id: 10 }, { Id: 11 }], LimitedBy: 2 } },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { AdGroups: [{ Id: 12 }] } },
        });

      const okRes = parseTextContent(await runDirectListAdGroups({ campaign_ids: [500], limit: 10 }));
      expect(okRes.ok).toBe(true);
      expect((okRes.data as { result: { AdGroups: unknown[] } }).result.AdGroups).toHaveLength(3);
      expect(mockExecuteApiCall.mock.calls[1]![0].body.params.Page).toEqual({ Limit: 8, Offset: 2 });

      mockExecuteApiCall.mockReset();
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: false,
        status: 200,
        body: { error: { error_code: 8000, error_string: "Invalid request" } },
      });

      const errRes = parseTextContent(await runDirectListAdGroups({ campaign_ids: [500] }));
      expect(errRes).toEqual({
        ok: false,
        status: 200,
        body: { error_code: 8000, error_string: "Invalid request" },
      });
    });
  });

  describe("runDirectListAds", () => {
    it("rejects when none of ad_group_ids, campaign_ids, or ids is provided", async () => {
      await expect(runDirectListAds({})).rejects.toThrow();
      expect(mockExecuteApiCall).not.toHaveBeenCalled();
    });

    it("accepts campaign_ids only (no ad_group_ids) and auto-chunks >10 campaigns", async () => {
      const campaignIds = Array.from({ length: 12 }, (_, i) => 200 + i);
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { Ads: [{ Id: 111, CampaignId: 200 }] } },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { Ads: [{ Id: 222, CampaignId: 210 }] } },
        });

      const body = parseTextContent(await runDirectListAds({ campaign_ids: campaignIds }));
      expect(mockExecuteApiCall).toHaveBeenCalledTimes(2);
      const call0 = mockExecuteApiCall.mock.calls[0]![0];
      expect(call0.endpoint).toBe("/json/v5/ads");
      expect(call0.body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
      expect(call0.body.params.SelectionCriteria.AdGroupIds).toBeUndefined();
      expect(call0.body.params.FieldNames).toContain("StatusClarification");
      expect(call0.body.params.TextAdFieldNames).toBeDefined();
      expect(call0.body.params.TextImageAdFieldNames).toBeDefined();

      const ads = (body.data as { result: { Ads: Array<{ Id: string }> } }).result.Ads;
      expect(ads.map((a) => a.Id)).toEqual(["111", "222"]);
      expect(body.meta).toEqual({
        api_version: "v5",
        chunks: 2,
        total_fetched: 2,
        truncated: false,
      });
    });

    it("supports api_version v501 with ResponsiveAdFieldNames and preserves 19-digit string Ids", async () => {
      const bigAdId = "1914841739704982433";
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Ads: [
              {
                Id: bigAdId,
                AdGroupId: 55,
                CampaignId: 77,
                Type: "RESPONSIVE_AD",
                Status: "ACCEPTED",
                State: "ON",
                ResponsiveAd: { Titles: ["Hello"], Texts: ["World"] },
              },
            ],
          },
        },
      });

      const body = parseTextContent(
        await runDirectListAds({
          ids: [bigAdId],
          api_version: "v501",
        }),
      );

      expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
      const call = mockExecuteApiCall.mock.calls[0]![0];
      expect(call.endpoint).toBe("/json/v501/ads");
      expect(call.body.params.SelectionCriteria.Ids).toEqual([bigAdId]);
      expect(call.body.params.FieldNames).toContain("StatusClarification");
      expect(call.body.params.ResponsiveAdFieldNames).toEqual([
        "Titles",
        "Texts",
        "Href",
        "AdImageHashes",
        "SitelinkSetId",
        "AdExtensionIds",
        "VideoExtensionIds",
        "BusinessId",
      ]);

      const ads = (body.data as { result: { Ads: Array<{ Id: unknown }> } }).result.Ads;
      expect(typeof ads[0]!.Id).toBe("string");
      expect(ads[0]!.Id).toBe(bigAdId);
      expect(body.meta).toEqual({
        api_version: "v501",
        chunks: 1,
        total_fetched: 1,
        truncated: false,
      });
    });
  });

  describe("runDirectListKeywords", () => {
    it("rejects when none of ad_group_ids, campaign_ids, or ids is provided", async () => {
      await expect(runDirectListKeywords({})).rejects.toThrow();
      expect(mockExecuteApiCall).not.toHaveBeenCalled();
    });

    it("accepts campaign_ids only and chunks >10 campaigns", async () => {
      const campaignIds = Array.from({ length: 23 }, (_, i) => 300 + i);
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { Keywords: [{ Id: 1, Keyword: "buy widgets" }] } },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { Keywords: [{ Id: 2, Keyword: "order widgets" }] } },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { Keywords: [{ Id: 3, Keyword: "widgets price" }] } },
        });

      const body = parseTextContent(await runDirectListKeywords({ campaign_ids: campaignIds }));

      expect(mockExecuteApiCall).toHaveBeenCalledTimes(3);
      expect(mockExecuteApiCall.mock.calls[0]![0].endpoint).toBe("/json/v5/keywords");
      expect(mockExecuteApiCall.mock.calls[0]![0].body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
      expect(mockExecuteApiCall.mock.calls[1]![0].body.params.SelectionCriteria.CampaignIds).toHaveLength(10);
      expect(mockExecuteApiCall.mock.calls[2]![0].body.params.SelectionCriteria.CampaignIds).toHaveLength(3);
      expect(mockExecuteApiCall.mock.calls[0]![0].body.params.SelectionCriteria.AdGroupIds).toBeUndefined();

      expect(body.ok).toBe(true);
      expect((body.data as { result: { Keywords: unknown[] } }).result.Keywords).toHaveLength(3);
      expect(body.meta).toEqual({
        chunks: 3,
        total_fetched: 3,
        truncated: false,
      });
    });
  });

  describe("runDirectGetCampaignDetails", () => {
    it("includes Funds, StatusPayment, StatusClarification and omits NegativeKeywords/ExcludedSites for multi-campaign reads unless opted in", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 1 }, { Id: 2 }] } },
      });

      await runDirectGetCampaignDetails({ ids: [1, 2] });

      const fields = mockExecuteApiCall.mock.calls[0]![0].body.params.FieldNames as string[];
      expect(fields).toContain("Funds");
      expect(fields).toContain("StatusPayment");
      expect(fields).toContain("StatusClarification");
      expect(fields).not.toContain("NegativeKeywords");
      expect(fields).not.toContain("ExcludedSites");
    });

    it("includes NegativeKeywords and ExcludedSites by default for single-campaign inspection and allows opt-in for multi-campaign", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 1 }] } },
      });

      await runDirectGetCampaignDetails({ ids: [1] });
      const singleFields = mockExecuteApiCall.mock.calls[0]![0].body.params.FieldNames as string[];
      expect(singleFields).toContain("NegativeKeywords");
      expect(singleFields).toContain("ExcludedSites");

      mockExecuteApiCall.mockReset();
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 1 }, { Id: 2 }] } },
      });

      await runDirectGetCampaignDetails({
        ids: [1, 2],
        include_negative_keywords: true,
        include_excluded_sites: true,
      });
      const optInFields = mockExecuteApiCall.mock.calls[0]![0].body.params.FieldNames as string[];
      expect(optInFields).toContain("NegativeKeywords");
      expect(optInFields).toContain("ExcludedSites");
    });

    it("api_version='auto' queries /json/v501/campaigns with both Unified and Text fields", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 10, UnifiedCampaign: {} }] } },
      });

      const body = parseTextContent(
        await runDirectGetCampaignDetails({ ids: [10], api_version: "auto" }),
      );

      expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
      const call = mockExecuteApiCall.mock.calls[0]![0];
      expect(call.endpoint).toBe("/json/v501/campaigns");
      expect(call.body.params.UnifiedCampaignFieldNames).toBeDefined();
      expect(call.body.params.UnifiedCampaignSearchStrategyPlacementTypesFieldNames).toBeDefined();
      expect(call.body.params.TextCampaignFieldNames).toBeDefined();
      expect(call.body.params.TextCampaignSearchStrategyPlacementTypesFieldNames).toBeDefined();
      expect(body.ok).toBe(true);
      expect(body.meta).toEqual({
        api_version: "v501",
        chunks: 1,
        total_fetched: 1,
        truncated: false,
      });
    });

    it("api_version='auto' falls back gracefully to v5 when v501 rejects combined fields", async () => {
      mockExecuteApiCall
        .mockResolvedValueOnce({
          ok: false,
          status: 200,
          body: {
            error: {
              error_code: 8000,
              error_string: "Invalid request",
              error_detail: "Combined fields rejected",
            },
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: { result: { Campaigns: [{ Id: 10, TextCampaign: {} }] } },
        });

      const body = parseTextContent(
        await runDirectGetCampaignDetails({ ids: [10], api_version: "auto" }),
      );

      expect(mockExecuteApiCall).toHaveBeenCalledTimes(2);
      expect(mockExecuteApiCall.mock.calls[0]![0].endpoint).toBe("/json/v501/campaigns");
      expect(mockExecuteApiCall.mock.calls[1]![0].endpoint).toBe("/json/v5/campaigns");
      expect(mockExecuteApiCall.mock.calls[1]![0].body.params.TextCampaignFieldNames).toBeDefined();
      expect(mockExecuteApiCall.mock.calls[1]![0].body.params.UnifiedCampaignFieldNames).toBeUndefined();

      expect(body.ok).toBe(true);
      expect(body.meta).toEqual({
        api_version: "v5",
        chunks: 1,
        total_fetched: 1,
        truncated: false,
        fallback_used: true,
        fallback_from: "v501",
      });
    });

    it("api_version='auto' does not fall back on Direct access-denied error 3000", async () => {
      mockExecuteApiCall.mockResolvedValueOnce({
        ok: false,
        status: 200,
        body: { error: { error_code: 3000, error_string: "No API access" } },
      });

      const body = parseTextContent(
        await runDirectGetCampaignDetails({ ids: [10], api_version: "auto" }),
      );

      expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
      expect(body).toEqual({
        ok: false,
        status: 200,
        body: { error_code: 3000, error_string: "No API access" },
      });
    });

    it("logs to stderr and never calls console.log", async () => {
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      mockExecuteApiCall.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { result: { Campaigns: [{ Id: 10 }] } },
      });

      await runDirectGetCampaignDetails({ ids: [10] });

      expect(consoleSpy).not.toHaveBeenCalled();
      expect(stderrSpy).toHaveBeenCalled();
      expect(String(stderrSpy.mock.calls[0]![0])).toContain("[direct-read] INFO get_campaign_details completed");
    });
  });
});
