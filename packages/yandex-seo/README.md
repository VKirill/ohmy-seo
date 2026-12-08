# mcp-yandex-seo v0.8.0

MCP server (`@ohmy-seo/yandex-seo`) providing **67 tools** for Russian-language SEO & PPC management across Yandex Direct (combinatorial ЕПК, PPC analytics & audits, safe bid/keyword/waste operators), Yandex Metrika (goals, Direct traffic behavioral reports, cross-platform tracking reconciliation), and Yandex Webmaster. Multi-account OAuth management: register one or more OAuth apps, connect Yandex accounts via Authorization Code flow, and resolve tokens automatically. Secrets are encrypted in a local SQLite database using AES-256-GCM.

For full PPC analyst playbooks, routing matrix, API quirks, and turnkey CLI scripts (`triage-drop.mjs`, `audit-bids.mjs`, `cleanup-waste.mjs`, `client-report.mjs`, `account-audit.mjs`), see:
- [Yandex MCP agent skill (`skills/ohmy-seo-mcp`)](../../skills/ohmy-seo-mcp/SKILL.md)
- [PPC Analyst Playbooks](../../skills/ohmy-seo-mcp/references/analyst-playbooks.md)
- [Yandex Direct API Quirks](../../skills/ohmy-seo-mcp/references/yandex-direct-api-quirks.md)
- [Package docs (`docs/index.md`)](docs/index.md)

## Prerequisites

- Node.js 22+
- `openssl` (comes with Linux/macOS; on Windows use Git Bash or WSL)
- C++ toolchain for `better-sqlite3` native build: `gcc`/`g++` + `python3` + `make`  
  (on Ubuntu: `sudo apt install build-essential python3`)

## Install

```bash
cd /home/ubuntu/tools/mcp-yandex-seo
npm install
```

## Set master key

```bash
export MCP_YANDEX_SEO_MASTER_KEY=$(openssl rand -hex 32)
# Save this securely — losing it means losing all stored tokens
```

The server fails fast with a clear error if this key is missing or malformed.

## Build and connect to Claude Code

```bash
npm run build
claude mcp add mcp-yandex-seo node /home/ubuntu/tools/mcp-yandex-seo/dist/index.js -e MCP_YANDEX_SEO_MASTER_KEY=$MCP_YANDEX_SEO_MASTER_KEY
```

## Register your first OAuth app

1. Go to https://oauth.yandex.ru/client/new, create an app, set redirect URI:
   `https://oauth.yandex.ru/verification_code`
2. Select scopes: Yandex Webmaster → read, Yandex Metrika → statistics, Yandex Direct → API access
3. Copy `client_id` and `client_secret`
4. In Claude chat:

```
register_oauth_app({
  label: "main",
  client_id: "<your client_id>",
  client_secret: "<your client_secret>",
  scopes_declared: "webmaster:hostinfo metrika:read direct:api"
})
```

## Connect a Yandex account

```
start_oauth_flow({ app_label: "main", account_label: "kirill" })
```

Open the returned URL in your browser, approve the app, copy the 7-character code.

```
complete_oauth_flow({ account_label: "kirill", code: "<7-char code>" })
```

The account is now stored, tokens are encrypted. Refresh happens automatically when the token
nears expiry.

## Use any API tool

```
yandex_webmaster_api({
  account: "kirill",
  endpoint: "/user/2/hosts/https:treba.pro:443/search-queries/all/history",
  params: { date_from: "2026-05-01", date_to: "2026-05-15" }
})
```

You can omit `account` if only one account exists or one is marked as default.

## Tools overview (67 registered tools)

### PPC Analyst, Diagnostic & Reference Tools (11 new tools, read-only)

