---
title: Yandex Direct operations
type: component
created: 2026-10-16
updated: 2026-12-08
status: active
confidence: high
tags: [yandex-seo, yandex-direct, campaigns, analytics, ops]
sources:
  - packages/yandex-seo/src/index.ts
  - packages/yandex-seo/src/lib/api-gateway.ts
  - packages/yandex-seo/src/lib/direct-batch.ts
  - packages/yandex-seo/src/lib/direct-bids.ts
  - packages/yandex-seo/src/lib/direct-reports.ts
  - packages/yandex-seo/src/tools/direct-set-placements.ts
  - packages/yandex-seo/src/tools/direct-get-stats.ts
  - packages/yandex-seo/src/tools/direct-get-search-terms.ts
  - packages/yandex-seo/src/tools/direct-update-budgets.ts
  - packages/yandex-seo/src/tools/direct-account-health.ts
  - packages/yandex-seo/src/tools/direct-analytics.ts
  - packages/yandex-seo/src/tools/direct-compare-periods.ts
  - packages/yandex-seo/src/tools/direct-waste-audit.ts
  - packages/yandex-seo/src/tools/direct-audit-bids.ts
  - packages/yandex-seo/src/tools/direct-audit-keywords.ts
  - packages/yandex-seo/src/tools/direct-audit-creatives.ts
  - packages/yandex-seo/src/tools/direct-set-bids.ts
  - packages/yandex-seo/src/tools/direct-manage-keywords.ts
  - packages/yandex-seo/src/tools/direct-negative-keyword-sets.ts
  - packages/yandex-seo/src/tools/direct-excluded-sites.ts
  - packages/yandex-seo/src/registry/direct-read.ts
  - packages/yandex-seo/src/registry/direct-read-extra.ts
  - packages/yandex-seo/src/registry/direct-analytics.ts
  - packages/yandex-seo/src/registry/direct-ops.ts
  - packages/yandex-seo/src/registry/direct-write.ts
  - packages/yandex-seo/src/lib/api/confirm-gate.ts
  - packages/yandex-seo/src/lib/payload-builder.ts
  - packages/yandex-seo/src/lib/epk-settings.ts
  - packages/yandex-seo/src/lib/ad-id.ts
  - packages/yandex-seo/src/lib/api/direct-access.ts
  - packages/yandex-seo/src/lib/api/reports-polling.ts
---
# Yandex Direct operations

TL;DR: Specialized Direct tools span read-only inspection, high-level PPC analyst diagnostics and audits, safe dry-run operator mutations (`set_bids`, `manage_keywords`, `negative_keyword_sets`, `excluded_sites`), and campaign/ad/budget/targeting point edits, with live mutations protected by environment flags, dry-run previews, and explicit confirmations (`packages/yandex-seo/src/registry/direct-read.ts:14-611`, `packages/yandex-seo/src/registry/direct-analytics.ts:48-205`, `packages/yandex-seo/src/registry/direct-ops.ts:19-83`, `packages/yandex-seo/src/registry/direct-write.ts:27-1148`, `packages/yandex-seo/src/lib/api/confirm-gate.ts:29-67`).

## Purpose

This capability provides named operations for Yandex Direct PPC analysis, diagnostics, structure management, and safe optimization. Server instructions prioritize the typed analyst, diagnostic, audit, and reconciliation tools before falling back to raw gateways (`packages/yandex-seo/src/index.ts:25-44`).

## How it works

