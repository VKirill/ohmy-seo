/**
 * wiring.test.ts — F6 payload wiring tests for the combinatorial ResponsiveAd (v501),
 * Callouts, and SitelinksSet.
 *
 * The project now builds ONLY UNIFIED_CAMPAIGN + ResponsiveAd. The old TextAd
 * (buildAdTgoPayload) / TextImageAd (buildAdRsyaPayload) builders are gone, so the
 * wiring aspects previously verified on them (SitelinkSetId / AdExtensionIds /
 * image hashes) are now covered here on buildResponsiveAdPayload instead.
 *
 * Covers acceptance criteria:
 *   - buildResponsiveAdPayload: proven v501 schema — Titles/Texts/Href (singular)/
 *     AdImageHashes/VideoExtensionIds/SitelinkSetId (singular)/AdExtensionIds (flat array)
 *   - AdImageHashes wiring (NOT ImageHashes / AdImageHash), capped at 5
 *   - SitelinkSetId wiring (singular, NOT SitelinksSetId, inside ResponsiveAd)
 *   - AdExtensionIds wiring (flat array, NOT AdExtensions:{Items})
 *   - optional fields absent when not provided
 *   - buildCalloutPayload: builds correct AdExtensions.add body
 *   - buildSitelinksSetPayload: normalization
 */

import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// Mock transitive dependencies that import @ohmy-seo/mcp-core subpaths
vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: vi.fn(),
  normalizeBody: vi.fn((b: unknown) => b),
  assertSafeIntegerIds: vi.fn(),
  isDirectRead: vi.fn(() => true),
}));
vi.mock("../src/lib/account-resolver.js", () => ({
  resolveAccount: vi.fn(),
}));
vi.mock("../src/lib/csv-parser.js", () => ({}));
vi.mock("../src/lib/bundle-ledger.js", () => ({}));

import {
  buildCalloutPayload,
  buildResponsiveAdPayload,
  buildSitelinksSetPayload,
} from "../src/lib/payload-builder.js";
import { READ_ONLY } from "../src/registry/_shared.js";
import { registerDirectRead } from "../src/registry/direct-read.js";
import { registerDirectReadExtra } from "../src/registry/direct-read-extra.js";
import { registerDirectAnalytics } from "../src/registry/direct-analytics.js";
import { registerDirectWrite } from "../src/registry/direct-write.js";
import { registerDirectOps } from "../src/registry/direct-ops.js";
import { registerMetrikaRead } from "../src/registry/metrika-read.js";
import { DirectAccountHealthInputSchema } from "../src/tools/direct-account-health.js";
import { DirectAnalyticsInputSchema } from "../src/tools/direct-analytics.js";
import { DirectComparePeriodsInputSchema } from "../src/tools/direct-compare-periods.js";
import { DirectWasteAuditInputSchema } from "../src/tools/direct-waste-audit.js";
import { DirectAuditBidsInputSchema } from "../src/tools/direct-audit-bids.js";
import { DirectGetBidsInputSchema } from "../src/tools/direct-get-bids.js";
import { DirectAuditKeywordsInputSchema } from "../src/tools/direct-audit-keywords.js";
import { DirectAuditCreativesInputSchema } from "../src/tools/direct-audit-creatives.js";
import { DirectListRetargetingInputSchema } from "../src/tools/direct-list-retargeting.js";
import { DirectListClientsInputSchema } from "../src/tools/direct-list-clients.js";
import { DirectDictionariesInputSchema } from "../src/tools/direct-dictionaries.js";
import { DirectSetBidsInputSchema } from "../src/tools/direct-set-bids.js";
import { DirectManageKeywordsInputSchema } from "../src/tools/direct-manage-keywords.js";
import { DirectNegativeKeywordSetsInputSchema } from "../src/tools/direct-negative-keyword-sets.js";
import { DirectExcludedSitesInputSchema } from "../src/tools/direct-excluded-sites.js";
import { MetrikaListGoalsInputSchema } from "../src/tools/metrika-list-goals.js";
import { MetrikaDirectReportInputSchema } from "../src/tools/metrika-direct-report.js";
import { DirectMetrikaReconcileInputSchema } from "../src/tools/direct-metrika-reconcile.js";

