import {
  DIRECT_MAX_ADGROUP_IDS,
  DIRECT_MAX_CAMPAIGN_IDS,
  DIRECT_MAX_OBJECT_IDS,
  MICROS_PER_UNIT,
  chunkArray,
  createStderrLogger,
  currencyToMicros,
  fetchDirectPaginated,
  microsToCurrency,
} from "./direct-batch.js";

export { MICROS_PER_UNIT };

const bidsLogger = createStderrLogger("direct-bids");

// ---------------------------------------------------------------------------
// Types — KeywordBids.get & Keywords.get enrichment
// ---------------------------------------------------------------------------

export interface AuctionBidItem {
  TrafficVolume: number;
  Bid: number;
  Price: number;
}

export interface NetworkCoverageItem {
  Probability: number;
  Price: number;
}

export interface KeywordBidRecord {
  KeywordId: number;
  AdGroupId: number;
  CampaignId: number;
  ServingStatus?: string;
  Search?: {
    Bid?: number | null;
    AuctionBids?: {
      AuctionBidItems?: AuctionBidItem[];
    } | null;
  } | null;
  Network?: {
    Bid?: number | null;
    Coverage?: {
      CoverageItems?: NetworkCoverageItem[];
      Items?: NetworkCoverageItem[];
    } | null;
  } | null;
  Keyword?: string;
  State?: string;
  Status?: string;
  CampaignName?: string;
}

export interface FetchKeywordBidsOptions {
  campaign_ids?: number[];
  ad_group_ids?: number[];
  keyword_ids?: number[];
  serving_statuses?: string[];
  include_forecast?: boolean;
  include_keyword_text?: boolean;
  max_total?: number;
  account?: string;
  client_login?: string;
  force_refresh?: boolean;
}

export type FetchKeywordBidsResult =
  | {
      ok: true;
      records: KeywordBidRecord[];
      truncated: boolean;
      warnings: string[];
    }
  | {
      ok: false;
      status: number;
      error: unknown;
      records: KeywordBidRecord[];
      truncated: boolean;
      warnings: string[];
    };

interface DirectKeywordMeta {
  Id: number;
  Keyword?: string;
  State?: string;
  Status?: string;
  ServingStatus?: string;
}

const DEFAULT_MAX_TOTAL = DIRECT_MAX_OBJECT_IDS;

/**
 * Fetch keyword bids (plus optional auction forecast and keyword text metadata)
 * from Yandex Direct `/json/v5/keywordbids` and `/json/v5/keywords`.
 *
 * Handles Direct's per-request limits (`CampaignIds` <= 10, `AdGroupIds` <= 1000,
 * `KeywordIds` <= 10000) and `LimitedBy` pagination.
 */