1. Tool groups are registered separately by capability: `direct-read`, `direct-read-extra`, `direct-analytics` (11 read-only analyst/audit/reference tools), `direct-write` (21 campaign/ad/budget/targeting mutation tools), `direct-ops` (4 dry-run-by-default bid/keyword/waste operator tools), and `direct-bundle` (`packages/yandex-seo/src/index.ts:67-87`).
2. Read and audit handlers use `fetchDirectPaginated` (`packages/yandex-seo/src/lib/direct-batch.ts:189-368`) to auto-chunk `CampaignIds` (max 10), `AdGroupIds` (max 1,000), and `Ids` (max 10,000) and follow `LimitedBy` pagination, while `runDirectReport` (`packages/yandex-seo/src/lib/direct-reports.ts:218-346`) handles deterministic `ReportName` hashing, Reports v5 polling, `Goals` / `AttributionModels` goal-suffixed TSV columns (`parseGoalMetrics`, `packages/yandex-seo/src/lib/direct-reports.ts:362-420`), and server-side aggregation (`aggregateReportRows`, `packages/yandex-seo/src/lib/direct-reports.ts:563`).
3. Bid tools use `fetchKeywordBidsWithMeta`, `analyzeAuctionCoverage`, and `validateBidSafety` (`packages/yandex-seo/src/lib/direct-bids.ts:102,409-520,760`) to join `KeywordBids.get` `AuctionBids` tiers (`need100`, `need95`, `need85`) and enforce `max_increase_factor` guards.
4. Mutating handlers invoke `requireConfirmGate` (`packages/yandex-seo/src/lib/api/confirm-gate.ts:29-67`), requiring `OHMY_SEO_ALLOW_LIVE_MUTATIONS=true`, `YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true`, `confirm: true`, and exact `acknowledge_live` where required. Operator tools (`direct-ops.ts`) and batch/weekly `update_budgets` return a dry-run preview with `expected_ack` when `confirm` is `false` or omitted (`packages/yandex-seo/src/registry/direct-ops.ts:28-79`, `packages/yandex-seo/src/tools/direct-update-budgets.ts:861-880`).
5. Diagnostics write exclusively to `stderr` via level-gated loggers (`LOG_LEVEL` / `DEBUG`) with sensitive key redaction (`packages/yandex-seo/src/lib/direct-batch.ts:38-91`).

### Modes

| Tool family | Inputs and limits | Output or state change | Evidence |
|---|---|---|---|
| Read (upgraded) | Campaign/group/ad/keyword filters (`v5`/`v501`), report options (`goals`, `attribution_models`, `currency_units`, `aggregate`) | Auto-chunked paginated reads (`ServingStatus`, `ResponsiveAd`, `NegativeKeywords`/`ExcludedSites`), aggregated reports | `packages/yandex-seo/src/registry/direct-read.ts:14-611`, `packages/yandex-seo/src/registry/direct-read-extra.ts:10-94`, `packages/yandex-seo/src/tools/direct-get-stats.ts:18-80`, `packages/yandex-seo/src/tools/direct-get-search-terms.ts:12-80` |
| Analyst & diagnostics | Lookback days, 11 analytics presets, period windows, target volume (`15..100`), waste thresholds, dictionary names | Health alerts (`TIGHT_BUDGET`, `SPEND_DROP`, `REJECTED_ADS`, `RARELY_SERVED_GROUPS`), period deltas, 4-bucket waste candidates, bid/keyword/creative audits, `GeoRegions`/client lookups | `packages/yandex-seo/src/registry/direct-analytics.ts:48-205`, `packages/yandex-seo/src/tools/direct-account-health.ts:43-97`, `packages/yandex-seo/src/tools/direct-analytics.ts:35-260`, `packages/yandex-seo/src/tools/direct-compare-periods.ts:39-176`, `packages/yandex-seo/src/tools/direct-waste-audit.ts:46-101` |
| Bid, keyword & waste ops | `set_bids` (`set`/`set_auto`), `manage_keywords` (`add`/`suspend`/`resume`/`delete`), `negative_keyword_sets` (`get`/`add`/`append`/`replace`/`delete`/`attach`), `excluded_sites` (`get`/`append`/`remove`/`replace`) | Dry-run preview on `confirm: false` (read-only on `mode: "get"`); guarded live writes enforcing `max_increase_factor`, dedup, 20,000-char negset limit, and 1,000-site `ExcludedSites` cap | `packages/yandex-seo/src/registry/direct-ops.ts:19-83`, `packages/yandex-seo/src/tools/direct-set-bids.ts:28-120`, `packages/yandex-seo/src/tools/direct-manage-keywords.ts:19-95`, `packages/yandex-seo/src/tools/direct-negative-keyword-sets.ts:15-76`, `packages/yandex-seo/src/tools/direct-excluded-sites.ts:14-44` |
| Point edits & budgets | Selected IDs, typed update payloads, per-campaign `updates[]` (`weekly_budget` / `daily_budget`) | Changes to campaign (`v501`), ad group, ad, weekly (`WeeklySpendLimit`) or daily budgets, placements, modifiers (`only_negative` filter on `get`), and negative keywords | `packages/yandex-seo/src/registry/direct-write.ts:27-1148`, `packages/yandex-seo/src/tools/direct-update-budgets.ts:44-160,850-950`, `packages/yandex-seo/src/tools/direct-set-bid-modifiers.ts:67-80` |
| Account IDs | IDs at or above JavaScript's unsafe integer range | Must be passed as digit strings and remain strings through payload construction | `packages/yandex-seo/src/lib/ad-id.ts:1-11`, `packages/yandex-seo/src/lib/api-gateway.ts:59-78` |
| Live mutation | `confirm`, exact `acknowledge_live`, global and platform env flags | API mutation proceeds only after all checks pass | `packages/yandex-seo/src/lib/api/confirm-gate.ts:23-67` |