/** Extract the ResponsiveAd object from a buildResponsiveAdPayload result. */
function extractResponsiveAd(payload: ReturnType<typeof buildResponsiveAdPayload>) {
  const ad = payload.params.Ads[0] as Record<string, unknown>;
  return { ad, responsiveAd: ad["ResponsiveAd"] as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Part (a) — core field names: Titles, Texts, Href (singular), AdImageHashes
// ---------------------------------------------------------------------------

describe("buildResponsiveAdPayload — v501 proven schema (field names)", () => {
  it("produces correct field names: Titles, Texts, Href (singular), AdImageHashes", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 100,
      Titles: ["Заголовок один"],
      Texts: ["Текст объявления"],
      Href: "https://example.com",
      AdImageHashes: ["hash_a", "hash_b"],
    });
    const { responsiveAd } = extractResponsiveAd(payload);

    // Correct fields must be present
    expect(responsiveAd["Titles"]).toEqual(["Заголовок один"]);
    expect(responsiveAd["Texts"]).toEqual(["Текст объявления"]);
    expect(responsiveAd["Href"]).toBe("https://example.com");
    expect(responsiveAd["AdImageHashes"]).toEqual(["hash_a", "hash_b"]);

    // Wrong field names from old schema must NOT be present
    expect(responsiveAd["Hrefs"]).toBeUndefined();
    expect(responsiveAd["ImageHashes"]).toBeUndefined();
    expect(responsiveAd["AdImageHash"]).toBeUndefined();
    expect(responsiveAd["Title2s"]).toBeUndefined();
  });

  it("method is 'add' and AdGroupId is set correctly", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 999,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
    });
    expect(payload.method).toBe("add");
    const { ad } = extractResponsiveAd(payload);
    expect(ad["AdGroupId"]).toBe(999);
  });
});

// ---------------------------------------------------------------------------
// Part (b) — AdImageHashes wiring
// ---------------------------------------------------------------------------

describe("buildResponsiveAdPayload — AdImageHashes wiring", () => {
  it("sets AdImageHashes from provided hashes (NOT ImageHashes / AdImageHash)", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 1,
      Titles: ["Тест"],
      Texts: ["Текст объявления"],
      Href: "https://example.com",
      AdImageHashes: ["abc123hash"],
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["AdImageHashes"]).toEqual(["abc123hash"]);
    expect(responsiveAd["ImageHashes"]).toBeUndefined();
    expect(responsiveAd["AdImageHash"]).toBeUndefined();
  });

  it("slices AdImageHashes to max 5", () => {
    const hashes = ["h1", "h2", "h3", "h4", "h5", "h6", "h7"];
    const payload = buildResponsiveAdPayload({
      ad_group_id: 100,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      AdImageHashes: hashes,
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect((responsiveAd["AdImageHashes"] as string[]).length).toBe(5);
  });

  it("omits AdImageHashes when not provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 100,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["AdImageHashes"]).toBeUndefined();
  });

  it("omits AdImageHashes when an empty array is provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 100,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      AdImageHashes: [],
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["AdImageHashes"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Part (c) — SitelinkSetId (singular) wiring inside ResponsiveAd
// ---------------------------------------------------------------------------

describe("buildResponsiveAdPayload — SitelinkSetId wiring (singular, inside ResponsiveAd)", () => {
  it("includes SitelinkSetId inside ResponsiveAd (not at Ad level) when provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 10,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      SitelinkSetId: 42,
    });
    const { ad, responsiveAd } = extractResponsiveAd(payload);
    // SitelinkSetId (singular) must be INSIDE ResponsiveAd
    expect(responsiveAd["SitelinkSetId"]).toBe(42);
    // Must NOT appear at Ad level or with plural spelling
    expect(ad["SitelinkSetId"]).toBeUndefined();
    expect(ad["SitelinksSetId"]).toBeUndefined();
    expect(responsiveAd["SitelinksSetId"]).toBeUndefined();
  });

  it("wires SitelinkSetId (singular) with correct value 555", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 10,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      SitelinkSetId: 555,
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["SitelinkSetId"]).toBe(555);
    expect(responsiveAd["SitelinksSetId"]).toBeUndefined();
  });

  it("omits SitelinkSetId from ResponsiveAd when not provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 10,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
    });
    const { ad, responsiveAd } = extractResponsiveAd(payload);
    expect(ad["SitelinkSetId"]).toBeUndefined();
    expect(ad["SitelinksSetId"]).toBeUndefined();
    expect(responsiveAd["SitelinkSetId"]).toBeUndefined();
    expect(responsiveAd["SitelinksSetId"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Part (d) — AdExtensionIds (callout IDs) wiring — flat array
// ---------------------------------------------------------------------------

describe("buildResponsiveAdPayload — AdExtensionIds wiring (flat array)", () => {
  it("wires AdExtensionIds as direct array (NOT AdExtensions:{Items})", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 5,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      AdExtensionIds: [101, 102, 103],
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    // Must be a direct array, NOT {Items: [...]}
    expect(responsiveAd["AdExtensionIds"]).toEqual([101, 102, 103]);
    expect(responsiveAd["AdExtensions"]).toBeUndefined();
  });

  it("omits AdExtensionIds when not provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 5,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["AdExtensionIds"]).toBeUndefined();
    expect(responsiveAd["AdExtensions"]).toBeUndefined();
  });

  it("omits AdExtensionIds when an empty array is provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 5,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      AdExtensionIds: [],
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["AdExtensionIds"]).toBeUndefined();
    expect(responsiveAd["AdExtensions"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Part (e) — VideoExtensionIds wiring + all-optionals-absent
// ---------------------------------------------------------------------------

describe("buildResponsiveAdPayload — VideoExtensionIds + optional fields", () => {
  it("wires VideoExtensionIds when provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 8,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      VideoExtensionIds: [9001, 9002],
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["VideoExtensionIds"]).toEqual([9001, 9002]);
  });

  it("omits every optional field when none are provided", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 100,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["AdImageHashes"]).toBeUndefined();
    expect(responsiveAd["VideoExtensionIds"]).toBeUndefined();
    expect(responsiveAd["SitelinkSetId"]).toBeUndefined();
    expect(responsiveAd["AdExtensionIds"]).toBeUndefined();
    expect(responsiveAd["Carousel"]).toBeUndefined();
    // only the three required fields remain
    expect(Object.keys(responsiveAd).sort()).toEqual(["Href", "Texts", "Titles"]);
  });
});

