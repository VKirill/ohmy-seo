---
title: Yandex API gateways
type: component
created: 2026-10-16
updated: 2026-12-08
status: active
confidence: high
tags: [yandex-seo, api, gateways, metrika, direct-reports]
sources:
  - packages/yandex-seo/src/registry/_shared.ts
  - packages/yandex-seo/src/registry/gateways.ts
  - packages/yandex-seo/src/registry/metrika-read.ts
  - packages/yandex-seo/src/lib/api-gateway.ts
  - packages/yandex-seo/src/lib/api/endpoints-spec.ts
  - packages/yandex-seo/src/lib/api/url-builder.ts
  - packages/yandex-seo/src/lib/api/invalidation.ts
  - packages/yandex-seo/src/lib/account-resolver.ts
  - packages/yandex-seo/src/lib/api/reports-polling.ts
  - packages/yandex-seo/src/lib/api/direct-access.ts
  - packages/yandex-seo/src/lib/direct-batch.ts
  - packages/yandex-seo/src/lib/direct-reports.ts
  - packages/yandex-seo/src/lib/metrika-analytics.ts
  - packages/yandex-seo/src/tools/yandex-direct-api.ts
  - packages/yandex-seo/src/tools/metrika-list-goals.ts
  - packages/yandex-seo/src/tools/metrika-direct-report.ts
  - packages/yandex-seo/src/tools/direct-metrika-reconcile.ts
---
# Yandex API gateways, Metrika analytics & shared report/batch foundation

TL;DR: Three generic gateway tools (`yandex_metrika_api`, `yandex_webmaster_api`, `yandex_direct_api`) route arbitrary endpoint calls through OAuth, caching, and retry guards (`packages/yandex-seo/src/registry/gateways.ts:8-92`, `packages/yandex-seo/src/lib/api-gateway.ts:111-149,187-219`), while shared foundation modules (`direct-batch.ts`, `direct-reports.ts`, `metrika-analytics.ts`) power typed Direct pagination, Reports v5 goal aggregation, and the three Metrika & Direct↔Metrika reconciliation tools (`packages/yandex-seo/src/registry/metrika-read.ts:16-60`).

## Purpose

The gateway tools provide endpoint-level access where a specialized tool does not cover an API operation: `yandex_metrika_api`, `yandex_webmaster_api`, and `yandex_direct_api` (`packages/yandex-seo/src/registry/gateways.ts:8-87`). API base URLs, required OAuth scopes, auth prefixes, and default methods are configured in the endpoint spec (`packages/yandex-seo/src/lib/api/endpoints-spec.ts:1-44`).

## How it works

1. The MCP registry validates a common endpoint, HTTP method, params, body, account, and cache-bypass input; Direct adds `client_login` (`packages/yandex-seo/src/registry/_shared.ts:1-12`, `packages/yandex-seo/src/registry/gateways.ts:59-87`).
2. The gateway selects the API spec, resolves an account with the required scope, and obtains a valid access token (`packages/yandex-seo/src/lib/api-gateway.ts:111-126`).
3. It joins the base URL and endpoint, encodes query parameters, sets the API auth header, and adds `Client-Login` for a Direct agency request when supplied (`packages/yandex-seo/src/lib/api/url-builder.ts:10-43`, `packages/yandex-seo/src/lib/api-gateway.ts:126-138`).
4. Request bodies that arrive as JSON strings are parsed when they represent objects or arrays; unsafe integer IDs are rejected before JSON serialization (`packages/yandex-seo/src/lib/api-gateway.ts:46-78,140-149`).
5. GET requests use the core cache with account ID and normalized arguments in the key; errors are not cached. Successful non-GET requests invalidate related cached reads (`packages/yandex-seo/src/lib/api-gateway.ts:187-219`).
6. Direct's top-level `{error}` response is treated as failure even when HTTP returns 200; codes 3000 and 513 are recorded per account and client login, and subsequent calls are skipped during the recheck window (`packages/yandex-seo/src/lib/api-gateway.ts:152-159`, `packages/yandex-seo/src/lib/api/direct-access.ts:50-66,87-107`).
7. Direct requests have a configurable timeout (default 50 seconds). A GET or recognized read method (`get`, `check*`, `hasSearchVolume`, `deduplicate`) retries once after two seconds on transient network failure; writes are sent once (`packages/yandex-seo/src/lib/api-gateway.ts:81-96,161-181`).
8. The `request` call returns the response; `ApiError` becomes `{ok:false,status,body}`, while `AuthError` and `RateLimitError` propagate (`packages/yandex-seo/src/lib/api-gateway.ts:167-174`).

### Modes