### Failures

- Missing environment flags, `confirm: true`, or exact acknowledgement throws a `ConfirmGateError` with a specific code (`packages/yandex-seo/src/lib/api/confirm-gate.ts:29-67`).
- `yandex_direct_update_budgets` rejects budgets below currency floors (`BELOW_CURRENCY_MINIMUM` from `Clients.get` + `Dictionaries.get{Currencies}`) and surfaces warning `10179` when deprecated `DailyBudget` is requested (`packages/yandex-seo/src/tools/direct-update-budgets.ts:885-913`).
- `yandex_direct_negative_keyword_sets` auto-sanitizes dot-before-letter tokens (`8.5spjff` → `8.5 spjff`) via `sanitizeNegativeKeyword` and blocks sets exceeding 20,000 chars (`packages/yandex-seo/src/lib/direct-batch.ts:618-683`, `packages/yandex-seo/src/tools/direct-negative-keyword-sets.ts:15`).
- `yandex_direct_excluded_sites` enforces the 1,000-domain cap per campaign across both `v501` and `v5` endpoints (`packages/yandex-seo/src/tools/direct-excluded-sites.ts:14,49`).
- A JSON number already rounded outside the safe integer range is rejected; the original exact ID cannot be recovered in the gateway (`packages/yandex-seo/src/lib/api-gateway.ts:59-78`).
- Direct API errors surface through the tool result or typed auth/rate-limit error paths (`packages/yandex-seo/src/lib/api-gateway.ts:169-182`).
- A report may remain pending when Direct is still building it or the report wait budget is spent; the result carries `report_name` and `retry_after_ms` so the caller can request the same report again (`packages/yandex-seo/src/lib/api/reports-polling.ts:179-196`, `packages/yandex-seo/src/lib/direct-reports.ts:308-324`).
- Direct access-denial responses can make later requests for the same account and client login return a skipped result; the block lifecycle and immediate recheck option are documented on [API gateways](api-gateways.md) and [Data model](../data-model.md) (`packages/yandex-seo/src/lib/api/direct-access.ts:69-83,87-107`).
- Placement updates reject disabling all placements and preserve strategy parameters, as enforced by the placement tool handler (`packages/yandex-seo/src/tools/direct-set-placements.ts:1-120`).

## Business rules

- The live gate requires `OHMY_SEO_ALLOW_LIVE_MUTATIONS=true` and `YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true`; delete-like operations can add another flag (`packages/yandex-seo/src/lib/api/confirm-gate.ts:33-52`).
- Confirmation is literal: `confirm` must be boolean `true` and `acknowledge_live` must exactly match the expected string (`packages/yandex-seo/src/lib/api/confirm-gate.ts:54-67`).
- `SelectionCriteria` batching caps (`CampaignIds`: 10, `AdGroupIds`: 1,000, `Ids`: 10,000) are enforced centrally in `direct-batch.ts` (`packages/yandex-seo/src/lib/direct-batch.ts:11-13,112-116,162-181`).
- IDs too large for a safe JavaScript integer must be represented as strings to preserve all digits (`packages/yandex-seo/src/lib/ad-id.ts:4-11`, `packages/yandex-seo/src/lib/api-gateway.ts:59-78`).
- EPK settings map supported adjustment scopes to Direct payload fields, including explicit array-valued regional, demographic, and retargeting adjustments (`packages/yandex-seo/src/lib/epk-settings.ts:66-125`).