describe("buildResponsiveAdPayload — Carousel is not in Direct JSON API", () => {
  it("never emits Carousel even if hashes are passed", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 1,
      Titles: ["Заголовок"],
      Texts: ["Текст"],
      Href: "https://example.com",
      AdImageHashes: ["img1"],
    });
    const { responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["Carousel"]).toBeUndefined();
    expect(responsiveAd["AdImageHashes"]).toEqual(["img1"]);
  });
});

// ---------------------------------------------------------------------------
// Combined — all wiring fields in one ResponsiveAd payload
// ---------------------------------------------------------------------------

describe("buildResponsiveAdPayload — combined AdImageHashes + SitelinkSetId + AdExtensionIds", () => {
  it("wires AdImageHashes + SitelinkSetId (singular) + AdExtensionIds (flat) all inside ResponsiveAd", () => {
    const payload = buildResponsiveAdPayload({
      ad_group_id: 7,
      Titles: ["Комплексное объявление"],
      Texts: ["Все расширения"],
      Href: "https://example.com/full",
      AdImageHashes: ["fullhash_xyz"],
      SitelinkSetId: 55,
      AdExtensionIds: [301, 302],
    });
    const { ad, responsiveAd } = extractResponsiveAd(payload);
    expect(responsiveAd["AdImageHashes"]).toEqual(["fullhash_xyz"]);
    expect(responsiveAd["AdExtensionIds"]).toEqual([301, 302]);
    expect(responsiveAd["AdExtensions"]).toBeUndefined();
    // SitelinkSetId (singular) is INSIDE ResponsiveAd — verified live
    expect(responsiveAd["SitelinkSetId"]).toBe(55);
    // Must NOT appear at Ad level or with plural spelling
    expect(ad["SitelinkSetId"]).toBeUndefined();
    expect(ad["SitelinksSetId"]).toBeUndefined();
    expect(responsiveAd["SitelinksSetId"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Callouts
// ---------------------------------------------------------------------------

describe("buildCalloutPayload — CALLOUT extension body (naming map §5.2)", () => {
  it("builds correct AdExtensions.add body for single callout", () => {
    const payload = buildCalloutPayload({ callout_texts: ["Доставка бесплатно"] });
    expect(payload.method).toBe("add");
    expect(payload.params.AdExtensions).toHaveLength(1);
    expect(payload.params.AdExtensions[0]).toEqual({
      Callout: { CalloutText: "Доставка бесплатно" },
    });
  });

  it("builds multiple callouts in one request", () => {
    const payload = buildCalloutPayload({
      callout_texts: ["Бесплатная доставка", "Гарантия 2 года", "Скидка 20%"],
    });
    expect(payload.params.AdExtensions).toHaveLength(3);
    expect(payload.params.AdExtensions[1]).toEqual({
      Callout: { CalloutText: "Гарантия 2 года" },
    });
  });
});

// ---------------------------------------------------------------------------
// SitelinksSet — normalization
// ---------------------------------------------------------------------------

describe("buildSitelinksSetPayload — normalization", () => {
  it("normalizes sitelinks Title and Description for AndySpark cases", () => {
    const payload = buildSitelinksSetPayload({
      Sitelinks: [
        {
          Title: "Домокомплект ~2 мес + сборка ~2 мес",
          Description: "R=1,47 при норме 0,52",
          Href: "https://example.com/1",
        },
        {
          Title: "REHAU, Roto, Akzo Nobel, REMMERS",
          Href: "https://example.com/2",
        },
      ],
    });
    expect(payload.method).toBe("add");
    const sitelinks = payload.params.SitelinksSets[0].Sitelinks;
    expect(sitelinks).toHaveLength(2);

    // Title limit <= 30: "Домокомплект около2 мес плюс с"
    expect(sitelinks[0].Title).toBe("Домокомплект около2 мес плюс с");
    // Description limit <= 60: "R 1,47 при норме 0,52"
    expect(sitelinks[0].Description).toBe("R 1,47 при норме 0,52");
    expect(sitelinks[0].Href).toBe("https://example.com/1");

    // Title limit <= 30: "REHAU, Roto, Akzo Nobel, REMMERS" length is 32 -> trimmed to 30
    expect(sitelinks[1].Title).toBe("REHAU, Roto, Akzo Nobel, REMME");
  });
});

// ---------------------------------------------------------------------------
// MCP Server Registry Wiring — tools/list, schemas, annotations & upgrades
// ---------------------------------------------------------------------------

async function listToolsFromRegistries() {
  const server = new McpServer({ name: "test-mcp-yandex-seo", version: "0.0.0" });
  registerDirectRead(server);
  registerDirectReadExtra(server);
  registerDirectAnalytics(server);
  registerDirectWrite(server);
  registerDirectOps(server);
  registerMetrikaRead(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.listTools();
    return new Map(result.tools.map((t) => [t.name, t]));
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

describe("MCP server registry wiring — new & upgraded tools", () => {
  const expectedNewReadTools = [
    ["yandex_direct_account_health", DirectAccountHealthInputSchema],
    ["yandex_direct_analytics", DirectAnalyticsInputSchema],
    ["yandex_direct_compare_periods", DirectComparePeriodsInputSchema],
    ["yandex_direct_waste_audit", DirectWasteAuditInputSchema],
    ["yandex_direct_audit_bids", DirectAuditBidsInputSchema],
    ["yandex_direct_get_bids", DirectGetBidsInputSchema],
    ["yandex_direct_audit_keywords", DirectAuditKeywordsInputSchema],
    ["yandex_direct_audit_creatives", DirectAuditCreativesInputSchema],
    ["yandex_direct_list_retargeting", DirectListRetargetingInputSchema],
    ["yandex_direct_list_clients", DirectListClientsInputSchema],
    ["yandex_direct_dictionaries", DirectDictionariesInputSchema],
    ["yandex_metrika_list_goals", MetrikaListGoalsInputSchema],
    ["yandex_metrika_direct_report", MetrikaDirectReportInputSchema],
    ["yandex_direct_metrika_reconcile", DirectMetrikaReconcileInputSchema],
  ] as const;

  const expectedNewOpsTools = [
    ["yandex_direct_set_bids", DirectSetBidsInputSchema],
    ["yandex_direct_manage_keywords", DirectManageKeywordsInputSchema],
    ["yandex_direct_negative_keyword_sets", DirectNegativeKeywordSetsInputSchema],
    ["yandex_direct_excluded_sites", DirectExcludedSitesInputSchema],
  ] as const;

  it("registers all 18 new tools with valid 1-to-1 schemas and accurate annotations", async () => {
    const toolsByName = await listToolsFromRegistries();

    for (const [name, schema] of expectedNewReadTools) {
      const tool = toolsByName.get(name);
      expect(tool, `missing read tool ${name}`).toBeDefined();
      expect(tool!.description?.trim().length).toBeGreaterThan(20);
      expect(tool!.annotations).toEqual(READ_ONLY);
      expect(tool!.inputSchema.type).toBe("object");
      const schemaProps = Object.keys(tool!.inputSchema.properties ?? {}).sort();
      const zodProps = Object.keys(schema.shape).sort();
      expect(schemaProps).toEqual(zodProps);
    }

    for (const [name, schema] of expectedNewOpsTools) {
      const tool = toolsByName.get(name);
      expect(tool, `missing ops tool ${name}`).toBeDefined();
      expect(tool!.description?.trim().length).toBeGreaterThan(20);
      expect(tool!.annotations?.readOnlyHint).not.toBe(true);
      expect(tool!.inputSchema.type).toBe("object");
      const schemaProps = Object.keys(tool!.inputSchema.properties ?? {}).sort();
      const zodProps = Object.keys(schema.shape).sort();
      expect(schemaProps).toEqual(zodProps);
    }
  });

  it("exposes all upgraded Phase 2 parameters and optionality on existing Direct tools", async () => {
    const toolsByName = await listToolsFromRegistries();

    const listAds = toolsByName.get("yandex_direct_list_ads")!;
    expect(listAds).toBeDefined();
    expect(listAds.inputSchema.required ?? []).not.toContain("ad_group_ids");
    expect(listAds.inputSchema.properties).toHaveProperty("api_version");
    expect((listAds.inputSchema.properties?.api_version as { enum?: string[] }).enum).toEqual(["v5", "v501"]);

    const listKeywords = toolsByName.get("yandex_direct_list_keywords")!;
    expect(listKeywords).toBeDefined();
    expect(listKeywords.inputSchema.required ?? []).not.toContain("ad_group_ids");

    const getStats = toolsByName.get("yandex_direct_get_stats")!;
    expect(getStats).toBeDefined();
    expect(getStats.inputSchema.required ?? []).not.toContain("report_name");
    for (const key of ["goals", "attribution_models", "include_tsv", "currency_units"]) {
      expect(getStats.inputSchema.properties).toHaveProperty(key);
    }

    const getSearchTerms = toolsByName.get("yandex_direct_get_search_terms")!;
    expect(getSearchTerms).toBeDefined();
    for (const key of [
      "goals",
      "attribution_models",
      "aggregate",
      "zero_conversions_only",
      "min_impressions",
      "min_clicks",
      "min_cost",
      "sort_by",
      "limit",
    ]) {
      expect(getSearchTerms.inputSchema.properties).toHaveProperty(key);
    }

    const getCampaignDetails = toolsByName.get("yandex_direct_get_campaign_details")!;
    expect(getCampaignDetails).toBeDefined();
    expect((getCampaignDetails.inputSchema.properties?.api_version as { enum?: string[] }).enum).toEqual([
      "auto",
      "v5",
      "v501",
    ]);
    expect(getCampaignDetails.inputSchema.properties).toHaveProperty("include_negative_keywords");
    expect(getCampaignDetails.inputSchema.properties).toHaveProperty("include_excluded_sites");

    const setBidModifiers = toolsByName.get("yandex_direct_set_bid_modifiers")!;
    expect(setBidModifiers).toBeDefined();
    const typesItemsEnum = (
      setBidModifiers.inputSchema.properties?.types as { items?: { enum?: string[] } }
    )?.items?.enum;
    expect(typesItemsEnum).toContain("ALL");
    expect(setBidModifiers.inputSchema.properties).toHaveProperty("only_negative");

    const updateBudgets = toolsByName.get("yandex_direct_update_budgets")!;
    expect(updateBudgets).toBeDefined();
    const updateBudgetsReq = updateBudgets.inputSchema.required ?? [];
    for (const optionalKey of ["campaign_ids", "daily_budget_micros", "confirm", "acknowledge_live"]) {
      expect(updateBudgetsReq).not.toContain(optionalKey);
    }
    for (const key of ["updates", "weekly_budget_micros", "dry_run"]) {
      expect(updateBudgets.inputSchema.properties).toHaveProperty(key);
    }
  });
});