| API | Auth and account scope | Cache and output behavior | Evidence |
|---|---|---|---|
| Metrika | OAuth bearer token; Metrika read scope | GET cached; successful write invalidates related GET entries | `packages/yandex-seo/src/lib/api/endpoints-spec.ts:8-16`, `packages/yandex-seo/src/lib/api-gateway.ts:187-219` |
| Webmaster | OAuth bearer token; Webmaster host-info scope | GET cached; successful write invalidates related GET entries | `packages/yandex-seo/src/lib/api/endpoints-spec.ts:17-25`, `packages/yandex-seo/src/lib/api-gateway.ts:187-219` |
| Direct | OAuth bearer token; Direct API scope; optional `Client-Login` | GET cached; successful write invalidates related GET entries | `packages/yandex-seo/src/lib/api/endpoints-spec.ts:26-34`, `packages/yandex-seo/src/lib/api-gateway.ts:136-138,187-219` |
| Cache bypass | `force_refresh: true` on GET | Fetches upstream and replaces cache entry | `packages/yandex-seo/src/lib/api-gateway.ts:206-215` |
| Direct request retry | Default 50-second request timeout; read-only calls receive at most two attempts, two seconds apart | Transient network failure after the final read attempt is returned as retryable; writes are not resent | `packages/yandex-seo/src/lib/api-gateway.ts:81-96,161-181` |
| Direct access denial | API error code 3000 or 513, keyed by account and `client_login` | Calls are skipped for six hours; `force_refresh` bypasses the block and a successful call clears it | `packages/yandex-seo/src/lib/api/direct-access.ts:9-11,69-83,87-107`, `packages/yandex-seo/src/lib/api-gateway.ts:119-122` |
| Direct Reports | Endpoint `/json/v5/reports`; TSV response; report body with `params.ReportName` | Polls report build responses and returns TSV plus parsed rows, or a pending result with `retry_after_ms` | `packages/yandex-seo/src/tools/yandex-direct-api.ts:64-99`, `packages/yandex-seo/src/lib/api/reports-polling.ts:97-207` |

### Failures

- Account resolution fails when no account has the API's required scope or an explicit label is invalid (`packages/yandex-seo/src/lib/account-resolver.ts:6-47`).
- An integer ID outside JavaScript's safe range is rejected with an instruction to pass it as a quoted digit string (`packages/yandex-seo/src/lib/api-gateway.ts:59-78`).
- The `request` call returns successful responses; `ApiError` becomes a status/body result, while `AuthError` and `RateLimitError` propagate (`packages/yandex-seo/src/lib/api-gateway.ts:167-174`).
- Failed GET results are excluded from cache; unsuccessful writes do not run cache invalidation (`packages/yandex-seo/src/lib/api-gateway.ts:187-219`).
- Report polling has a separate Direct report lifecycle helper; transient failure classification and TSV parsing are implemented in `reports-polling.ts` (`packages/yandex-seo/src/lib/api/reports-polling.ts:26-66,74-133`).

## Business rules

- Methods are restricted to GET, POST, PUT, and DELETE, with API-specific defaults in the endpoint spec (`packages/yandex-seo/src/registry/_shared.ts:1-12`, `packages/yandex-seo/src/lib/api/endpoints-spec.ts:8-34`).
- Successful write requests invalidate cache entries for the same API and related endpoint; failed requests leave cache untouched (`packages/yandex-seo/src/lib/api-gateway.ts:189-195`, `packages/yandex-seo/src/lib/api/invalidation.ts:5-15`).
- IDs beyond 2^53−1 cannot be sent as JSON numbers; callers must use digit strings (`packages/yandex-seo/src/lib/api-gateway.ts:59-78`).
- The Direct `client_login` field is sent only when the Direct API spec supports it and a value is provided (`packages/yandex-seo/src/lib/api-gateway.ts:136-138`).
- Direct access blocks are scoped to one account and one `client_login`; a successful Direct response removes that block, and `force_refresh` checks before the six-hour interval (`packages/yandex-seo/src/lib/api/direct-access.ts:69-83,87-107`, `packages/yandex-seo/src/lib/api-gateway.ts:119-122`).
- Reports polling treats HTTP 201/202 and error 56 as pending, waits at least ten seconds between accepted-report requests, and returns `pending` when the wait budget would be exceeded (`packages/yandex-seo/src/lib/api/reports-polling.ts:57-63,120-133,179-196`).
- Reports retries HTTP 500/502/503/504 and Direct errors 52/1000/9000 with 2, 4, 8, and 16 second default delays, bounded by the 90-second wait budget (`packages/yandex-seo/src/lib/api/reports-polling.ts:48-56,97-112,199-207`).