| Tool | What it does |
|---|---|
| `yandex_direct_account_health` | First-step cabinet snapshot: active/paused campaigns, tight budgets (`< 5× AvgCpc` or `>= 85%` cap), rejected ads, `RARELY_SERVED` groups, negative bid modifiers, 7d changes, `SPEND_DROP` alerts |
| `yandex_direct_analytics` | High-level Reports v5 analytics with 11 presets (`campaigns`, `keywords`, `search_queries`, `goals`, `slots_devices`, `placements`, `geo`, `demographics`, `day_of_week`, `ads`, `executive_summary`), currency conversion, `by_goal`, filtering, and `top_n` |
| `yandex_direct_compare_periods` | Period-over-period comparison (`last_7_vs_prev_7`, `last_14_vs_prev_14`, `yesterday_vs_prev_7_avg`, `custom`) across 8 dimensions with optional daily normalization and ranked `top_drops` / `top_gains` |
| `yandex_direct_waste_audit` | 4-bucket spend leakage audit (zero-conversion search queries, RSYa placements, keywords, segments), `RARELY_SERVED` groups, and remaining `ExcludedSites` capacity (max 1,000/campaign) |
| `yandex_direct_audit_bids` | AuctionBids traffic-volume coverage audit (`need100`/`need95`/`need85`, parked & overpaid detection, 7d spend join) with read-only `propose_changes` for `yandex_direct_set_bids` |
| `yandex_direct_get_bids` | Live keyword bids enriched with `AuctionBids` forecast tiers and keyword phrase text (auto-chunked & paginated) |
| `yandex_direct_audit_keywords` | Keyword hygiene audit: duplicates, cross-group/cross-campaign cannibalization, self-blocking negatives, inline conflicts, `RARELY_SERVED`, and `---autotargeting` status |
| `yandex_direct_audit_creatives` | Creative audit across `v501`/`v5`: rejected/moderation issues, `StatusClarification`, missing sitelinks/callouts/images/videos, and URL/UTM hygiene |
| `yandex_direct_list_retargeting` | List Direct retargeting and Yandex Audience lists (`/json/v5/retargetinglists`) |
| `yandex_direct_list_clients` | Discover agency sub-clients (`AgencyClients.get`) with automatic `Clients.get` fallback and `archived` / `query` filters |
| `yandex_direct_dictionaries` | Query `Currencies`, `GeoRegions` (with resolved parent chains), `TimeZones`, `Interests`, `AudienceCriteriaTypes`, `Sitelinks`, and `AdExtensions` |

### Direct Bid, Keyword & Waste Operators (4 new tools, dry-run by default)

| Tool | What it does |
|---|---|
| `yandex_direct_set_bids` | Manual (`set`) or volume-based (`set_auto`) keyword/group/campaign bids via `KeywordBids.set` / `setAuto`, with `max_increase_factor` guard, dry-run preview (`confirm: false`), and `acknowledge_live` |
| `yandex_direct_manage_keywords` | Bulk `add` (with pre-flight deduplication and optional initial bid), `suspend`, `resume`, or `delete` (dry-run on `confirm: false`; `acknowledge_live` on `delete`) |
| `yandex_direct_negative_keyword_sets` | Read (`mode: "get"`, ungated) or manage shared `NegativeKeywordSharedSets` (`add`, `append`, `replace`, `delete`, `attach`), sanitizing dot-letter traps and enforcing the 20,000-char limit |
| `yandex_direct_excluded_sites` | Read (`mode: "get"`, ungated) or safely edit `ExcludedSites` (`append`, `remove`, `replace`) across ЕПК (`v501`) and classic (`v5`) campaigns with the 1,000-site cap guard |

### Metrika Analytics & Cross-Platform Reconciliation (3 new tools, read-only)

| Tool | What it does |
|---|---|
| `yandex_metrika_list_goals` | List and filter goals on a Metrika counter via Management v1 |
| `yandex_metrika_direct_report` | Stat v1 behavioral (`visits`, `bounceRate`, `pageDepth`, `avgVisitDurationSeconds`) and per-goal conversion report for Direct traffic across 6 slices (`date`, `campaign`, `landing_page`, `device`, `geo`, `goal`) |
| `yandex_direct_metrika_reconcile` | Reconcile Direct clicks/conversions against Metrika visits/goals (auto-resolving linked `CounterIds`), detecting `TRACKING_CLIFF_DETECTED` and `ZERO_METRIKA_VISITS` anomalies |

### Upgraded Existing Direct Tools

- **Read & Reports (`direct-read.ts`, `direct-read-extra.ts`)**: `yandex_direct_list_adgroups`, `yandex_direct_list_ads`, and `yandex_direct_list_keywords` now use `fetchDirectPaginated` (auto-chunking `CampaignIds` by 10, `AdGroupIds` by 1,000, `Ids` by 10,000, plus `LimitedBy` pagination); `list_adgroups` includes `ServingStatus` and `list_ads` supports `api_version: "v501"` for `ResponsiveAd`; `yandex_direct_get_campaign_details` adds `include_negative_keywords` and `include_excluded_sites` flags plus `api_version: "auto"`; `yandex_direct_get_stats` and `yandex_direct_get_search_terms` add `goals`, `attribution_models`, `currency_units` / server-side `aggregate` & waste filters, and deterministic `report_name` hashing.
- **Budgets & Bid Modifiers (`direct-write.ts`)**: `yandex_direct_update_budgets` adds per-campaign batch `updates[]`, currency units (`weekly_budget` / `daily_budget`), `WeeklySpendLimit` updates that preserve `PlacementTypes` and strategy parameters, currency-floor checks, `DailyBudget` 10179 deprecation warnings, and `dry_run` / `confirm: false` previews; `yandex_direct_set_bid_modifiers` adds `types` (defaulting to ЕПК types or `["ALL"]`) and `only_negative: true` filtering on `mode: "get"` via `fetchDirectPaginated`.

