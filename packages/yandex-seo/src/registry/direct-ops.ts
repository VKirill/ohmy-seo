import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DirectExcludedSitesInputSchema,
  runDirectExcludedSites,
} from "../tools/direct-excluded-sites.js";
import {
  DirectManageKeywordsInputSchema,
  runDirectManageKeywords,
} from "../tools/direct-manage-keywords.js";
import {
  DirectNegativeKeywordSetsInputSchema,
  runDirectNegativeKeywordSets,
} from "../tools/direct-negative-keyword-sets.js";
import {
  DirectSetBidsInputSchema,
  runDirectSetBids,
} from "../tools/direct-set-bids.js";

export function registerDirectOps(server: McpServer): void {
  server.registerTool(
    "yandex_direct_set_bids",
    {
      title: "Yandex Direct — Set Manual or Auto Keyword Bids (DANGER)",
      description:
        "Preview or apply manual keyword/group/campaign bids (mode='set') or automatic volume-based search " +
        "bidding (mode='set_auto') via KeywordBids.set / KeywordBids.setAuto. Accepts account currency units " +
        "or micros and enforces max_increase_factor safety checks against current bids. " +
        "Dry-run by default: confirm=false (or omitted) returns a preview with safety checks and expected_ack without writing. " +
        "Live mutation requires confirm=true, OHMY_SEO_ALLOW_LIVE_MUTATIONS=true, YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true, " +
        "and acknowledge_live matching exactly: I-UNDERSTAND-BIDS-LIVE:<account_or_default>:<count>:<max_bid_micros>.",
      inputSchema: DirectSetBidsInputSchema.shape,
    },
    async (args) => runDirectSetBids(args),
  );

  server.registerTool(
    "yandex_direct_manage_keywords",
    {
      title: "Yandex Direct — Add, Suspend, Resume, or Delete Keywords",
      description:
        "Manage Yandex Direct keywords in bulk: mode='add' (with pre-flight deduplication and optional initial bids), " +
        "'suspend', 'resume', or 'delete'. " +
        "Dry-run by default: confirm=false (or omitted) returns a preview (and expected_ack for delete) without mutating Direct. " +
        "Live mutation requires confirm=true, OHMY_SEO_ALLOW_LIVE_MUTATIONS=true, and YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true. " +
        "mode='delete' additionally requires acknowledge_live matching: " +
        "I-UNDERSTAND-KEYWORDS-DELETE:<account_or_default>:<sorted_ids_csv>.",
      inputSchema: DirectManageKeywordsInputSchema.shape,
    },
    async (args) => runDirectManageKeywords(args),
  );

  server.registerTool(
    "yandex_direct_negative_keyword_sets",
    {
      title: "Yandex Direct — Manage Shared Negative Keyword Sets (Библиотеки минус-фраз)",
      description:
        "Read or manage shared NegativeKeywordSharedSets (/json/v5/negativekeywordsharedsets) and attach them to ad groups. " +
        "mode='get' is read-only (no confirm or live-mutation env flags needed). " +
        "Mutating modes ('add', 'append', 'replace', 'delete', 'attach') sanitize phrases and validate the 20,000-char set limit. " +
        "Dry-run by default: confirm=false (or omitted) returns a preview without writing. " +
        "Live mutations require confirm=true, OHMY_SEO_ALLOW_LIVE_MUTATIONS=true, YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true, " +
        "and mode='delete' also requires acknowledge_live matching: " +
        "I-UNDERSTAND-NEGSET-DELETE:<account_or_default>:<sorted_ids_csv>.",
      inputSchema: DirectNegativeKeywordSetsInputSchema.shape,
    },
    async (args) => runDirectNegativeKeywordSets(args),
  );

  server.registerTool(
    "yandex_direct_excluded_sites",
    {
      title: "Yandex Direct — Manage Campaign Excluded Sites (Площадки-исключения РСЯ)",
      description:
        "Read or safely edit campaign ExcludedSites across both ЕПК (v501) and classic (v5) campaigns. " +
        "mode='get' is read-only (no confirm or live-mutation env flags needed). " +
        "Mutating modes ('append', 'remove', 'replace') normalize domains, enforce the 1,000-site limit per campaign, " +
        "and return a dry-run preview with before/after counts when confirm=false (default). " +
        "Live mutations require confirm=true, OHMY_SEO_ALLOW_LIVE_MUTATIONS=true, and YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true.",
      inputSchema: DirectExcludedSitesInputSchema.shape,
    },
    async (args) => runDirectExcludedSites(args),
  );
}
