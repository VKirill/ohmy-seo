import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runDirectListCampaigns } from "../tools/direct-list-campaigns.js";
import { runDirectListAdGroups } from "../tools/direct-list-adgroups.js";
import { runDirectListAds } from "../tools/direct-list-ads.js";
import { runDirectListKeywords } from "../tools/direct-list-keywords.js";
import { runDirectGetStats } from "../tools/direct-get-stats.js";
import { runDirectGetChangeHistory } from "../tools/direct-get-change-history.js";
import { runDirectGetSearchTerms } from "../tools/direct-get-search-terms.js";
import { runDirectRenderToXlsx } from "../tools/direct-render-to-xlsx.js";
import { READ_ONLY } from "./_shared.js";
import { AdIds } from "../lib/ad-id.js";

export function registerDirectRead(server: McpServer): void {
  server.registerTool(
    "yandex_direct_list_campaigns",
    {
      title: "Yandex Direct — List Campaigns",
      description:
        "List Yandex Direct campaigns with optional filters by state/type/status/id. " +
        "Returns Id, Name, Type, Status, State, StartDate, and DailyBudget for each matching campaign. " +
        "Use 'states' to filter by campaign state (ON, OFF, SUSPENDED, ENDED, CONVERTED, ARCHIVED), " +
        "'statuses' for moderation status (DRAFT, MODERATION, ACCEPTED, REJECTED), " +
        "'ids' for specific campaign IDs, 'types' for campaign types, and 'limit' to cap the result set (default 100, max 10000).",
      inputSchema: {
        states: z
          .array(z.enum(["ON", "OFF", "SUSPENDED", "ENDED", "CONVERTED", "ARCHIVED"]))
          .optional()
          .describe("Filter by campaign state (optional)"),
        types: z
          .array(z.string())
          .optional()
          .describe("Filter by campaign type, e.g. TEXT_CAMPAIGN, MOBILE_APP_CAMPAIGN (optional)"),
        statuses: z
          .array(z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED"]))
          .optional()
          .describe("Filter by moderation status (optional)"),
        ids: z
          .array(z.number())
          .optional()
          .describe("Filter by specific campaign IDs (optional)"),
        limit: z
          .number()
          .int()
          .positive()
          .max(10000)
          .default(100)
          .describe("Maximum number of campaigns to return (default 100, max 10000)"),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Account label from list_accounts (optional if a default account is configured)"),
        client_login: z
          .string()
          .min(1)
          .optional()
          .describe("Yandex Direct agency sub-client login, sent as the Client-Login header. Required for agency accounts, which otherwise get error 8000 «Specify the user's login in the HTTP Client-Login header»."),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runDirectListCampaigns({
        states: args.states,
        types: args.types,
        statuses: args.statuses,
        ids: args.ids,
        limit: args.limit,
        account: args.account,
        client_login: args.client_login,
      }),
  );

  server.registerTool(
    "yandex_direct_list_adgroups",
    {
      title: "Yandex Direct — List Ad Groups",
      description:
        "List Yandex Direct ad groups within campaigns (requires campaign_ids). " +
        "Returns Id, Name, CampaignId, Status, Type, and RegionIds for each matching ad group. " +
        "Use 'campaign_ids' (required) to specify parent campaigns, 'states' to filter by state " +
        "(ON, OFF, SUSPENDED, ENDED, CONVERTED, ARCHIVED), 'statuses' for moderation status " +
        "(DRAFT, MODERATION, ACCEPTED, REJECTED), 'ids' for specific ad group IDs, " +
        "'types' for ad group types, and 'limit' to cap the result set (default 100, max 10000).",
      inputSchema: {
        campaign_ids: z
          .array(z.number())
          .min(1)
          .describe("Parent campaign IDs to filter ad groups by (required)"),
        states: z
          .array(z.enum(["ON", "OFF", "SUSPENDED", "ENDED", "CONVERTED", "ARCHIVED"]))
          .optional()
          .describe("Filter by ad group state (optional)"),
        types: z
          .array(z.string())
          .optional()
          .describe("Filter by ad group type (optional)"),
        statuses: z
          .array(z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED"]))
          .optional()
          .describe("Filter by moderation status (optional)"),
        ids: z
          .array(z.number())
          .optional()
          .describe("Filter by specific ad group IDs (optional)"),
        limit: z
          .number()
          .int()
          .positive()
          .max(10000)
          .default(100)
          .describe("Maximum number of ad groups to return (default 100, max 10000)"),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Account label from list_accounts (optional if a default account is configured)"),
        client_login: z
          .string()
          .min(1)
          .optional()
          .describe("Yandex Direct agency sub-client login, sent as the Client-Login header. Required for agency accounts, which otherwise get error 8000 «Specify the user's login in the HTTP Client-Login header»."),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runDirectListAdGroups({
        campaign_ids: args.campaign_ids,
        states: args.states,
        types: args.types,
        statuses: args.statuses,
        ids: args.ids,
        limit: args.limit,
        account: args.account,
        client_login: args.client_login,
      }),
  );

  server.registerTool(
    "yandex_direct_list_ads",
    {
      title: "Yandex Direct — List Ads",
      description:
        "List Yandex Direct ads within ad groups or campaigns (v5 TGO/RSYa or v501 ЕПК ResponsiveAd). " +
        "Provide at least one filter: 'ad_group_ids', 'campaign_ids', or 'ids'. " +
        "Set api_version='v501' to fetch ЕПК ResponsiveAd fields (Titles, Texts, Href, AdImageHashes, SitelinkSetId, AdExtensionIds, VideoExtensionIds, BusinessId); " +
        "api_version='v5' (default) fetches TextAd and TextImageAd fields. " +
        "Returns Id (as string), AdGroupId, CampaignId, Status, State, Type, StatusClarification, and ad-type-specific fields.",
      inputSchema: {
        ad_group_ids: z
          .array(z.number())
          .min(1)
          .optional()
          .describe("Parent ad group IDs to filter ads by (optional if campaign_ids or ids is provided)"),
        campaign_ids: z
          .array(z.number())
          .min(1)
          .optional()
          .describe("Parent campaign IDs to filter ads by (optional if ad_group_ids or ids is provided)"),
        states: z
          .array(z.string())
          .optional()
          .describe("Filter by ad state (optional)"),
        statuses: z
          .array(z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED"]))
          .optional()
          .describe("Filter by moderation status (optional)"),
        types: z
          .array(z.string())
          .optional()
          .describe("Filter by ad type, e.g. TEXT_AD, TEXT_IMAGE_AD, RESPONSIVE_AD (optional)"),
        ids: AdIds.optional().describe(
          "Filter by specific ad IDs as strings of digits (optional). Combinatorial Ids exceed JS Number precision — never pass JSON numbers.",
        ),
        api_version: z
          .enum(["v5", "v501"])
          .default("v5")
          .describe("v5 → TextAd / TextImageAd (default); v501 → ResponsiveAd (ЕПК)"),
        limit: z
          .number()
          .int()
          .positive()
          .max(10000)
          .default(100)
          .describe("Maximum number of ads to return (default 100, max 10000)"),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Account label from list_accounts (optional if a default account is configured)"),
        client_login: z
          .string()
          .min(1)
          .optional()
          .describe("Yandex Direct agency sub-client login, sent as the Client-Login header. Required for agency accounts, which otherwise get error 8000 «Specify the user's login in the HTTP Client-Login header»."),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runDirectListAds({
        ad_group_ids: args.ad_group_ids,
        campaign_ids: args.campaign_ids,
        states: args.states,
        statuses: args.statuses,
        types: args.types,
        ids: args.ids,
        api_version: args.api_version,
        limit: args.limit,
        account: args.account,
        client_login: args.client_login,
      }),
  );

  server.registerTool(
    "yandex_direct_list_keywords",
    {
      title: "Yandex Direct — List Keywords",
      description:
        "List Yandex Direct keywords (active phrases) within ad groups or campaigns. " +
        "Provide at least one filter: 'ad_group_ids', 'campaign_ids', or 'ids'. " +
        "Returns Id, AdGroupId, CampaignId, Keyword, State, Status, and ServingStatus for each matching keyword. " +
        "Use 'states' to filter by keyword state (ON, OFF, SUSPENDED, ARCHIVED), 'statuses' for moderation status " +
        "(DRAFT, MODERATION, ACCEPTED, REJECTED), 'keyword_text' for exact phrase match, " +
        "and 'limit' to cap the result set (default 100, max 10000).",
      inputSchema: {
        ad_group_ids: z
          .array(z.number())
          .min(1)
          .optional()
          .describe("Parent ad group IDs to filter keywords by (optional if campaign_ids or ids is provided)"),
        campaign_ids: z
          .array(z.number())
          .min(1)
          .optional()
          .describe("Parent campaign IDs to filter keywords by (optional if ad_group_ids or ids is provided)"),
        states: z
          .array(z.enum(["ON", "OFF", "SUSPENDED", "ARCHIVED"]))
          .optional()
          .describe("Filter by keyword state (optional)"),
        statuses: z
          .array(z.enum(["DRAFT", "MODERATION", "ACCEPTED", "REJECTED"]))
          .optional()
          .describe("Filter by moderation status (optional)"),
        ids: z
          .array(z.number())
          .optional()
          .describe("Filter by specific keyword IDs (optional)"),
        keyword_text: z
          .array(z.string())
          .optional()
          .describe("Filter by exact keyword phrase text (optional)"),
        limit: z
          .number()
          .int()
          .positive()
          .max(10000)
          .default(100)
          .describe("Maximum number of keywords to return (default 100, max 10000)"),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Account label from list_accounts (optional if a default account is configured)"),
        client_login: z
          .string()
          .min(1)
          .optional()
          .describe("Yandex Direct agency sub-client login, sent as the Client-Login header. Required for agency accounts, which otherwise get error 8000 «Specify the user's login in the HTTP Client-Login header»."),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runDirectListKeywords({
        ad_group_ids: args.ad_group_ids,
        campaign_ids: args.campaign_ids,
        states: args.states,
        statuses: args.statuses,
        ids: args.ids,
        keyword_text: args.keyword_text,
        limit: args.limit,
        account: args.account,
        client_login: args.client_login,
      }),
  );

  server.registerTool(
    "yandex_direct_get_stats",
    {
      title: "Yandex Direct — Get Stats Report (Reports v5)",
      description:
        "Fetches performance statistics from Yandex Direct using the Reports v5 API (POST with polling). " +
        "Prefer yandex_direct_analytics for standard preset analytics; use this tool when you need custom FieldNames or ReportType. " +
        "The API may respond with 201/202 while the report is being built server-side — this tool polls " +
        "automatically, at most once per 10 s per report as Direct requires (error 56 is retried), for up to 90 s. " +
        "If the report is still building after that, it returns pending: true with retry_after_ms — wait that long and repeat the call " +
        "with the same report_name and the same parameters: Direct keeps building that report and returns it once ready. " +
        "report_name is optional (omitting it derives a stable deterministic name from the request). " +
        "Supports Metrika goals (per-goal Conversions_<goalId> / Revenue_<goalId> columns), attribution_models, " +
        "currency_units (micros → currency units), and include_tsv (default false). " +
        "For custom date ranges pass date_range_type='CUSTOM_DATE' with date_from and date_to (YYYY-MM-DD).",
      inputSchema: {
        report_name: z
          .string()
          .min(1)
          .optional()
          .describe("Unique report name (used by Yandex to cache results server-side). Omit to derive a stable name from the request."),
        date_range_type: z
          .enum(["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_30_DAYS", "CUSTOM_DATE"])
          .default("LAST_7_DAYS")
          .describe("Predefined date range or CUSTOM_DATE (requires date_from and date_to)"),
        date_from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "date_from must be YYYY-MM-DD" })
          .optional()
          .describe("Start date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
        date_to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "date_to must be YYYY-MM-DD" })
          .optional()
          .describe("End date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
        field_names: z
          .array(z.string())
          .default(["Date", "CampaignId", "Impressions", "Clicks", "Cost", "Conversions", "Ctr", "AvgCpc"])
          .describe("List of field names to include in the report"),
        report_type: z
          .string()
          .default("CUSTOM_REPORT")
          .describe("Report type, e.g. CUSTOM_REPORT, CAMPAIGN_PERFORMANCE_REPORT"),
        include_vat: z
          .enum(["YES", "NO"])
          .default("YES")
          .describe("Whether to include VAT in monetary metrics"),
        selection_criteria: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional selection criteria, e.g. { CampaignIds: [123], Filter: [...] }"),
        goals: z
          .array(z.number().int().positive())
          .optional()
          .describe("Metrika goal IDs for per-goal Conversions_<goalId> and Revenue_<goalId> columns"),
        attribution_models: z
          .array(z.string().min(1))
          .optional()
          .describe("Attribution models (e.g. ['LSC', 'FC', 'AUTO'])"),
        include_tsv: z
          .boolean()
          .default(false)
          .describe("Include raw TSV string in the response (default false to reduce payload size)"),
        currency_units: z
          .boolean()
          .default(false)
          .describe("Convert Cost, AvgCpc, Revenue, and Revenue_* columns from micros to rounded currency units"),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Account label from list_accounts (optional if a default account is configured)"),
        client_login: z
          .string()
          .min(1)
          .optional()
          .describe("Yandex Direct agency sub-client login, sent as the Client-Login header (e.g. 'agency-client-login'). Use it to pull reports for an agency sub-client instead of the token owner's own account."),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runDirectGetStats({
        report_name: args.report_name,
        date_range_type: args.date_range_type,
        date_from: args.date_from,
        date_to: args.date_to,
        field_names: args.field_names,
        report_type: args.report_type,
        include_vat: args.include_vat,
        selection_criteria: args.selection_criteria,
        goals: args.goals,
        attribution_models: args.attribution_models,
        include_tsv: args.include_tsv,
        currency_units: args.currency_units,
        account: args.account,
        client_login: args.client_login,
      }),
  );

  server.registerTool(
    "yandex_direct_get_change_history",
    {
      title: "Yandex Direct — Get Change History",
      description:
        "Check Yandex Direct change history (use mode=checkDictionaries first to know dictionary versions, then mode=check with timestamp). " +
        "mode='checkDictionaries' returns current dictionary versions (no timestamp required). " +
        "mode='check' (default) returns which campaigns, ad groups, or ads have changed since the given timestamp — requires since_timestamp in ISO 8601 format. " +
        "Use campaign_ids, ad_group_ids, ad_ids to narrow the scope. " +
        "NOTE — this is Direct's Changes service, not the interface's change log: it returns only the IDs " +
        "of objects that changed plus a timestamp, never the author, the field, or the old → new value. " +
        "To learn what actually changed, diff a fresh yandex_direct_get_campaign_details read against an " +
        "earlier snapshot. field_names selects which change types to check and Direct requires it — this " +
        "tool defaults to CampaignIds + AdGroupIds + AdIds so the call does not fail.",
      inputSchema: {
        mode: z
          .enum(["check", "checkDictionaries"])
          .default("check")
          .describe("'checkDictionaries' to get dictionary versions (no timestamp needed); 'check' to detect changes since a timestamp (default)"),
        since_timestamp: z
          .string()
          .optional()
          .describe("ISO 8601 timestamp marking the start of the change window (required for mode='check'), e.g. '2024-01-01T00:00:00Z'"),
        campaign_ids: z
          .array(z.number())
          .optional()
          .describe("Limit change check to these campaign IDs (optional)"),
        ad_group_ids: z
          .array(z.number())
          .optional()
          .describe("Limit change check to these ad group IDs (optional)"),
        ad_ids: AdIds.optional().describe(
          "Limit change check to these ad IDs as strings of digits (optional). Combinatorial Ids exceed JS Number precision.",
        ),
        field_names: z
          .array(z.enum(["CampaignIds", "AdGroupIds", "AdIds", "CampaignsStat"]))
          .optional()
          .describe(
            "Which change types to check — closed enumeration: CampaignIds, AdGroupIds, AdIds, CampaignsStat. " +
              "Optional: defaults to CampaignIds + AdGroupIds + AdIds (CampaignsStat is opt-in)",
          ),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Account label from list_accounts (optional if a default account is configured)"),
        client_login: z
          .string()
          .min(1)
          .optional()
          .describe("Yandex Direct agency sub-client login, sent as the Client-Login header. Required for agency accounts, which otherwise get error 8000 «Specify the user's login in the HTTP Client-Login header»."),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runDirectGetChangeHistory({
        mode: args.mode,
        since_timestamp: args.since_timestamp,
        campaign_ids: args.campaign_ids,
        ad_group_ids: args.ad_group_ids,
        ad_ids: args.ad_ids,
        field_names: args.field_names,
        account: args.account,
        client_login: args.client_login,
      }),
  );

  server.registerTool(
    "yandex_direct_get_search_terms",
    {
      title: "Yandex Direct — Get Search Terms (Search Query Performance)",
      description:
        "Get actual search queries that triggered ads — critical for negative-keyword cleanup. Uses Reports v5 with polling. " +
        "Fetches SEARCH_QUERY_PERFORMANCE_REPORT for the given campaign IDs, returning the real user queries that matched your keywords. " +
        "Supports per-goal columns (goals, attribution_models) and optional server-side aggregation/filtering " +
        "(aggregate, zero_conversions_only, min_impressions, min_clicks, min_cost, sort_by, limit) that collapses rows by Query + CampaignId and converts micros to currency units. " +
        "If the report is still building, it returns pending: true, report_name and retry_after_ms — repeat the call with that report_name. " +
        "For custom date ranges pass date_range_type='CUSTOM_DATE' with date_from and date_to (YYYY-MM-DD).",
      inputSchema: {
        campaign_ids: z
          .array(z.number())
          .min(1)
          .describe("Campaign IDs to filter search query performance by (required)"),
        date_range_type: z
          .enum(["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_30_DAYS", "CUSTOM_DATE"])
          .default("LAST_7_DAYS")
          .describe("Predefined date range or CUSTOM_DATE (requires date_from and date_to)"),
        date_from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "date_from must be YYYY-MM-DD" })
          .optional()
          .describe("Start date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
        date_to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "date_to must be YYYY-MM-DD" })
          .optional()
          .describe("End date (YYYY-MM-DD), required when date_range_type is CUSTOM_DATE"),
        field_names: z
          .array(z.string())
          .default(["Query", "CampaignId", "AdGroupId", "Impressions", "Clicks", "Cost", "Conversions", "Ctr", "AvgCpc"])
          .describe("List of field names to include in the report"),
        goals: z
          .array(z.number().int().positive())
          .optional()
          .describe("Metrika goal IDs for per-goal Conversions_<goalId> and Revenue_<goalId> columns"),
        attribution_models: z
          .array(z.string().min(1))
          .optional()
          .describe("Attribution models (e.g. ['LSC', 'FC', 'AUTO'])"),
        aggregate: z
          .boolean()
          .default(false)
          .describe("Collapse rows by Query + CampaignId, convert micros to currency units, and compute summary/rates"),
        zero_conversions_only: z
          .boolean()
          .optional()
          .describe("When aggregating/filtering, keep only rows with 0 conversions"),
        min_impressions: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Minimum impressions filter (activates aggregated output)"),
        min_clicks: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Minimum clicks filter (activates aggregated output)"),
        min_cost: z
          .number()
          .nonnegative()
          .optional()
          .describe("Minimum cost filter in currency units (activates aggregated output)"),
        sort_by: z
          .enum(["cost", "clicks", "impressions", "conversions", "ctr", "avg_cpc", "cpa", "avg_impression_position"])
          .optional()
          .describe("Sort field for aggregated rows (default: cost)"),
        limit: z
          .number()
          .int()
          .positive()
          .max(500)
          .optional()
          .describe("Max aggregated rows to return (default 100 when aggregate or filters are active)"),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Account label from list_accounts (optional if a default account is configured)"),
        client_login: z
          .string()
          .min(1)
          .optional()
          .describe("Yandex Direct agency sub-client login, sent as the Client-Login header (e.g. 'agency-client-login'). Use it to pull search-term reports for an agency sub-client instead of the token owner's own account."),
        report_name: z
          .string()
          .min(1)
          .max(255)
          .optional()
          .describe("Report name to fetch again (from a previous `pending` response). Omit to derive a stable name from the request."),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runDirectGetSearchTerms({
        campaign_ids: args.campaign_ids,
        date_range_type: args.date_range_type,
        date_from: args.date_from,
        date_to: args.date_to,
        field_names: args.field_names,
        goals: args.goals,
        attribution_models: args.attribution_models,
        aggregate: args.aggregate,
        zero_conversions_only: args.zero_conversions_only,
        min_impressions: args.min_impressions,
        min_clicks: args.min_clicks,
        min_cost: args.min_cost,
        sort_by: args.sort_by,
        limit: args.limit,
        account: args.account,
        client_login: args.client_login,
        report_name: args.report_name,
      }),
  );

  server.registerTool(
    "yandex_direct_render_to_xlsx",
    {
      title: "Yandex Direct — Render Campaign YAML Folder to Excel",
      description:
        "Renders a campaign YAML folder to the canonical 5-sheet workbook (.xlsx) — единый формат отчёта " +
        "владельцу для всех клиентов (CombinatorialAds / canonical-build-preview / commander-import / " +
        "design-assets / QA). Reads _campaign.yaml and all group-*.yaml files, validates them, and produces: " +
        "CombinatorialAds — one row per ad (headlines/texts/images, sitelinks+callouts joined with ' || ', " +
        "group-level overrides win over campaign-level, image refs resolved to url/path); " +
        "canonical-build-preview — one row per group (service type / audience / intent / wordstat keys / headline+text pools); " +
        "commander-import — per group one ad row then one row per phrase; " +
        "design-assets — one row per group image with file_exists check; " +
        "QA — deterministic render checks (renderer version, counts, sitelinks/callouts completeness, image refs, 56/81 limits). " +
        "Red fill marks violations: headline > 56, text > 81; sitelinks: <8 links, title > 30, missing or >60-char Description; " +
        "callouts: <4 items or >25 chars. " +
        "Returns xlsx_path, row count (CombinatorialAds rows), warnings list, and any YAML validation_errors. " +
        "Use this tool to review ad content before live upload via yandex_direct_upload_from_yaml.",
      inputSchema: {
        folder: z
          .string()
          .min(1)
          .describe(
            "Absolute path to the campaign folder containing _campaign.yaml and group-*.yaml files"
          ),
        output_path: z
          .string()
          .optional()
          .describe(
            "Absolute path for the output .xlsx file (default: <folder>/<basename>.xlsx)"
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async (args) =>
      runDirectRenderToXlsx({
        folder: args.folder,
        output_path: args.output_path,
      }),
  );
}
