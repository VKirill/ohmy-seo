import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";
import { isDirectAccessDenied } from "../lib/api/direct-access.js";

const logger = createStderrLogger("direct-audit-creatives");

const AUDIT_MAX_FETCH = 50_000;

const BASE_AD_FIELD_NAMES = [
  "Id",
  "AdGroupId",
  "CampaignId",
  "Status",
  "State",
  "Type",
  "StatusClarification",
] as const;

const RESPONSIVE_AD_FIELD_NAMES = [
  "Titles",
  "Texts",
  "Href",
  "AdImageHashes",
  "SitelinkSetId",
  "AdExtensionIds",
  "VideoExtensionIds",
  "BusinessId",
] as const;

const TEXT_AD_FIELD_NAMES = [
  "Title",
  "Title2",
  "Text",
  "Href",
  "SitelinkSetId",
  "AdExtensions",
  "AdImageHash",
] as const;

const TEXT_IMAGE_AD_FIELD_NAMES = [
  "Title",
  "Title2",
  "Text",
  "Href",
  "AdImageHash",
] as const;

export const DirectAuditCreativesInputSchema = z.object({
  campaign_ids: z
    .array(z.number().int().positive())
    .min(1)
    .optional()
    .describe("Campaign IDs to audit (defaults to all State='ON' campaigns)"),
  top_n: z
    .number()
    .int()
    .positive()
    .max(200)
    .default(50)
    .describe("Maximum findings to return per issue category (default 50, max 200)"),
  account: z.string().min(1).optional().describe("Account label from list_accounts (optional if default is configured)"),
  client_login: z.string().min(1).optional().describe("Yandex Direct agency client login for sub-client access (optional)"),
});

interface DirectCampaignSummary {
  Id: number;
  Name?: string;
  State?: string;
}

interface DirectAdRecord {
  Id: string | number;
  AdGroupId: number;
  CampaignId: number;
  Status?: string;
  State?: string;
  Type?: string;
  StatusClarification?: string;
  ResponsiveAd?: Record<string, unknown>;
  TextAd?: Record<string, unknown>;
  TextImageAd?: Record<string, unknown>;
  CpmBannerAd?: Record<string, unknown>;
  CpcVideoAd?: Record<string, unknown>;
  CpmVideoAd?: Record<string, unknown>;
  MobileAppAd?: Record<string, unknown>;
}

function mcpJson(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true as const } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function shouldFallbackToV5(status: number, error: unknown): boolean {
  if (status === 403 || status >= 500) return false;
  if (error && typeof error === "object" && "error_code" in error) {
    const code = Number((error as { error_code?: unknown }).error_code);
    if (isDirectAccessDenied(code)) return false;
  }
  return true;
}

function extractItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && "Items" in value) {
    const items = (value as { Items?: unknown }).Items;
    if (Array.isArray(items)) return items;
  }
  return [];
}

