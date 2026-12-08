import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DirectAccountHealthInputSchema,
  runDirectAccountHealth,
} from "../tools/direct-account-health.js";
import {
  DirectAnalyticsInputSchema,
  runDirectAnalytics,
} from "../tools/direct-analytics.js";
import {
  DirectAuditBidsInputSchema,
  runDirectAuditBids,
} from "../tools/direct-audit-bids.js";
import {
  DirectAuditCreativesInputSchema,
  runDirectAuditCreatives,
} from "../tools/direct-audit-creatives.js";
import {
  DirectAuditKeywordsInputSchema,
  runDirectAuditKeywords,
} from "../tools/direct-audit-keywords.js";
import {
  DirectComparePeriodsInputSchema,
  runDirectComparePeriods,
} from "../tools/direct-compare-periods.js";
import {
  DirectDictionariesInputSchema,
  runDirectDictionaries,
} from "../tools/direct-dictionaries.js";
import {
  DirectGetBidsInputSchema,
  runDirectGetBids,
} from "../tools/direct-get-bids.js";
import {
  DirectListClientsInputSchema,
  runDirectListClients,
} from "../tools/direct-list-clients.js";
import {
  DirectListRetargetingInputSchema,
  runDirectListRetargeting,
} from "../tools/direct-list-retargeting.js";
import {
  DirectWasteAuditInputSchema,
  runDirectWasteAudit,
} from "../tools/direct-waste-audit.js";
import { READ_ONLY } from "./_shared.js";