export async function fetchKeywordBidsWithMeta(
  opts: FetchKeywordBidsOptions,
): Promise<FetchKeywordBidsResult> {
  const includeForecast = opts.include_forecast ?? true;
  const includeKeywordText = opts.include_keyword_text ?? true;
  const maxTotal = opts.max_total ?? DEFAULT_MAX_TOTAL;
  const warnings: string[] = [];

  if (maxTotal <= 0) {
    return { ok: true, records: [], truncated: false, warnings };
  }

  const hasEmptyFilter =
    (opts.campaign_ids !== undefined && opts.campaign_ids.length === 0) ||
    (opts.ad_group_ids !== undefined && opts.ad_group_ids.length === 0) ||
    (opts.keyword_ids !== undefined && opts.keyword_ids.length === 0);

  if (hasEmptyFilter) {
    warnings.push("Empty ID filter provided; returning 0 keyword bid records.");
    return { ok: true, records: [], truncated: false, warnings };
  }

  const keywordChunks: Array<number[] | undefined> =
    opts.keyword_ids && opts.keyword_ids.length > 0
      ? chunkArray(opts.keyword_ids, DIRECT_MAX_OBJECT_IDS)
      : [undefined];

  const needManualAdGroupChunking =
    Boolean(opts.ad_group_ids && opts.ad_group_ids.length > DIRECT_MAX_ADGROUP_IDS) &&
    Boolean(opts.campaign_ids && opts.campaign_ids.length > DIRECT_MAX_CAMPAIGN_IDS);

  const adGroupChunks: Array<number[] | undefined> = needManualAdGroupChunking
    ? chunkArray(opts.ad_group_ids!, DIRECT_MAX_ADGROUP_IDS)
    : [opts.ad_group_ids];

  const searchFieldNames = includeForecast ? ["Bid", "AuctionBids"] : ["Bid"];
  const networkFieldNames = ["Bid", "Coverage"];
  const fieldNames = ["KeywordId", "AdGroupId", "CampaignId", "ServingStatus"];

  const records: KeywordBidRecord[] = [];
  let truncated = false;
  let totalChunks = 0;

  outer: for (let kwIdx = 0; kwIdx < keywordChunks.length; kwIdx++) {
    const keywordSlice = keywordChunks[kwIdx];

    for (let agIdx = 0; agIdx < adGroupChunks.length; agIdx++) {
      const adGroupSlice = adGroupChunks[agIdx];
      const remaining = maxTotal - records.length;

      if (remaining <= 0) {
        truncated = true;
        warnings.push(`Reached max_total (${maxTotal}); skipped remaining selection chunk(s).`);
        break outer;
      }

      const selectionCriteria: Record<string, unknown> = {};
      if (opts.campaign_ids && opts.campaign_ids.length > 0) {
        selectionCriteria.CampaignIds = opts.campaign_ids;
      }
      if (adGroupSlice && adGroupSlice.length > 0) {
        selectionCriteria.AdGroupIds = adGroupSlice;
      }
      if (keywordSlice && keywordSlice.length > 0) {
        selectionCriteria.KeywordIds = keywordSlice;
      }
      if (opts.serving_statuses && opts.serving_statuses.length > 0) {
        selectionCriteria.ServingStatuses = opts.serving_statuses;
      }

      const chunkField =
        opts.campaign_ids && opts.campaign_ids.length > DIRECT_MAX_CAMPAIGN_IDS
          ? "CampaignIds"
          : adGroupSlice && adGroupSlice.length > DIRECT_MAX_ADGROUP_IDS
            ? "AdGroupIds"
            : undefined;

      const res = await fetchDirectPaginated<KeywordBidRecord>({
        endpoint: "/json/v5/keywordbids",
        resultKey: "KeywordBids",
        selectionCriteria,
        params: {
          FieldNames: fieldNames,
          SearchFieldNames: searchFieldNames,
          NetworkFieldNames: networkFieldNames,
        },
        chunkField,
        maxTotal: remaining,
        account: opts.account,
        client_login: opts.client_login,
        force_refresh: opts.force_refresh,
      });

      totalChunks += res.chunks;
      warnings.push(...res.warnings);
      records.push(...res.items);
      if (res.truncated) {
        truncated = true;
      }

      if (!res.ok) {
        bidsLogger.error("Failed to fetch keyword bids", {
          status: res.status,
          error: res.error,
          fetchedSoFar: records.length,
        });
        return {
          ok: false,
          status: res.status,
          error: res.error,
          records,
          truncated,
          warnings,
        };
      }

      const hasMoreSlices = kwIdx < keywordChunks.length - 1 || agIdx < adGroupChunks.length - 1;
      if (records.length >= maxTotal && hasMoreSlices) {
        truncated = true;
        warnings.push(`Reached max_total (${maxTotal}); skipped remaining selection chunk(s).`);
        break outer;
      }
    }
  }

  bidsLogger.debug("Fetched keyword bids pages", {
    totalRecords: records.length,
    chunks: totalChunks,
    includeForecast,
    includeKeywordText,
  });

  let joinedKeywords = 0;
  if (includeKeywordText && records.length > 0) {
    const uniqueKeywordIds = Array.from(
      new Set(
        records
          .map((r) => r.KeywordId)
          .filter((id) => typeof id === "number" && Number.isFinite(id)),
      ),
    );

    if (uniqueKeywordIds.length > 0) {
      const kwRes = await fetchDirectPaginated<DirectKeywordMeta>({
        endpoint: "/json/v5/keywords",
        resultKey: "Keywords",
        selectionCriteria: { Ids: uniqueKeywordIds },
        params: {
          FieldNames: ["Id", "Keyword", "State", "Status", "ServingStatus"],
        },
        chunkField: "Ids",
        maxTotal: uniqueKeywordIds.length,
        account: opts.account,
        client_login: opts.client_login,
        force_refresh: opts.force_refresh,
      });

      warnings.push(...kwRes.warnings);

      if (!kwRes.ok) {
        const msg = `Keyword text lookup failed (status ${kwRes.status}); returning bid records without keyword text.`;
        warnings.push(msg);
        bidsLogger.warn("Keyword text enrichment failed", {
          status: kwRes.status,
          requestedIds: uniqueKeywordIds.length,
        });
      } else {
        const kwMap = new Map<number, DirectKeywordMeta>();
        for (const item of kwRes.items) {
          if (typeof item.Id === "number") {
            kwMap.set(item.Id, item);
          }
        }

        for (const record of records) {
          const meta = kwMap.get(record.KeywordId);
          if (!meta) continue;
          joinedKeywords++;
          if (meta.Keyword !== undefined) record.Keyword = meta.Keyword;
          if (meta.State !== undefined) record.State = meta.State;
          if (meta.Status !== undefined) record.Status = meta.Status;
          if (!record.ServingStatus && meta.ServingStatus !== undefined) {
            record.ServingStatus = meta.ServingStatus;
          }
        }

        bidsLogger.debug("Enriched keyword bids with keyword metadata", {
          requestedIds: uniqueKeywordIds.length,
          fetchedKeywords: kwRes.items.length,
          joinedKeywords,
          keywordChunks: kwRes.chunks,
        });
      }
    }
  }

  let missingForecasts = 0;
  if (includeForecast) {
    for (const record of records) {
      const items = record.Search?.AuctionBids?.AuctionBidItems;
      if (!Array.isArray(items) || items.length === 0) {
        missingForecasts++;
      }
    }
    if (missingForecasts > 0) {
      bidsLogger.warn("Some keyword bid records are missing auction forecast", {
        missingForecasts,
        totalRecords: records.length,
      });
    }
  }

  bidsLogger.info("Keyword bids fetch summary", {
    totalRecords: records.length,
    joinedKeywords,
    missingForecasts,
    truncated,
  });

  return {
    ok: true,
    records,
    truncated,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Auction coverage analysis
// ---------------------------------------------------------------------------

export type CoverageBucket =
  | "no_forecast"
  | "skipped"
  | "parked"
  | "gte_100"
  | "95_99"
  | "85_94"
  | "65_84"
  | "lt_65"
  | "zero";

export interface ForecastTier {
  volume: number;
  bid: number;
  price: number;
}

export interface AnalyzeAuctionCoverageOptions {
  targetVolume?: number;
  parkedThreshold?: number;
  overpaidMultiplier?: number;
  skipCampaignPrefixes?: string[];
}

export interface AuctionCoverageAnalysis {
  keyword_id: number;
  ad_group_id: number;
  campaign_id: number;
  keyword?: string;
  serving_status?: string;
  bid_micros: number;
  bid_currency: number;
  current_volume_pct: number;
  max_volume_pct: number;
  need100: number | null;
  need95: number | null;
  need85: number | null;
  need65: number | null;
  need15: number | null;
  need_target: number | null;
  price95: number | null;
  gap_to_target: number;
  bucket: CoverageBucket;
  overpaid: boolean;
  forecast_tiers: ForecastTier[];
}

function findMinTierAtOrAbove(
  items: AuctionBidItem[],
  threshold: number,
): { bid: number; price: number } | null {
  const candidates = items.filter((item) => item.TrafficVolume >= threshold);
  if (candidates.length === 0) return null;

  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const item = candidates[i]!;
    if (
      item.TrafficVolume < best.TrafficVolume ||
      (item.TrafficVolume === best.TrafficVolume && item.Bid < best.Bid)
    ) {
      best = item;
    }
  }

  return {
    bid: microsToCurrency(best.Bid),
    price: microsToCurrency(best.Price),
  };
}

/**
 * Analyze a single keyword's search bid against Direct's `AuctionBids` forecast
 * tiers, producing coverage %, currency gaps, bucket classification, and
 * overpay detection.
 */
export function analyzeAuctionCoverage(
  record: KeywordBidRecord,
  opts?: AnalyzeAuctionCoverageOptions,
): AuctionCoverageAnalysis {
  const targetVolume = opts?.targetVolume ?? 95;
  const parkedThreshold = opts?.parkedThreshold ?? 5;
  const overpaidMultiplier = opts?.overpaidMultiplier ?? 2.0;
  const skipPrefixes = opts?.skipCampaignPrefixes ?? [];

  const rawBid = record.Search?.Bid;
  const bidMicros =
    typeof rawBid === "number" && Number.isFinite(rawBid) && rawBid >= 0
      ? Math.round(rawBid)
      : 0;
  const bidCurrency = microsToCurrency(bidMicros);

  const rawItems = record.Search?.AuctionBids?.AuctionBidItems;
  const validItems: AuctionBidItem[] = Array.isArray(rawItems)
    ? rawItems
        .filter(
          (item): item is AuctionBidItem =>
            Boolean(item) &&
            typeof item.TrafficVolume === "number" &&
            Number.isFinite(item.TrafficVolume) &&
            typeof item.Bid === "number" &&
            Number.isFinite(item.Bid),
        )
        .map((item) => ({
          TrafficVolume: item.TrafficVolume,
          Bid: item.Bid,
          Price: typeof item.Price === "number" && Number.isFinite(item.Price) ? item.Price : 0,
        }))
        .sort((a, b) => b.TrafficVolume - a.TrafficVolume || b.Bid - a.Bid)
    : [];

  const forecastTiers: ForecastTier[] = validItems.map((item) => ({
    volume: item.TrafficVolume,
    bid: microsToCurrency(item.Bid),
    price: microsToCurrency(item.Price),
  }));

  const maxVolumePct =
    validItems.length > 0 ? Math.max(...validItems.map((i) => i.TrafficVolume)) : 0;

  const affordableTiers = validItems.filter((item) => item.Bid <= bidMicros);
  const currentVolumePct =
    affordableTiers.length > 0 ? Math.max(...affordableTiers.map((i) => i.TrafficVolume)) : 0;

  const need100 = findMinTierAtOrAbove(validItems, 100)?.bid ?? null;
  const tier95 = findMinTierAtOrAbove(validItems, 95);
  const need95 = tier95?.bid ?? null;
  const price95 = tier95?.price ?? null;
  const need85 = findMinTierAtOrAbove(validItems, 85)?.bid ?? null;
  const need65 = findMinTierAtOrAbove(validItems, 65)?.bid ?? null;
  const need15 = findMinTierAtOrAbove(validItems, 15)?.bid ?? null;
  const needTarget = findMinTierAtOrAbove(validItems, targetVolume)?.bid ?? null;

  const rawGap = needTarget !== null ? needTarget - bidCurrency : 0;
  const roundedGap = rawGap > 0 ? Number(rawGap.toFixed(2)) : 0;
  const gapToTarget = roundedGap === 0 ? 0 : roundedGap;

  const campaignName = record.CampaignName;
  const isSkipped =
    typeof campaignName === "string" &&
    skipPrefixes.some((prefix) => prefix.length > 0 && campaignName.startsWith(prefix));

  let bucket: CoverageBucket;
  if (isSkipped) {
    bucket = "skipped";
  } else if (validItems.length === 0) {
    bucket = "no_forecast";
    bidsLogger.warn("Missing auction forecast for keyword", {
      keyword_id: record.KeywordId,
      campaign_id: record.CampaignId,
    });
  } else if (bidMicros > 0 && bidCurrency <= parkedThreshold) {
    bucket = "parked";
  } else if (currentVolumePct >= 100) {
    bucket = "gte_100";
  } else if (currentVolumePct >= 95) {
    bucket = "95_99";
  } else if (currentVolumePct >= 85) {
    bucket = "85_94";
  } else if (currentVolumePct >= 65) {
    bucket = "65_84";
  } else if (currentVolumePct > 0) {
    bucket = "lt_65";
  } else {
    bucket = "zero";
  }

  const overpaid =
    need100 !== null && need100 > 0 && bidCurrency > need100 * overpaidMultiplier;

  return {
    keyword_id: record.KeywordId,
    ad_group_id: record.AdGroupId,
    campaign_id: record.CampaignId,
    ...(record.Keyword !== undefined ? { keyword: record.Keyword } : {}),
    ...(record.ServingStatus !== undefined ? { serving_status: record.ServingStatus } : {}),
    bid_micros: bidMicros,
    bid_currency: bidCurrency,
    current_volume_pct: currentVolumePct,
    max_volume_pct: maxVolumePct,
    need100,
    need95,
    need85,
    need65,
    need15,
    need_target: needTarget,
    price95,
    gap_to_target: gapToTarget,
    bucket,
    overpaid,
    forecast_tiers: forecastTiers,
  };
}

// ---------------------------------------------------------------------------
// Payload builders — KeywordBids.set & KeywordBids.setAuto
// ---------------------------------------------------------------------------

export interface KeywordBidSetInput {
  keyword_id?: number;
  ad_group_id?: number;
  campaign_id?: number;
  search_bid_micros?: number;
  network_bid_micros?: number;
  search_bid_currency?: number;
  network_bid_currency?: number;
  strategy_priority?: "LOW" | "NORMAL" | "HIGH";
}

export interface KeywordBidSetEntry {
  KeywordId?: number;
  AdGroupId?: number;
  CampaignId?: number;
  SearchBid?: number;
  NetworkBid?: number;
  StrategyPriority?: "LOW" | "NORMAL" | "HIGH";
}

export interface KeywordBidSetPayload {
  method: "set";
  params: {
    KeywordBids: KeywordBidSetEntry[];
  };
}

export interface KeywordBidSetAutoInput {
  keyword_id?: number;
  ad_group_id?: number;
  campaign_id?: number;
  target_traffic_volume: number;
  increase_percent?: number;
  bid_ceiling_micros?: number;
  bid_ceiling_currency?: number;
}

export interface KeywordBidSetAutoEntry {
  KeywordId?: number;
  AdGroupId?: number;
  CampaignId?: number;
  BiddingRule: {
    SearchByTrafficVolume: {
      TargetTrafficVolume: number;
      IncreasePercent?: number;
      BidCeiling?: number;
    };
  };
}

export interface KeywordBidSetAutoPayload {
  method: "setAuto";
  params: {
    KeywordBids: KeywordBidSetAutoEntry[];
  };
}

function buildTargetScope(item: {
  keyword_id?: number;
  ad_group_id?: number;
  campaign_id?: number;
}): { KeywordId?: number; AdGroupId?: number; CampaignId?: number } {
  const scopes: Array<["KeywordId" | "AdGroupId" | "CampaignId", number]> = [];
  if (item.keyword_id !== undefined) scopes.push(["KeywordId", item.keyword_id]);
  if (item.ad_group_id !== undefined) scopes.push(["AdGroupId", item.ad_group_id]);
  if (item.campaign_id !== undefined) scopes.push(["CampaignId", item.campaign_id]);

  if (scopes.length !== 1) {
    throw new Error(
      "Each keyword bid item must specify exactly one of keyword_id, ad_group_id, or campaign_id.",
    );
  }

  const [key, value] = scopes[0]!;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${key} must be a positive integer, got ${value}`);
  }
  return { [key]: value };
}

function resolveMicrosBid(
  micros: number | undefined,
  currency: number | undefined,
  fieldName: string,
): number | undefined {
  if (micros !== undefined && currency !== undefined) {
    throw new Error(`Specify either ${fieldName}_micros or ${fieldName}_currency, not both.`);
  }
  if (micros !== undefined) {
    if (!Number.isFinite(micros) || micros < 0) {
      throw new RangeError(`${fieldName}_micros must be a non-negative finite number, got ${micros}`);
    }
    return Math.round(micros);
  }
  if (currency !== undefined) {
    if (!Number.isFinite(currency) || currency < 0) {
      throw new RangeError(
        `${fieldName}_currency must be a non-negative finite number, got ${currency}`,
      );
    }
    return currencyToMicros(currency);
  }
  return undefined;
}

/**
 * Build a `/json/v5/keywordbids` `method: "set"` payload for manual Search/Network bids.
 */
export function buildKeywordBidSetPayload(items: KeywordBidSetInput[]): KeywordBidSetPayload {
  const keywordBids: KeywordBidSetEntry[] = items.map((item) => {
    const scope = buildTargetScope(item);
    const searchBid = resolveMicrosBid(item.search_bid_micros, item.search_bid_currency, "search_bid");
    const networkBid = resolveMicrosBid(
      item.network_bid_micros,
      item.network_bid_currency,
      "network_bid",
    );

    if (searchBid === undefined && networkBid === undefined && item.strategy_priority === undefined) {
      throw new Error(
        "Each keyword bid set item must include search_bid_micros/currency, network_bid_micros/currency, or strategy_priority.",
      );
    }

    const entry: KeywordBidSetEntry = { ...scope };
    if (searchBid !== undefined) entry.SearchBid = searchBid;
    if (networkBid !== undefined) entry.NetworkBid = networkBid;
    if (item.strategy_priority !== undefined) entry.StrategyPriority = item.strategy_priority;
    return entry;
  });

  return {
    method: "set",
    params: {
      KeywordBids: keywordBids,
    },
  };
}

/**
 * Build a `/json/v5/keywordbids` `method: "setAuto"` payload with `SearchByTrafficVolume` rules.
 */
export function buildKeywordBidSetAutoPayload(
  items: KeywordBidSetAutoInput[],
): KeywordBidSetAutoPayload {
  const keywordBids: KeywordBidSetAutoEntry[] = items.map((item) => {
    const scope = buildTargetScope(item);

    if (!Number.isFinite(item.target_traffic_volume) || item.target_traffic_volume <= 0) {
      throw new RangeError(
        `target_traffic_volume must be a positive number, got ${item.target_traffic_volume}`,
      );
    }

    const rule: KeywordBidSetAutoEntry["BiddingRule"]["SearchByTrafficVolume"] = {
      TargetTrafficVolume: Math.round(item.target_traffic_volume),
    };

    if (item.increase_percent !== undefined) {
      if (!Number.isFinite(item.increase_percent) || item.increase_percent < 0) {
        throw new RangeError(
          `increase_percent must be a non-negative finite number, got ${item.increase_percent}`,
        );
      }
      rule.IncreasePercent = Math.round(item.increase_percent);
    }

    const bidCeiling = resolveMicrosBid(
      item.bid_ceiling_micros,
      item.bid_ceiling_currency,
      "bid_ceiling",
    );
    if (bidCeiling !== undefined) {
      rule.BidCeiling = bidCeiling;
    }

    return {
      ...scope,
      BiddingRule: {
        SearchByTrafficVolume: rule,
      },
    };
  });

  return {
    method: "setAuto",
    params: {
      KeywordBids: keywordBids,
    },
  };
}

// ---------------------------------------------------------------------------
// Bid safety guardrails
// ---------------------------------------------------------------------------

export interface BidSafetyEntry {
  id: number;
  current_bid_micros?: number;
  new_bid_micros: number;
  label?: string;
}

export interface ValidateBidSafetyOptions {
  maxIncreaseFactor?: number;
  minBidMicros?: number;
  maxBidMicros?: number;
}

export type BidSafetyViolationCode = "BELOW_MIN_BID" | "ABOVE_MAX_BID" | "EXCEEDS_MULTIPLIER";

export interface BidSafetyViolation {
  id: number;
  code: BidSafetyViolationCode;
  message: string;
  current_bid: number | null;
  new_bid: number;
}

export interface ValidateBidSafetyResult {
  safe: boolean;
  violations: BidSafetyViolation[];
  warnings: string[];
}

/**
 * Validate proposed bid updates against currency floor/ceiling limits and
 * maximum relative increase multiplier before mutating live campaigns.
 */
export function validateBidSafety(
  beforeAfter: BidSafetyEntry[],
  opts: ValidateBidSafetyOptions = {},
): ValidateBidSafetyResult {
  const maxIncreaseFactor = opts.maxIncreaseFactor ?? 3.0;
  const violations: BidSafetyViolation[] = [];
  const warnings: string[] = [];

  for (const entry of beforeAfter) {
    const labelSuffix = entry.label ? ` (${entry.label})` : "";
    const hasCurrent =
      entry.current_bid_micros !== undefined &&
      entry.current_bid_micros !== null &&
      Number.isFinite(entry.current_bid_micros);
    const currentBid = hasCurrent ? entry.current_bid_micros! : null;
    const newBid = entry.new_bid_micros;

    if (!Number.isFinite(newBid) || newBid <= 0) {
      violations.push({
        id: entry.id,
        code: "BELOW_MIN_BID",
        message: `Item ${entry.id}${labelSuffix}: new bid (${newBid} micros) must be positive.`,
        current_bid: currentBid,
        new_bid: newBid,
      });
      continue;
    }

    if (opts.minBidMicros !== undefined && newBid < opts.minBidMicros) {
      violations.push({
        id: entry.id,
        code: "BELOW_MIN_BID",
        message: `Item ${entry.id}${labelSuffix}: new bid ${microsToCurrency(newBid)} (${newBid} micros) is below minimum ${microsToCurrency(opts.minBidMicros)} (${opts.minBidMicros} micros).`,
        current_bid: currentBid,
        new_bid: newBid,
      });
    }

    if (opts.maxBidMicros !== undefined && newBid > opts.maxBidMicros) {
      violations.push({
        id: entry.id,
        code: "ABOVE_MAX_BID",
        message: `Item ${entry.id}${labelSuffix}: new bid ${microsToCurrency(newBid)} (${newBid} micros) exceeds maximum ${microsToCurrency(opts.maxBidMicros)} (${opts.maxBidMicros} micros).`,
        current_bid: currentBid,
        new_bid: newBid,
      });
    }

    if (currentBid === null || currentBid <= 0) {
      warnings.push(
        `Item ${entry.id}${labelSuffix}: current_bid_micros is missing or zero; skipped multiplier check.`,
      );
    } else if (newBid > currentBid * maxIncreaseFactor) {
      const factor = Number((newBid / currentBid).toFixed(2));
      violations.push({
        id: entry.id,
        code: "EXCEEDS_MULTIPLIER",
        message: `Item ${entry.id}${labelSuffix}: new bid ${microsToCurrency(newBid)} is ${factor}x current bid ${microsToCurrency(currentBid)}, exceeding ${maxIncreaseFactor}x safety limit.`,
        current_bid: currentBid,
        new_bid: newBid,
      });
    }
  }

  const safe = violations.length === 0;
  if (!safe) {
    bidsLogger.warn("Bid safety validation failed", {
      checked: beforeAfter.length,
      violations: violations.length,
      warnings: warnings.length,
    });
  } else if (warnings.length > 0) {
    bidsLogger.warn("Bid safety validation passed with warnings", {
      checked: beforeAfter.length,
      warnings: warnings.length,
    });
  } else {
    bidsLogger.debug("Bid safety validation passed", {
      checked: beforeAfter.length,
    });
  }

  return {
    safe,
    violations,
    warnings,
  };
}