function extractAdHref(ad: DirectAdRecord): string | undefined {
  const candidates = [
    ad.ResponsiveAd?.Href,
    ad.TextAd?.Href,
    ad.TextImageAd?.Href,
    ad.CpmBannerAd?.Href,
    ad.CpcVideoAd?.Href,
    ad.CpmVideoAd?.Href,
    ad.MobileAppAd?.TrackingUrl,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

const TYPES_WITHOUT_DIRECT_HREF = new Set(["DYNAMIC_TEXT_AD", "SMART_AD"]);

export async function runDirectAuditCreatives(input: z.input<typeof DirectAuditCreativesInputSchema>) {
  const parsed = DirectAuditCreativesInputSchema.parse(input);
  const warnings: string[] = [];

  try {
    let targetCampaignIds = parsed.campaign_ids;

    if (!targetCampaignIds) {
      const campaignsRes = await fetchDirectPaginated<DirectCampaignSummary>({
        endpoint: "/json/v5/campaigns",
        resultKey: "Campaigns",
        selectionCriteria: { States: ["ON"] },
        params: { FieldNames: ["Id", "Name", "State"] },
        account: parsed.account,
        client_login: parsed.client_login,
      });
      warnings.push(...campaignsRes.warnings);

      if (!campaignsRes.ok) {
        logger.error("Failed to fetch ON campaigns for creative audit", {
          status: campaignsRes.status,
          error: campaignsRes.error,
        });
        return mcpJson(
          { ok: false, status: campaignsRes.status, body: campaignsRes.error, warnings },
          true,
        );
      }

      targetCampaignIds = campaignsRes.items.map((c) => c.Id);
      if (targetCampaignIds.length === 0) {
        return mcpJson({
          ok: true,
          summary: {
            campaigns_checked: 0,
            ads_checked: 0,
            responsive_ads_checked: 0,
            moderation_issues: 0,
            completeness_gaps: 0,
            url_utm_issues: 0,
            api_version: "v501",
          },
          moderation_issues: [],
          completeness_gaps: [],
          url_utm_issues: [],
          warnings,
        });
      }
    }

    let apiVersion: "v501" | "v5" = "v501";
    let adsRes = await fetchDirectPaginated<DirectAdRecord>({
      endpoint: "/json/v501/ads",
      resultKey: "Ads",
      selectionCriteria: { CampaignIds: targetCampaignIds },
      params: {
        FieldNames: [...BASE_AD_FIELD_NAMES],
        ResponsiveAdFieldNames: [...RESPONSIVE_AD_FIELD_NAMES],
        TextAdFieldNames: [...TEXT_AD_FIELD_NAMES],
      },
      maxTotal: AUDIT_MAX_FETCH,
      account: parsed.account,
      client_login: parsed.client_login,
    });
    warnings.push(...adsRes.warnings);

    if (!adsRes.ok && shouldFallbackToV5(adsRes.status, adsRes.error)) {
      logger.warn("v501/ads rejected creative audit query; falling back to /json/v5/ads", {
        status: adsRes.status,
      });
      warnings.push("Endpoint /json/v501/ads rejected the query; fell back to /json/v5/ads.");
      apiVersion = "v5";
      adsRes = await fetchDirectPaginated<DirectAdRecord>({
        endpoint: "/json/v5/ads",
        resultKey: "Ads",
        selectionCriteria: { CampaignIds: targetCampaignIds },
        params: {
          FieldNames: [...BASE_AD_FIELD_NAMES],
          TextAdFieldNames: [...TEXT_AD_FIELD_NAMES],
          TextImageAdFieldNames: [...TEXT_IMAGE_AD_FIELD_NAMES],
        },
        maxTotal: AUDIT_MAX_FETCH,
        account: parsed.account,
        client_login: parsed.client_login,
      });
      warnings.push(...adsRes.warnings);
    }

    if (!adsRes.ok) {
      logger.error("Failed to fetch ads for creative audit", {
        status: adsRes.status,
        apiVersion,
        error: adsRes.error,
      });
      return mcpJson(
        { ok: false, status: adsRes.status, body: adsRes.error, warnings },
        true,
      );
    }

    const ads = adsRes.items;
    const moderationIssues: Array<{
      ad_id: string;
      ad_group_id: number;
      campaign_id: number;
      type?: string;
      status?: string;
      state?: string;
      status_clarification: string | null;
    }> = [];

    const completenessGaps: Array<{
      ad_id: string;
      ad_group_id: number;
      campaign_id: number;
      status?: string;
      state?: string;
      pool_fill: {
        titles: string;
        texts: string;
        images: string;
        videos: string;
        has_sitelinks: boolean;
        has_callouts: boolean;
        has_business_id: boolean;
        score_pct: number;
      };
      gaps: string[];
    }> = [];

    const urlUtmIssues: Array<{
      ad_id: string;
      ad_group_id: number;
      campaign_id: number;
      type?: string;
      href: string | null;
      issues: string[];
      note?: string;
    }> = [];

    let responsiveAdsCount = 0;

    for (const ad of ads) {
      // Keep combinatorial 19-digit IDs strictly as digit strings
      const adId = String(ad.Id);

      // 1. Moderation / suspension issues
      if (
        ad.Status === "REJECTED" ||
        ad.Status === "MODERATION" ||
        ad.State === "SUSPENDED"
      ) {
        moderationIssues.push({
          ad_id: adId,
          ad_group_id: ad.AdGroupId,
          campaign_id: ad.CampaignId,
          type: ad.Type,
          status: ad.Status,
          state: ad.State,
          status_clarification: ad.StatusClarification ?? null,
        });
      }

      // Skip archived ads for active creative completeness & UTM checks
      if (ad.State === "ARCHIVED") {
        continue;
      }

      // 2. ResponsiveAd combinatorial pool completeness
      if (ad.Type === "RESPONSIVE_AD" || ad.ResponsiveAd) {
        responsiveAdsCount++;
        const ra = ad.ResponsiveAd ?? {};
        const titlesCount = extractItems(ra.Titles).length;
        const textsCount = extractItems(ra.Texts).length;
        const imagesCount = extractItems(ra.AdImageHashes ?? ra.AdImages).length;
        const videosCount = extractItems(ra.VideoExtensionIds).length;
        const hasSitelinks = ra.SitelinkSetId !== undefined && ra.SitelinkSetId !== null;
        const hasCallouts = extractItems(ra.AdExtensionIds).length > 0;
        const hasBusinessId = ra.BusinessId !== undefined && ra.BusinessId !== null;

        const scoreRaw =
          (Math.min(titlesCount, 7) / 7 +
            Math.min(textsCount, 3) / 3 +
            Math.min(imagesCount, 5) / 5 +
            Math.min(videosCount, 6) / 6 +
            (hasSitelinks ? 1 : 0) +
            (hasCallouts ? 1 : 0) +
            (hasBusinessId ? 1 : 0)) /
          7;
        const scorePct = Math.round(scoreRaw * 100);

        const gaps: string[] = [];
        if (titlesCount < 3) gaps.push("low_titles (<3)");
        if (textsCount < 2) gaps.push("low_texts (<2)");
        if (imagesCount === 0) gaps.push("no_images");
        if (!hasSitelinks) gaps.push("missing_sitelinks");
        if (!hasCallouts) gaps.push("missing_callouts");

        if (gaps.length > 0) {
          completenessGaps.push({
            ad_id: adId,
            ad_group_id: ad.AdGroupId,
            campaign_id: ad.CampaignId,
            status: ad.Status,
            state: ad.State,
            pool_fill: {
              titles: `${titlesCount}/7`,
              texts: `${textsCount}/3`,
              images: `${imagesCount}/5`,
              videos: `${videosCount}/6`,
              has_sitelinks: hasSitelinks,
              has_callouts: hasCallouts,
              has_business_id: hasBusinessId,
              score_pct: scorePct,
            },
            gaps,
          });
        }
      }

      // 3. URL & UTM hygiene checks
      const href = extractAdHref(ad);
      if (!href) {
        if (!ad.Type || !TYPES_WITHOUT_DIRECT_HREF.has(ad.Type)) {
          urlUtmIssues.push({
            ad_id: adId,
            ad_group_id: ad.AdGroupId,
            campaign_id: ad.CampaignId,
            type: ad.Type,
            href: null,
            issues: ["missing_href"],
          });
        }
      } else {
        const issues: string[] = [];
        let note: string | undefined;
        if (!/^https:\/\//i.test(href)) {
          issues.push("non_https");
        }
        if (!/[?&#]utm_/i.test(href)) {
          issues.push("missing_utm");
          note = "no utm in Href; check TrackingParams";
        }
        if (issues.length > 0) {
          urlUtmIssues.push({
            ad_id: adId,
            ad_group_id: ad.AdGroupId,
            campaign_id: ad.CampaignId,
            type: ad.Type,
            href,
            issues,
            ...(note ? { note } : {}),
          });
        }
      }
    }

    completenessGaps.sort((a, b) => a.pool_fill.score_pct - b.pool_fill.score_pct);

    const topN = parsed.top_n;

    logger.info("Creative audit complete", {
      campaigns: targetCampaignIds.length,
      ads: ads.length,
      responsiveAds: responsiveAdsCount,
      moderationIssues: moderationIssues.length,
      completenessGaps: completenessGaps.length,
      urlUtmIssues: urlUtmIssues.length,
      apiVersion,
    });

    return mcpJson({
      ok: true,
      summary: {
        campaigns_checked: targetCampaignIds.length,
        ads_checked: ads.length,
        responsive_ads_checked: responsiveAdsCount,
        moderation_issues: moderationIssues.length,
        completeness_gaps: completenessGaps.length,
        url_utm_issues: urlUtmIssues.length,
        api_version: apiVersion,
      },
      moderation_issues: moderationIssues.slice(0, topN),
      completeness_gaps: completenessGaps.slice(0, topN),
      url_utm_issues: urlUtmIssues.slice(0, topN),
      warnings,
    });
  } catch (e) {
    logger.error("Creative audit threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
