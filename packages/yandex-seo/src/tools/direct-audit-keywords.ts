import { z } from "zod";
import { errorToMcpContent } from "@ohmy-seo/mcp-core/errors";
import { createStderrLogger, fetchDirectPaginated } from "../lib/direct-batch.js";

const logger = createStderrLogger("direct-audit-keywords");

const AUDIT_MAX_FETCH = 50_000;
const AUTOTARGETING_RE = /^-+autotargeting$/i;
const OPERATOR_CHARS_RE = /["[\]!+]/g;

export const DirectAuditKeywordsInputSchema = z.object({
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

interface DirectCampaignRecord {
  Id: number;
  Name?: string;
  State?: string;
  Status?: string;
  NegativeKeywords?: { Items?: string[] } | null;
}

interface DirectAdGroupRecord {
  Id: number;
  Name?: string;
  CampaignId: number;
  Status?: string;
  ServingStatus?: string;
  NegativeKeywords?: { Items?: string[] } | null;
}

interface DirectKeywordRecord {
  Id: number;
  AdGroupId: number;
  CampaignId: number;
  Keyword?: string;
  State?: string;
  Status?: string;
  ServingStatus?: string;
}

interface ParsedKeyword {
  id: number;
  adGroupId: number;
  campaignId: number;
  raw: string;
  normalizedDuplicateKey: string;
  positiveTokens: string[];
  positiveTokenSet: Set<string>;
  inlineNegatives: string[][];
}

function mcpJson(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true as const } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function stripOperators(token: string): string {
  return token.replace(OPERATOR_CHARS_RE, "").toLowerCase().trim();
}

function normalizeNegativeTokens(phrase: string): string[] {
  if (!phrase) return [];
  return phrase
    .trim()
    .split(/\s+/)
    .map((part) => stripOperators(part.replace(/^-+/, "")))
    .filter((t) => t.length > 0);
}

function parseKeywordPhrase(rawPhrase: string): Omit<ParsedKeyword, "id" | "adGroupId" | "campaignId" | "raw"> | null {
  const trimmed = rawPhrase.trim();
  if (!trimmed || AUTOTARGETING_RE.test(trimmed)) {
    return null;
  }

  const rawTokens = trimmed.split(/\s+/);
  const duplicateTokens: string[] = [];
  const positiveTokens: string[] = [];
  const inlineNegatives: string[][] = [];

  for (const rawToken of rawTokens) {
    if (AUTOTARGETING_RE.test(rawToken)) {
      continue;
    }
    if (rawToken.startsWith("-")) {
      const cleanedNeg = stripOperators(rawToken.replace(/^-+/, ""));
      if (cleanedNeg) {
        duplicateTokens.push(`-${cleanedNeg}`);
        inlineNegatives.push([cleanedNeg]);
      }
      continue;
    }

    const cleaned = stripOperators(rawToken);
    if (cleaned) {
      duplicateTokens.push(cleaned);
      positiveTokens.push(cleaned);
    }
  }

  if (positiveTokens.length === 0) {
    return null;
  }

  const uniquePositive = [...new Set(positiveTokens)].sort();
  const normalizedDuplicateKey = [...duplicateTokens].sort().join(" ");

  return {
    normalizedDuplicateKey,
    positiveTokens: uniquePositive,
    positiveTokenSet: new Set(uniquePositive),
    inlineNegatives,
  };
}

function isActiveKeyword(kw: DirectKeywordRecord): boolean {
  return kw.State === undefined || kw.State === "ON";
}

function isStrictSubset(smaller: Set<string>, larger: Set<string>): boolean {
  if (smaller.size === 0 || smaller.size >= larger.size) return false;
  for (const token of smaller) {
    if (!larger.has(token)) return false;
  }
  return true;
}

function hasCrossNegation(
  broader: ParsedKeyword,
  groupNegatives: string[][],
  narrowerTokens: Set<string>,
  extraTokens: string[],
): boolean {
  const extraSet = new Set(extraTokens);
  const allNegatives = [...broader.inlineNegatives, ...groupNegatives];
  for (const negTokens of allNegatives) {
    if (negTokens.length === 0) continue;
    // A negative phrase blocks the narrower intent when all its words belong
    // to the narrower phrase and at least one comes from the extra tokens.
    const allInNarrower = negTokens.every((t) => narrowerTokens.has(t));
    const hitsExtra = negTokens.some((t) => extraSet.has(t));
    if (allInNarrower && hitsExtra) {
      return true;
    }
  }
  return false;
}

function roundSharePct(count: number, total: number): number {
  if (total <= 0) return 0;
  return Number(((count / total) * 100).toFixed(2));
}

export async function runDirectAuditKeywords(input: z.input<typeof DirectAuditKeywordsInputSchema>) {
  const parsed = DirectAuditKeywordsInputSchema.parse(input);
  const warnings: string[] = [];

  try {
    const campaignCriteria: Record<string, unknown> = parsed.campaign_ids
      ? { Ids: parsed.campaign_ids }
      : { States: ["ON"] };

    const campaignsRes = await fetchDirectPaginated<DirectCampaignRecord>({
      endpoint: "/json/v5/campaigns",
      resultKey: "Campaigns",
      selectionCriteria: campaignCriteria,
      params: {
        FieldNames: ["Id", "Name", "State", "Status", "NegativeKeywords"],
      },
      account: parsed.account,
      client_login: parsed.client_login,
    });
    warnings.push(...campaignsRes.warnings);

    if (!campaignsRes.ok) {
      logger.error("Failed to fetch campaigns for keyword audit", {
        status: campaignsRes.status,
        error: campaignsRes.error,
      });
      return mcpJson(
        { ok: false, status: campaignsRes.status, body: campaignsRes.error, warnings },
        true,
      );
    }

    const campaigns = campaignsRes.items;
    if (campaigns.length === 0) {
      return mcpJson({
        ok: true,
        summary: {
          campaigns_checked: 0,
          ad_groups_checked: 0,
          keywords_checked: 0,
          active_keywords: 0,
          exact_duplicate_groups: 0,
          exact_duplicate_keywords: 0,
          cannibalization_overlaps: 0,
          blocked_by_negatives: 0,
          rarely_served_ad_groups: 0,
          rarely_served_keywords: 0,
        },
        exact_duplicates: [],
        cannibalization_overlaps: [],
        blocked_by_negatives: [],
        rarely_served: {
          ad_groups: { count: 0, total: 0, share_pct: 0, items: [] },
          keywords: { count: 0, total: 0, share_pct: 0, items: [] },
        },
        warnings,
      });
    }

    const campaignMap = new Map<number, DirectCampaignRecord>();
    const campaignNegativesMap = new Map<number, Array<{ raw: string; tokens: string[] }>>();
    for (const c of campaigns) {
      campaignMap.set(c.Id, c);
      const rawItems = c.NegativeKeywords?.Items ?? [];
      campaignNegativesMap.set(
        c.Id,
        rawItems
          .map((raw) => ({ raw, tokens: normalizeNegativeTokens(raw) }))
          .filter((entry) => entry.tokens.length > 0),
      );
    }

    const targetCampaignIds = campaigns.map((c) => c.Id);
    if (parsed.campaign_ids) {
      const missingIds = parsed.campaign_ids.filter((id) => !campaignMap.has(id));
      if (missingIds.length > 0) {
        warnings.push(`Some requested campaign_ids were not returned: ${missingIds.join(", ")}.`);
      }
    }

    const [adGroupsRes, keywordsRes] = await Promise.all([
      fetchDirectPaginated<DirectAdGroupRecord>({
        endpoint: "/json/v5/adgroups",
        resultKey: "AdGroups",
        selectionCriteria: { CampaignIds: targetCampaignIds },
        params: {
          FieldNames: ["Id", "Name", "CampaignId", "Status", "ServingStatus", "NegativeKeywords"],
        },
        maxTotal: AUDIT_MAX_FETCH,
        account: parsed.account,
        client_login: parsed.client_login,
      }),
      fetchDirectPaginated<DirectKeywordRecord>({
        endpoint: "/json/v5/keywords",
        resultKey: "Keywords",
        selectionCriteria: { CampaignIds: targetCampaignIds },
        params: {
          FieldNames: ["Id", "AdGroupId", "CampaignId", "Keyword", "State", "Status", "ServingStatus"],
        },
        maxTotal: AUDIT_MAX_FETCH,
        account: parsed.account,
        client_login: parsed.client_login,
      }),
    ]);

    warnings.push(...adGroupsRes.warnings, ...keywordsRes.warnings);

    if (!adGroupsRes.ok) {
      logger.error("Failed to fetch ad groups for keyword audit", { status: adGroupsRes.status });
      return mcpJson(
        { ok: false, status: adGroupsRes.status, body: adGroupsRes.error, warnings },
        true,
      );
    }
    if (!keywordsRes.ok) {
      logger.error("Failed to fetch keywords for keyword audit", { status: keywordsRes.status });
      return mcpJson(
        { ok: false, status: keywordsRes.status, body: keywordsRes.error, warnings },
        true,
      );
    }

    const adGroups = adGroupsRes.items;
    const keywords = keywordsRes.items;

    const adGroupMap = new Map<number, DirectAdGroupRecord>();
    const groupNegativesMap = new Map<number, Array<{ raw: string; tokens: string[] }>>();
    for (const g of adGroups) {
      adGroupMap.set(g.Id, g);
      const rawItems = g.NegativeKeywords?.Items ?? [];
      groupNegativesMap.set(
        g.Id,
        rawItems
          .map((raw) => ({ raw, tokens: normalizeNegativeTokens(raw) }))
          .filter((entry) => entry.tokens.length > 0),
      );
    }

    const activeKeywords = keywords.filter(isActiveKeyword);
    const parsedKeywords: ParsedKeyword[] = [];
    for (const kw of activeKeywords) {
      if (typeof kw.Keyword !== "string") continue;
      const parsedPhrase = parseKeywordPhrase(kw.Keyword);
      if (!parsedPhrase) continue;
      parsedKeywords.push({
        id: kw.Id,
        adGroupId: kw.AdGroupId,
        campaignId: kw.CampaignId,
        raw: kw.Keyword,
        ...parsedPhrase,
      });
    }

    // 1. Exact duplicates across >1 ad group / campaign
    const byNormalized = new Map<string, ParsedKeyword[]>();
    for (const pk of parsedKeywords) {
      const bucket = byNormalized.get(pk.normalizedDuplicateKey);
      if (bucket) bucket.push(pk);
      else byNormalized.set(pk.normalizedDuplicateKey, [pk]);
    }

    const allDuplicates: Array<{
      normalized_phrase: string;
      ad_group_count: number;
      campaign_count: number;
      occurrences: Array<{
        keyword_id: number;
        keyword: string;
        ad_group_id: number;
        ad_group_name?: string;
        campaign_id: number;
        campaign_name?: string;
      }>;
    }> = [];
    let duplicateKeywordsCount = 0;

    for (const [normalized, group] of byNormalized) {
      const uniqueAdGroups = new Set(group.map((g) => g.adGroupId));
      const uniqueCampaigns = new Set(group.map((g) => g.campaignId));
      if (uniqueAdGroups.size > 1 || uniqueCampaigns.size > 1) {
        duplicateKeywordsCount += group.length;
        allDuplicates.push({
          normalized_phrase: normalized,
          ad_group_count: uniqueAdGroups.size,
          campaign_count: uniqueCampaigns.size,
          occurrences: group.map((g) => ({
            keyword_id: g.id,
            keyword: g.raw,
            ad_group_id: g.adGroupId,
            ad_group_name: adGroupMap.get(g.adGroupId)?.Name,
            campaign_id: g.campaignId,
            campaign_name: campaignMap.get(g.campaignId)?.Name,
          })),
        });
      }
    }
    allDuplicates.sort((a, b) => b.occurrences.length - a.occurrences.length);

    // 2. Cannibalization overlaps (broader phrase strict subset of narrower phrase across groups without cross-negation)
    const tokenFrequency = new Map<string, number>();
    for (const pk of parsedKeywords) {
      for (const token of pk.positiveTokens) {
        tokenFrequency.set(token, (tokenFrequency.get(token) ?? 0) + 1);
      }
    }

    // Index each keyword by its rarest positive token to avoid O(N^2) scans
    const byRarestToken = new Map<string, ParsedKeyword[]>();
    for (const pk of parsedKeywords) {
      let rarestToken = pk.positiveTokens[0];
      let rarestCount = tokenFrequency.get(rarestToken) ?? Infinity;
      for (let i = 1; i < pk.positiveTokens.length; i++) {
        const candidate = pk.positiveTokens[i];
        const count = tokenFrequency.get(candidate) ?? Infinity;
        if (count < rarestCount) {
          rarestToken = candidate;
          rarestCount = count;
        }
      }
      const bucket = byRarestToken.get(rarestToken);
      if (bucket) bucket.push(pk);
      else byRarestToken.set(rarestToken, [pk]);
    }

    const allOverlaps: Array<{
      broader_keyword_id: number;
      broader_keyword: string;
      broader_ad_group_id: number;
      broader_campaign_id: number;
      narrower_keyword_id: number;
      narrower_keyword: string;
      narrower_ad_group_id: number;
      narrower_campaign_id: number;
      missing_cross_negatives: string[];
    }> = [];

    for (const narrower of parsedKeywords) {
      if (narrower.positiveTokenSet.size < 2) continue;
      for (const token of narrower.positiveTokens) {
        const candidates = byRarestToken.get(token);
        if (!candidates) continue;
        for (const broader of candidates) {
          if (broader.adGroupId === narrower.adGroupId) continue;
          if (!isStrictSubset(broader.positiveTokenSet, narrower.positiveTokenSet)) continue;

          const extraTokens = narrower.positiveTokens.filter((t) => !broader.positiveTokenSet.has(t));
          const broaderGroupNegs = (groupNegativesMap.get(broader.adGroupId) ?? []).map((n) => n.tokens);
          if (hasCrossNegation(broader, broaderGroupNegs, narrower.positiveTokenSet, extraTokens)) {
            continue;
          }

          allOverlaps.push({
            broader_keyword_id: broader.id,
            broader_keyword: broader.raw,
            broader_ad_group_id: broader.adGroupId,
            broader_campaign_id: broader.campaignId,
            narrower_keyword_id: narrower.id,
            narrower_keyword: narrower.raw,
            narrower_ad_group_id: narrower.adGroupId,
            narrower_campaign_id: narrower.campaignId,
            missing_cross_negatives: extraTokens,
          });
        }
      }
    }
    allOverlaps.sort((a, b) => a.missing_cross_negatives.length - b.missing_cross_negatives.length);

    // 3. Blocked by campaign- or group-level negative keywords
    const allBlocked: Array<{
      keyword_id: number;
      keyword: string;
      ad_group_id: number;
      ad_group_name?: string;
      campaign_id: number;
      campaign_name?: string;
      level: "campaign" | "ad_group";
      negative_keyword: string;
    }> = [];

    for (const pk of parsedKeywords) {
      const campNegs = campaignNegativesMap.get(pk.campaignId) ?? [];
      for (const neg of campNegs) {
        if (neg.tokens.every((t) => pk.positiveTokenSet.has(t))) {
          allBlocked.push({
            keyword_id: pk.id,
            keyword: pk.raw,
            ad_group_id: pk.adGroupId,
            ad_group_name: adGroupMap.get(pk.adGroupId)?.Name,
            campaign_id: pk.campaignId,
            campaign_name: campaignMap.get(pk.campaignId)?.Name,
            level: "campaign",
            negative_keyword: neg.raw,
          });
        }
      }

      const grpNegs = groupNegativesMap.get(pk.adGroupId) ?? [];
      for (const neg of grpNegs) {
        if (neg.tokens.every((t) => pk.positiveTokenSet.has(t))) {
          allBlocked.push({
            keyword_id: pk.id,
            keyword: pk.raw,
            ad_group_id: pk.adGroupId,
            ad_group_name: adGroupMap.get(pk.adGroupId)?.Name,
            campaign_id: pk.campaignId,
            campaign_name: campaignMap.get(pk.campaignId)?.Name,
            level: "ad_group",
            negative_keyword: neg.raw,
          });
        }
      }
    }

    // 4. RARELY_SERVED ad groups and keywords
    const nonArchivedKeywords = keywords.filter((kw) => kw.State !== "ARCHIVED");
    const rarelyServedAdGroups = adGroups.filter((g) => g.ServingStatus === "RARELY_SERVED");
    const rarelyServedKeywords = nonArchivedKeywords.filter((kw) => kw.ServingStatus === "RARELY_SERVED");

    const topN = parsed.top_n;

    logger.info("Keyword audit complete", {
      campaigns: campaigns.length,
      adGroups: adGroups.length,
      keywords: keywords.length,
      exactDuplicateGroups: allDuplicates.length,
      cannibalizationOverlaps: allOverlaps.length,
      blockedByNegatives: allBlocked.length,
      rarelyServedAdGroups: rarelyServedAdGroups.length,
      rarelyServedKeywords: rarelyServedKeywords.length,
    });

    return mcpJson({
      ok: true,
      summary: {
        campaigns_checked: campaigns.length,
        ad_groups_checked: adGroups.length,
        keywords_checked: keywords.length,
        active_keywords: activeKeywords.length,
        exact_duplicate_groups: allDuplicates.length,
        exact_duplicate_keywords: duplicateKeywordsCount,
        cannibalization_overlaps: allOverlaps.length,
        blocked_by_negatives: allBlocked.length,
        rarely_served_ad_groups: rarelyServedAdGroups.length,
        rarely_served_keywords: rarelyServedKeywords.length,
      },
      exact_duplicates: allDuplicates.slice(0, topN),
      cannibalization_overlaps: allOverlaps.slice(0, topN),
      blocked_by_negatives: allBlocked.slice(0, topN),
      rarely_served: {
        ad_groups: {
          count: rarelyServedAdGroups.length,
          total: adGroups.length,
          share_pct: roundSharePct(rarelyServedAdGroups.length, adGroups.length),
          items: rarelyServedAdGroups.slice(0, topN).map((g) => ({
            ad_group_id: g.Id,
            name: g.Name,
            campaign_id: g.CampaignId,
            serving_status: g.ServingStatus,
          })),
        },
        keywords: {
          count: rarelyServedKeywords.length,
          total: nonArchivedKeywords.length,
          share_pct: roundSharePct(rarelyServedKeywords.length, nonArchivedKeywords.length),
          items: rarelyServedKeywords.slice(0, topN).map((kw) => ({
            keyword_id: kw.Id,
            keyword: kw.Keyword ?? "",
            ad_group_id: kw.AdGroupId,
            campaign_id: kw.CampaignId,
            serving_status: kw.ServingStatus,
          })),
        },
      },
      warnings,
    });
  } catch (e) {
    logger.error("Keyword audit threw error", {
      error: e instanceof Error ? e.message : String(e),
    });
    return errorToMcpContent(e);
  }
}