## Public API

| MCP tool | Registration | Purpose |
|---|---|---|
| `yandex_metrika_api` | `packages/yandex-seo/src/registry/gateways.ts:9-32` | Request a Metrika API endpoint |
| `yandex_webmaster_api` | `packages/yandex-seo/src/registry/gateways.ts:34-57` | Request a Webmaster API endpoint |
| `yandex_direct_api` | `packages/yandex-seo/src/registry/gateways.ts:59-91` | Request a Direct v5 endpoint |
| `yandex_metrika_list_goals` | `packages/yandex-seo/src/registry/metrika-read.ts:17-29` | List and filter goals on a Metrika counter via Management v1 (`fetchMetrikaGoals`) |
| `yandex_metrika_direct_report` | `packages/yandex-seo/src/registry/metrika-read.ts:31-44` | Stat v1 behavioral & conversion slices (`date`, `campaign`, `landing_page`, `device`, `geo`, `goal`) for Direct traffic (`fetchMetrikaDirectStats`) |
| `yandex_direct_metrika_reconcile` | `packages/yandex-seo/src/registry/metrika-read.ts:46-59` | Cross-platform Direct clicks/conversions vs Metrika visits/goals reconciliation with auto-resolved `CounterIds` and cliff detection (`detectTrackingDivergence`) |

## Shared foundation (`direct-batch`, `direct-reports`, `metrika-analytics`)

- **`direct-batch.ts`** (`packages/yandex-seo/src/lib/direct-batch.ts:11-368,374-683`): enforces Direct `SelectionCriteria` batching caps (`CampaignIds`: 10, `AdGroupIds`: 1,000, `Ids`: 10,000), loops `LimitedBy` pagination in `fetchDirectPaginated`, resolves cabinet currency & minimums (`fetchAccountCurrencyAndMinimums`), converts micros (`microsToCurrency` / `currencyToMicros`), sanitizes negative keywords (`sanitizeNegativeKeyword`), and exposes level-gated `stderr` logging (`createStderrLogger`, `LOG_LEVEL` / `DEBUG`).
- **`direct-reports.ts`** (`packages/yandex-seo/src/lib/direct-reports.ts:153-420,563`): computes deterministic Moscow-bucketed `ReportName` hashes (`buildStableReportName`), orchestrates `pollReport` with `Goals` and `AttributionModels` (`runDirectReport`), parses goal-suffixed TSV columns (`Conversions_<goalId>_<model>` / `Revenue_<goalId>_<model>` via `parseGoalMetrics`), and runs server-side grouping, filtering, sorting, and `top_n` slicing (`aggregateReportRows`).
- **`metrika-analytics.ts`** (`packages/yandex-seo/src/lib/metrika-analytics.ts:17-46,190,432,704-830`): wraps Metrika Management v1 goals (`fetchMetrikaGoals`), Stat v1 Direct traffic queries (`fetchMetrikaDirectStats`), and daily visit-to-click cliff / blackout detection (`detectTrackingDivergence`, flagging `ZERO_METRIKA_VISITS` and `TRACKING_CLIFF_DETECTED`), using level-gated `stderr` logging (`logMetrika`).

## Package shape

- `src/registry/gateways.ts` and `src/registry/metrika-read.ts` own the gateway and typed Metrika/reconciliation tool schemas.
- `src/lib/api-gateway.ts` handles request execution and caching.
- `src/lib/api/` contains endpoint metadata, URL construction, cache invalidation, and Direct report helpers.
- `src/lib/direct-batch.ts`, `src/lib/direct-reports.ts`, and `src/lib/metrika-analytics.ts` implement batch pagination, Reports v5 goal aggregation, and Metrika behavioral/reconciliation analytics.
- `src/lib/api/direct-access.ts` stores Direct access denials in a package-owned SQLite table; see [Data model](../data-model.md).

## Internal model

The gateway maps each API name to a base URL, auth prefix, required scope, and default method. It relies on account resolution and token refresh rather than storing credentials in request inputs (`packages/yandex-seo/src/lib/api/endpoints-spec.ts:3-44`, `packages/yandex-seo/src/lib/api-gateway.ts:111-138`).

## Dependencies

The request path imports `request`, JSON parsing, error types, and cache helpers from `@ohmy-seo/mcp-core` (`packages/yandex-seo/src/lib/api-gateway.ts:5-8`).

## Referenced by

- [Yandex Direct operations](direct-operations.md)
- [Yandex property inventory and cache](inventory-and-cache.md)
- [Yandex SEO workspace gotchas](../gotchas.md)
- [Yandex SEO workspace overview](../overview.md)