## Public API

| MCP tool groups | Registration | Purpose |
|---|---|---|
| Read and reporting tools | `packages/yandex-seo/src/registry/direct-read.ts:14-611`, `packages/yandex-seo/src/registry/direct-read-extra.ts:10-94` | `yandex_direct_list_campaigns`, `yandex_direct_list_adgroups`, `yandex_direct_list_ads`, `yandex_direct_list_keywords`, `yandex_direct_get_stats`, `yandex_direct_get_change_history`, `yandex_direct_get_search_terms`, `yandex_direct_render_to_xlsx`, `yandex_direct_get_campaign_details` |
| Analyst, audit & reference tools | `packages/yandex-seo/src/registry/direct-analytics.ts:48-205` | `yandex_direct_account_health`, `yandex_direct_analytics`, `yandex_direct_compare_periods`, `yandex_direct_waste_audit`, `yandex_direct_audit_bids`, `yandex_direct_get_bids`, `yandex_direct_audit_keywords`, `yandex_direct_audit_creatives`, `yandex_direct_list_retargeting`, `yandex_direct_list_clients`, `yandex_direct_dictionaries` |
| Bid, keyword & waste operators | `packages/yandex-seo/src/registry/direct-ops.ts:19-83` | `yandex_direct_set_bids`, `yandex_direct_manage_keywords`, `yandex_direct_negative_keyword_sets`, `yandex_direct_excluded_sites` |
| Write tools | `packages/yandex-seo/src/registry/direct-write.ts:27-1148` | `yandex_direct_upload_image`, `yandex_direct_upload_video`, `yandex_direct_create_campaign`, `yandex_direct_create_adgroup`, `yandex_direct_create_ad_unified`, `yandex_direct_link_metrika_goals`, `yandex_direct_pause_campaigns`, `yandex_direct_resume_campaigns`, `yandex_direct_moderate_ads`, `yandex_direct_delete_campaigns`, `yandex_direct_negative_keywords_add`, `yandex_direct_update_budgets`, `yandex_direct_create_sitelinks_set`, `yandex_direct_create_promo_extension`, `yandex_direct_update_adgroup_autotargeting`, `yandex_direct_set_bid_modifiers`, `yandex_direct_update_campaign`, `yandex_direct_set_placements`, `yandex_direct_update_adgroup`, `yandex_direct_update_ad`, `yandex_direct_feeds` |

Specific tool names and schemas are declared inline in the cited registries; Metrika analytics and generic endpoint gateways are documented on [API gateways](api-gateways.md).

## Package shape

- `src/registry/direct-read*.ts`, `src/registry/direct-analytics.ts`, `src/registry/direct-ops.ts`, and `src/registry/direct-write.ts` define MCP interfaces.
- `src/tools/direct-*.ts` implement calls.
- `src/lib/direct-batch.ts`, `src/lib/direct-reports.ts`, `src/lib/direct-bids.ts`, `src/lib/payloads/`, and `src/lib/epk-settings.ts` provide shared batching/pagination, report parsing, bid coverage math, and Direct payload builders.
- `src/lib/api/confirm-gate.ts` enforces live mutation acknowledgement.

## Internal model

Specialized tools wrap the underlying API to accept narrower typed inputs and construct request bodies. Shared foundation modules (`direct-batch.ts`, `direct-reports.ts`, `direct-bids.ts`) keep pagination, Reports v5 polling/goal parsing, currency conversion, negative-keyword sanitization, and auction safety math decoupled from individual tool handlers (`packages/yandex-seo/src/lib/direct-batch.ts:3-9`, `packages/yandex-seo/src/lib/payload-builder.ts:1-26`, `packages/yandex-seo/src/lib/epk-settings.ts:58-125`).

## Dependencies

Direct tools call account resolution, token retrieval, and `request` through the API gateway, which imports error types from core (`packages/yandex-seo/src/lib/api-gateway.ts:3-8`).

## Referenced by

- [Yandex SEO workspace overview](../overview.md)