### Core Direct Creation, Editing, Bundles, Gateways, Inventory, OAuth & Cache

- **Direct creation, editing & lifecycle (19 additional write tools + 2 bundle tools)**: `create_campaign`, `create_adgroup`, `create_ad_unified`, `upload_image`, `upload_video`, `create_sitelinks_set`, `create_promo_extension`, `update_campaign`, `update_adgroup`, `update_adgroup_autotargeting`, `update_ad`, `set_placements`, `negative_keywords_add`, `link_metrika_goals` *(legacy classic only)*, `feeds`, `pause_campaigns`, `resume_campaigns`, `moderate_ads`, `delete_campaigns`, `upload_campaign_bundle`, `upload_from_yaml`, plus `yandex_direct_render_to_xlsx` in `direct-read`.
- **OAuth management (8 tools)**: `list_oauth_apps`, `register_oauth_app`, `delete_oauth_app`, `list_accounts`, `start_oauth_flow`, `complete_oauth_flow`, `delete_account`, `set_default_account`.

### Inventory (4 tools)

| Tool | What it does |
|---|---|
| `list_sites` | Webmaster hosts for one or all accounts (lazy refresh on cold cache) |
| `list_counters` | Metrika counters for one or all accounts |
| `find_property({query, kind?})` | Case-insensitive substring search; returns host_id/counter_id + account |
| `refresh_inventory({account?, kind?})` | Force refresh; without args refreshes all accounts × kinds |

Cache TTL is 24 hours by default (configurable via `MCP_YANDEX_SEO_CACHE_TTL_HOURS`).
The behavior is **stale-while-revalidate**: if cached data is older than the TTL, the call
returns immediately with the stale rows and triggers an async refresh in the background.

### Cache management (2 tools)

| Tool | What it does |
|---|---|
| `invalidate_cache({tool?, account?, older_than_hours?})` | Manual wipe with optional AND filters |
| `cache_stats({})` | total entries, DB size, top-10 tools by hits, 24h activity |

**force_refresh:** every cacheable tool accepts `force_refresh: true` to bypass cache read and
overwrite the entry. Use when upstream data is known to have changed.

### Yandex API Gateways (3 tools)

| Tool | What it does |
|---|---|
| `yandex_metrika_api` | Generic gateway to any Yandex Metrika endpoint (GET cached, POST/PUT/DELETE invalidate) |
| `yandex_webmaster_api` | Generic gateway to any Yandex Webmaster endpoint |
| `yandex_direct_api` | Generic gateway to any Yandex Direct v5/v501 endpoint (Bearer auth + optional `client_login`) |

All three generic tools accept `endpoint`, `method` (default GET), `params`, `body`, `account`, and `force_refresh`. `yandex_direct_api` additionally accepts `client_login` for agency sub-client access.

**GET responses are cached** with TTL `MCP_YANDEX_SEO_CACHE_TTL_API` (default 3600 s). POST/PUT/DELETE bypass the cache and automatically invalidate related GET entries.

## Logging & Diagnostics

All analytical, batch, report, and operator modules emit structured diagnostics **exclusively to `stderr`** via level-gated loggers (`createStderrLogger` / `logDiag` / `logMetrika`) so `stdout` remains clean for MCP JSON-RPC over stdio:
- `LOG_LEVEL=debug|info|warn|error|silent` controls log verbosity (defaults: `info` in `direct-batch` / tools, `warn` in `direct-reports` / `metrika-analytics`).
- `DEBUG=1` or `DEBUG=true` or `DEBUG=*` (or component names such as `direct-reports` / `metrika`) enables `debug` logs.
- Sensitive keys (`token`, `secret`, `password`, `authorization`, `api_key`, `raw_body`) are automatically redacted before writing to `stderr`.

## Smart routing

Domain tools auto-resolve `account` when an explicit endpoint contains a `host_id` uniquely
owned by one account in the local inventory. Explicit `account` parameter always wins.

## Migrating from v0.4

v0.5 is a **breaking change**. Six narrow tools are removed. Use the generic gateways instead:

| Deleted v0.4 tool | v0.5 replacement |
|---|---|
| `webmaster_site_summary` | `yandex_webmaster_api({endpoint: "/user/{user_id}/hosts/{host_id}/summary"})` |
| `webmaster_top_queries` | `yandex_webmaster_api({endpoint: "/user/{user_id}/hosts/{host_id}/search-queries/all/history", params: {date_from, date_to}})` |
| `webmaster_indexing_issues` | `yandex_webmaster_api({endpoint: "/user/{user_id}/hosts/{host_id}/diagnostics/problems"})` |
| `metrika_search_phrases` | `yandex_metrika_api({endpoint: "/stat/v1/data", params: {id: counter_id, dimensions: "ym:s:searchPhrase", metrics: "ym:s:visits", ...}})` |
| `metrika_traffic_summary` | `yandex_metrika_api({endpoint: "/stat/v1/data", params: {id: counter_id, dimensions: "ym:s:trafficSource", metrics: "ym:s:visits", ...}})` |
| `wordstat_keywords` | `yandex_direct_api({endpoint: "/v5/keywordresearch", method: "POST", body: {method: "hasSearchVolume", params: {...}}})` |

**After upgrading from v0.4:** run `invalidate_cache({})` to clean orphan cache entries
that reference the deleted tool names.

See `~/.claude/skills/yandex-webmaster/references/cookbook.md` and sibling cookbooks for
complete endpoint examples.

## Query Result Cache

The generic API tools (`yandex_metrika_api`, `yandex_webmaster_api`, `yandex_direct_api`,
`mutagen_api`) and `mutagen_competition` cache results in a local SQLite table (`query_cache`)
keyed by a SHA-256 hash of normalized arguments + account_id.

| Tool | TTL |
|---|---|
| `yandex_metrika_api` | 3600 s (1 hour) — override with `MCP_YANDEX_SEO_CACHE_TTL_API` |
| `yandex_webmaster_api` | 3600 s (1 hour) — same env var |
| `yandex_direct_api` | 3600 s (1 hour) — same env var |
| `mutagen_competition` | 30 days — override with `MCP_YANDEX_SEO_CACHE_TTL_MUTAGEN_COMPETITION` |
| `mutagen_api` | 30 days (Mutagen data) — pass `force_refresh: true` to bypass |

## Troubleshooting

**MASTER_KEY missing → server won't start**  
Generate: `openssl rand -hex 32`, then export as `MCP_YANDEX_SEO_MASTER_KEY`.

**Refresh failed → token revoked by user**  
Re-run `start_oauth_flow` + `complete_oauth_flow` with the same `account_label` to reconnect.

**"No matching account for scope X"**  
Register an OAuth app with that scope, then connect an account via `start_oauth_flow` +
`complete_oauth_flow`.

**Webmaster tools fail with "no webmaster_user_id"**  
The probe at `complete_oauth_flow` failed. Reconnect: `delete_account` → `start_oauth_flow` →
`complete_oauth_flow`.

## Migrating from v0.1 / v0.2

v0.2 is a breaking change. The following env vars are removed and no longer read:

| Removed in v0.2 | Was used for |
|---|---|
| `YANDEX_OAUTH_TOKEN` | Single OAuth token for all services |
| `WEBMASTER_USER_ID` | Yandex Webmaster user id |
| `METRIKA_COUNTER_ID` | Default Metrika counter id |
| `DIRECT_CLIENT_LOGIN` | Direct agency client login |

Replace these with the OAuth app + account flow described above.

## Security notes

- Tokens and `client_secret` are encrypted with AES-256-GCM; the master key lives only in env.
- `data/state.db` is created with `chmod 0600` — readable only by the owning user.
- The master key is never logged or included in tool responses.

## Smoke test

```bash
npm run build
export MCP_YANDEX_SEO_MASTER_KEY=$(openssl rand -hex 32)
export SMOKE_OAUTH_CLIENT_ID=<your_client_id>
export SMOKE_OAUTH_CLIENT_SECRET=<your_client_secret>
export SMOKE_ACCESS_TOKEN=<your_access_token>   # skips browser flow
npm run smoke
# For mutagen: SMOKE_MUTAGEN=1 npm run smoke -- --only=mutagen
# Generic API: npm run smoke -- --only=generic
```

Without `SMOKE_ACCESS_TOKEN` the runner prints the authorize URL and exits cleanly (code 0).

## Roadmap

See [docs/plans/mcp-yandex-seo/ROADMAP.md](../../docs/plans/mcp-yandex-seo/ROADMAP.md) for upcoming
versions:

- v0.3 — Inventory cache (list_sites, find_property, list_counters) ✓ done
- v0.4 — Query result cache with TTL ✓ done
- v0.5 — Generic API gateway (3 tools) ✓ done
- v0.6 — mutagen_api generic gateway for SERP reports (Мега-инструмент) ✓ done

## License

MIT