export function registerDirectAnalytics(server: McpServer): void {
  server.registerTool(
    "yandex_direct_account_health",
    {
      title: "Yandex Direct — Account Health Snapshot & Alerts",
      description:
        "Preferred first-step diagnostic for a Yandex Direct account. Inspects active/paused campaigns, " +
        "daily/weekly budgets vs avg CPC, rejected ads, RARELY_SERVED ad groups, negative bid modifiers, " +
        "payment/status blocks, recent 7-day changes, and period spend trends in a single call. " +
        "Returns structured health alerts (high/medium/info) and top campaigns. Read-only.",
      inputSchema: DirectAccountHealthInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectAccountHealth(args),
  );

  server.registerTool(
    "yandex_direct_analytics",
    {
      title: "Yandex Direct — Preset Performance Analytics",
      description:
        "Preferred high-level performance analytics tool for Yandex Direct (prefer over raw yandex_direct_get_stats " +
        "or yandex_direct_api for standard reporting). Supports 11 presets: campaigns, keywords, search_queries, " +
        "goals, slots_devices, placements, geo, demographics, day_of_week, ads, and executive_summary. " +
        "Automatically handles Reports v5 polling, server-side grouping, currency unit conversion, CTR/CPC/CPA/CR, " +
        "per-goal Conversions/Revenue breakdowns, filtering, sorting, and top_n slicing. Read-only.",
      inputSchema: DirectAnalyticsInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectAnalytics(args),
  );

  server.registerTool(
    "yandex_direct_compare_periods",
    {
      title: "Yandex Direct — Period-over-Period Comparison",
      description:
        "Compare two time windows in Yandex Direct across any dimension (campaign, ad_group, keyword, " +
        "search_query, slot, device, geo, placement). Supports presets (last_7_vs_prev_7, last_14_vs_prev_14, " +
        "yesterday_vs_prev_7_avg) or custom date ranges with optional daily normalization, per-goal metrics, " +
        "and ranked top_drops / top_gains deltas. Read-only.",
      inputSchema: DirectComparePeriodsInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectComparePeriods(args),
  );

  server.registerTool(
    "yandex_direct_waste_audit",
    {
      title: "Yandex Direct — Spend Waste & Leakage Audit",
      description:
        "Audit Yandex Direct for wasted spend across 4 buckets: zero-conversion search queries (negative-keyword " +
        "candidates), RSYa placements, keywords, and device/slot/geo segments, plus RARELY_SERVED ad groups " +
        "and remaining ExcludedSites capacity (max 1000/campaign). Returns prioritized leakage candidates " +
        "in currency units. Read-only.",
      inputSchema: DirectWasteAuditInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectWasteAudit(args),
  );

  server.registerTool(
    "yandex_direct_audit_bids",
    {
      title: "Yandex Direct — Auction Bid Coverage Audit",
      description:
        "Audit keyword search bids against Yandex Direct AuctionBids traffic-volume tiers (need100/need95/need85), " +
        "flagging under-target, parked, and overpaid keywords alongside optional 7-day spend/position performance. " +
        "Set propose_changes=true to generate read-only proposed_updates ready for yandex_direct_set_bids. Read-only.",
      inputSchema: DirectAuditBidsInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectAuditBids(args),
  );

  server.registerTool(
    "yandex_direct_get_bids",
    {
      title: "Yandex Direct — Get Live Keyword Bids & Auction Tiers",
      description:
        "Fetch live keyword bids enriched with AuctionBids traffic-volume forecast prices (need100, need95, need85, " +
        "current_volume_pct) and optional keyword phrase text. Filter by campaign_ids, ad_group_ids, or " +
        "keyword_ids (at least one required). Read-only.",
      inputSchema: DirectGetBidsInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectGetBids(args),
  );

  server.registerTool(
    "yandex_direct_audit_keywords",
    {
      title: "Yandex Direct — Keyword Structure & Hygiene Audit",
      description:
        "Audit Yandex Direct keywords and negative keywords for duplicate phrases, cross-campaign/cross-group " +
        "cannibalization, self-blocking campaign/group negative keywords, inline negative conflicts, " +
        "RARELY_SERVED / suspended / rejected phrases, and autotargeting status. Read-only.",
      inputSchema: DirectAuditKeywordsInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectAuditKeywords(args),
  );

  server.registerTool(
    "yandex_direct_audit_creatives",
    {
      title: "Yandex Direct — Creative Moderation & Asset Completeness Audit",
      description:
        "Audit Yandex Direct ads across v501/v5 for rejected/moderation issues, StatusClarification reasons, " +
        "missing sitelinks, callouts, images, or video extensions, and URL/UTM hygiene across ad groups. Read-only.",
      inputSchema: DirectAuditCreativesInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectAuditCreatives(args),
  );

  server.registerTool(
    "yandex_direct_list_retargeting",
    {
      title: "Yandex Direct — List Retargeting & Audience Lists",
      description:
        "List Yandex Direct retargeting and Yandex Audience lists (/json/v5/retargetinglists) with rules, " +
        "descriptions, and ad-group compatibility metadata. Filter by ids or types (RETARGETING, AUDIENCE). Read-only.",
      inputSchema: DirectListRetargetingInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectListRetargeting(args),
  );

  server.registerTool(
    "yandex_direct_list_clients",
    {
      title: "Yandex Direct — List Agency Sub-Clients or Current Advertiser",
      description:
        "List Yandex Direct agency sub-clients (AgencyClients.get) with automatic fallback to Clients.get " +
        "for standalone advertiser tokens. Supports filtering by archived status and substring query on Login " +
        "or ClientInfo to discover valid client_login headers. Read-only.",
      inputSchema: DirectListClientsInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectListClients(args),
  );

  server.registerTool(
    "yandex_direct_dictionaries",
    {
      title: "Yandex Direct — Query Reference Dictionaries & Extensions",
      description:
        "Query Yandex Direct reference dictionaries (Currencies, GeoRegions with resolved parent chains, " +
        "TimeZones, Interests, AudienceCriteriaTypes) as well as account Sitelinks and AdExtensions (callouts). " +
        "Supports substring query and ID filtering. Read-only.",
      inputSchema: DirectDictionariesInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectDictionaries(args),
  );
}
