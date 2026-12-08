---
name: ohmy-seo-mcp
description: Drive the ohmy-seo MCP servers to work with live Yandex APIs — especially Yandex Direct, which is combinatorial-ЕПК-only. Use when an agent needs to read or write a live Yandex Direct / Metrika / Webmaster account via the MCP: upload combinatorial RESPONSIVE_AD ads inside a Unified Performance Campaign (ЕПК), point-edit existing campaigns/groups/ads, set typed bidding strategies, manage bid adjustments (корректировки ставок), excluded РСЯ sites, negative keywords, attribution, extended geo, Metrika counter+goals+conversion value, and product feeds. Direct ad upload is COMBINATORIAL-ONLY — classic single-title text ads (ТГО/TextAd) and network banners (РСЯ/TextImageAd) are retired.
license: MIT
tags: [yandex, direct, metrika, webmaster, mcp, combinatorial-ads, epk, russian-seo]
---

## What this skill is

An AI-native PPC Analyst & Manager playbook for the **`mcp-yandex-seo`** server (part of the [ohmy-seo](https://github.com/VKirill/ohmy-seo) monorepo). It pairs **52 typed Direct + Metrika MCP tools** (plus OAuth, inventory, cache, and Webmaster tools — 67 total) and **5 universal analyst CLI scripts** with the combinatorial‑ЕПК model, safety gates, and live‑verified API quirks. Load it **before** touching Direct or Metrika tools.

## Event → Tool / Script Routing Matrix

Pick the matching event below first. Every analytical/diagnostic flow is available both as typed MCP tools and as a single turnkey script in `skills/ohmy-seo-mcp/scripts/`.

| User Question / Event | Typed MCP Tool Flow | Turnkey Script (`skills/ohmy-seo-mcp/scripts/`) |
|---|---|---|
| **Traffic / clicks / leads drop** («почему просели трафик / клики / заявки?») | `yandex_direct_account_health` → `yandex_direct_compare_periods` (`dimension: "campaign" \| "slot" \| "geo"`) → `yandex_direct_audit_bids` → `yandex_direct_metrika_reconcile` | `node skills/ohmy-seo-mcp/scripts/triage-drop.mjs --account <acc> --client-login <login> --counter-id <id>` |
| **Bid check & rebalance** («проверь/подними ставки») | `yandex_direct_audit_bids` (`propose_changes: true`) → preview `yandex_direct_set_bids` (`confirm: false`) → apply (`confirm: true` + `acknowledge_live`) | `node skills/ohmy-seo-mcp/scripts/audit-bids.mjs --account <acc> --propose` |
| **Weekly waste cleanup** («почисти запросы / площадки РСЯ / минусы») | `yandex_direct_waste_audit` + `yandex_direct_audit_keywords` → `yandex_direct_negative_keyword_sets` / `yandex_direct_excluded_sites` (`confirm: false` preview → `confirm: true`) | `node skills/ohmy-seo-mcp/scripts/cleanup-waste.mjs --account <acc>` |
| **Client weekly / monthly report** («сделай отчёт клиенту») | `yandex_direct_analytics` (`executive_summary`, `campaigns`, `goals`, `slots_devices`) + `yandex_direct_compare_periods` + `yandex_metrika_direct_report` | `node skills/ohmy-seo-mcp/scripts/client-report.mjs --account <acc> --counter-id <id>` |
| **Full account audit** («проведи аудит кабинета») | `yandex_direct_account_health` + `yandex_direct_audit_creatives` + `yandex_direct_audit_keywords` + `yandex_direct_audit_bids` + `yandex_direct_waste_audit` + `yandex_metrika_list_goals` + `yandex_direct_metrika_reconcile` | `node skills/ohmy-seo-mcp/scripts/account-audit.mjs --account <acc> --counter-id <id>` |
| **Budget changes** («подними/измени бюджеты») | `yandex_direct_update_budgets` with `updates: [{ campaign_id, weekly_budget }]` (`WeeklySpendLimit`, dry-run preview when `confirm: false`) | — *(use `yandex_direct_update_budgets` directly)* |
| **Launch / edit ЕПК structure** («запусти / поправь кампанию, группу, объявления») | `yandex_direct_upload_from_yaml` *(local)* or `create_campaign` → `create_adgroup` → `create_ad_unified`; point-edits via `update_campaign`, `update_adgroup`, `update_ad`, `set_placements`, `set_bid_modifiers`, `manage_keywords` | — *(use typed creation / point-edit tools)* |

### Anti-Script Rule

**NEVER** write ad-hoc Python or shell scripts to parse raw `yandex_direct_get_stats` / `yandex_direct_api` TSV/JSON or manually join Metrika responses when a typed analyst tool (`yandex_direct_account_health`, `yandex_direct_analytics`, `yandex_direct_compare_periods`, `yandex_direct_waste_audit`, `yandex_direct_audit_bids`, `yandex_direct_audit_keywords`, `yandex_direct_audit_creatives`, `yandex_direct_metrika_reconcile`) or a universal `skills/ohmy-seo-mcp/scripts/*.mjs` script covers the task. Typed tools already handle Moscow dates, micros → currency conversion, `LimitedBy` pagination, 10-campaign batching, Reports v5 `retryIn` / error `56` polling, and goal-suffixed TSV parsing.

See [`references/analyst-playbooks.md`](references/analyst-playbooks.md) for step-by-step thresholds, decision trees, and dry-run → confirm sequences for all 6 analytical workflows.

## The one rule that governs everything: combinatorial‑only

Yandex Direct consolidated all ad formats into the **Единая перформанс‑кампания (ЕПК / Unified Performance Campaign)**. Classic search text ads (`TextAd`) and network banners (`TextImageAd`) are **retired**. Every ad you create is one **combinatorial `RESPONSIVE_AD`**: a single object carrying a pool of **1–7 titles** and **1–3 texts** (plus optional images); Yandex assembles the best‑performing combination. Combinatorial ads serve on search only inside a `UNIFIED_CAMPAIGN`, created on the `/json/v501/` API. A campaign **type is immutable** — a classic `TEXT_CAMPAIGN` can never become ЕПК.

## Setup & accounts

- **Connect an account** (once): `register_oauth_app` → `start_oauth_flow` → `complete_oauth_flow`. Then `list_accounts` shows the labels; `set_default_account` picks a default.
- **Discovering agency sub‑cabinets**: use `yandex_direct_list_clients` (`AgencyClients.get` with automatic fallback to `Clients.get`, optional `archived` and substring `query` filters) instead of guessing `client_login` or probing `/clients` manually. Pass `client_login` alongside `account` on every Direct call for an agency cabinet.
- **Safety flags** (see [Safety gate](#safety-gate)): mutating tools need `OHMY_SEO_ALLOW_LIVE_MUTATIONS=true` and `YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true` in the server's environment, plus `confirm: true` per call (and `acknowledge_live` on destructive/high-impact ops). Most bulk/op tools default to **dry-run preview** when `confirm` is omitted or `false`.
- **Diagnostics & logging**: all server diagnostics go to `stderr` via level-gated loggers (`LOG_LEVEL=debug|info|warn|error|silent`, or `DEBUG=1` / `DEBUG=true` / `DEBUG=*`); `stdout` stays clean for MCP JSON-RPC. Universal CLI scripts expose `--verbose` (or `OHMY_SEO_VERBOSE=1` / `DEBUG=1`) for debug logs on `stderr` with automatic secret redaction.

## Direct & Metrika MCP tool catalog — which tool for which job

Prefer these **typed MCP tools** — they embed the quirks (v501 endpoints, big‑int string IDs, 10-campaign chunking, `LimitedBy` pagination, negative-keyword sanitization, field placement, gates). Use the raw `yandex_direct_api` / `yandex_metrika_api` gateways only for coverage gaps.

| Job | Tool(s) (реальные MCP-имена) |
|---|---|
| **Diagnose & analyze** *(read-only, no gate)* | `yandex_direct_account_health` (14d snapshot, tight budgets, rejected ads, `RARELY_SERVED`, negative modifiers, 7d changes, spend drops), `yandex_direct_analytics` (11 presets: `campaigns`, `keywords`, `search_queries`, `goals`, `slots_devices`, `placements`, `geo`, `demographics`, `day_of_week`, `ads`, `executive_summary`), `yandex_direct_compare_periods` (`last_7_vs_prev_7`, `last_14_vs_prev_14`, `yesterday_vs_prev_7_avg`, `custom` across 8 dimensions), `yandex_direct_waste_audit` (4-bucket leakage + `ExcludedSites` capacity), `yandex_direct_audit_bids` (AuctionBids coverage + `propose_changes`), `yandex_direct_get_bids` (live bids + `need100`/`need95`/`need85`), `yandex_direct_audit_keywords` (duplicates, cannibalization, self-blocking negatives, `RARELY_SERVED`, autotargeting), `yandex_direct_audit_creatives` (moderation, assets, URL/UTM hygiene) |
| **Metrika & cross-platform reconciliation** *(read-only)* | `yandex_metrika_list_goals` (discover `goal_id`s), `yandex_metrika_direct_report` (behavioral + conversion slices for Direct traffic: `date`, `campaign`, `landing_page`, `device`, `geo`, `goal`), `yandex_direct_metrika_reconcile` (Direct clicks/conversions vs Metrika visits/goals, auto-resolves linked `CounterIds`, detects tracking cliffs) |
| **Inspect / read & reference** *(read-only, no gate)* | `yandex_direct_list_campaigns`, `…_get_campaign_details` (strategy, placements, counters, `PriorityGoals`, negatives, excluded sites), `…_list_adgroups`, `…_list_ads` (`v5`/`v501`), `…_list_keywords`, `…_get_stats` (supports `goals`, `attribution_models`, `currency_units`, `include_tsv`), `…_get_search_terms` (supports `goals`, `aggregate`, `zero_conversions_only`, filters), `…_get_change_history`, `…_list_clients`, `…_list_retargeting`, `…_dictionaries` (`Currencies`, `GeoRegions` with parent chains, `TimeZones`, `Interests`, `AudienceCriteriaTypes`, `Sitelinks`, `AdExtensions`); get-mode `…_set_placements`, `…_feeds`, `…_set_bid_modifiers`, `…_negative_keywords_add`, `…_negative_keyword_sets`, `…_excluded_sites` |
| **Bid & keyword / waste operators** *(dry-run on `confirm: false`)* | `yandex_direct_set_bids` (`set` / `set_auto` with `max_increase_factor`), `yandex_direct_manage_keywords` (`add` w/ dedup, `suspend`, `resume`, `delete`), `yandex_direct_negative_keyword_sets` (`get`, `add`, `append`, `replace`, `delete`, `attach` w/ sanitization & 20k char guard), `yandex_direct_excluded_sites` (`get`, `append`, `remove`, `replace` w/ 1,000-site cap guard) |
| **Build from YAML folder** *(local stdio only)* | `yandex_direct_upload_from_yaml` — **папка** с `_campaign.yaml` + `group-*.yaml`; dry‑run → `plan_hash` → live; `epk_settings` post‑create (требует локальную ФС) |
| **Build from CSV** *(local stdio only)* | `yandex_direct_upload_campaign_bundle` |
| **Create piece‑by‑piece (DRAFT)** | `yandex_direct_create_campaign`, `…_create_adgroup`, `…_create_ad_unified`, `…_create_sitelinks_set`, `…_create_promo_extension`, `…_upload_image` *(в облаке base64)*, `…_upload_video` *(в облаке url или video_id)* |
| **Point‑edit live objects** | `yandex_direct_update_campaign`, `…_update_adgroup`, `…_update_ad`, `…_update_budgets` (prefers `updates: [{ campaign_id, weekly_budget }]` / `WeeklySpendLimit`), `…_update_adgroup_autotargeting`, `…_set_placements` |
| **Targeting & corrections** | `yandex_direct_set_bid_modifiers`, `…_negative_keywords_add`, `…_update_campaign` (`counter_ids` + `priority_goals`); *(legacy: `yandex_direct_link_metrika_goals` — только для classic TEXT_CAMPAIGN, не для ЕПК!)* |
| **Product feeds** | `yandex_direct_feeds` |
| **Lifecycle** | `yandex_direct_pause_campaigns`, `…_resume_campaigns`, `…_moderate_ads`, `…_delete_campaigns` |
| **XLSX preview** *(local stdio only)* | `yandex_direct_render_to_xlsx` `{ folder }` |
| **Raw API fallback** | `yandex_direct_api`, `yandex_metrika_api`, `yandex_webmaster_api` |

**Typical flows.**
- **Diagnose / report** → use `yandex_direct_account_health` → `yandex_direct_analytics` / `yandex_direct_compare_periods` → `yandex_direct_metrika_reconcile` (or run the matching script in `skills/ohmy-seo-mcp/scripts/`).
- **Optimize bids & waste** → `yandex_direct_audit_bids` (`propose_changes: true`) → `yandex_direct_set_bids` (`confirm: false` preview → `confirm: true`); `yandex_direct_waste_audit` + `yandex_direct_audit_keywords` → `yandex_direct_negative_keyword_sets` / `yandex_direct_excluded_sites` (`confirm: false` preview → `confirm: true`).
- **New launch** → `yandex_direct_upload_from_yaml` (локально) *or* piece-by-piece create → verify → *(human OK)* → `yandex_direct_moderate_ads`.
- **Tune & goals (ЕПК)** → `update_campaign` + typed `strategy` + `counter_ids` + `priority_goals` (НЕ использовать legacy `link_metrika_goals`), `set_placements`, `set_bid_modifiers`, `negative_keywords_add` / `negative_keyword_sets`.

### YAML folder model (важно — не путать)

```
folder/                      ← 1 бандл (аргумент folder)
  _campaign.yaml             ← настройки + upload_strategy + sitelinks/callouts/images/epk_settings
  group-001-….yaml           ← 1 группа объявлений (кластер ключей)
  group-002-….yaml
```

| | |
|---|---|
| **1 папка** | 1 **бандл** |
| **1 `group-*.yaml`** | 1 **группа** (+ keywords + **один** combinatorial ad) |
| **`upload_strategy: one-per-cluster`** (default) | **отдельная кампания Директа на каждый group-файл** (`cluster-{id}`) |
| **`upload_strategy: single-campaign`** | **одна** кампания на весь бандл (`campaign.Name`), внутри все группы |

«Одна папка = одна кампания» — **только** при `single-campaign`. По умолчанию папка = N кампаний.  
Схема файлов и примеры: [`templates/yaml-bundle.md`](templates/yaml-bundle.md). **Не** писать один flat YAML с `groups: [...]` — loader этого не читает.

## Universal Scripts (`skills/ohmy-seo-mcp/scripts/`)

Five turnkey Node.js (>= 22, zero external deps) scripts orchestrate multi-tool Direct + Metrika workflows over **hosted Streamable HTTP** (default: `https://mcp.ohmy-seo.ru/mcp`, or `OHMY_SEO_MCP_URL`) or **local stdio** (`--stdio`):

| Script | Purpose | Key Script-Specific Flags |
|---|---|---|
| `triage-drop.mjs` | Investigate traffic/clicks/conversions drop (`account_health`, `compare_periods` on campaign/slot/geo, `audit_bids`, `direct_metrika_reconcile`) | `--compare-from`, `--compare-to`, `--counter-id`, `--goals` |
| `audit-bids.mjs` | Auction coverage audit & optional bid rebalance (`audit_bids` + `set_bids` dry-run/apply) | `--target-volume 95`, `--skip-prefix`, `--parked-threshold 5`, `--overpaid-multiplier 2`, `--max-bid`, `--propose`, `--apply`, `--confirm`, `--acknowledge-live` |
| `cleanup-waste.mjs` | 4-bucket spend leakage & keyword conflict report (`waste_audit` + `audit_keywords`, 1,000-site `ExcludedSites` headroom) | `--min-waste-cost 500`, `--min-clicks 3`, `--kind all\|queries\|placements\|keywords` |
| `client-report.mjs` | Executive weekly/monthly Direct + Metrika report with deltas (`analytics` presets + `compare_periods` + `metrika_direct_report`) | `--compare-from`, `--compare-to`, `--counter-id`, `--goals`, `--top-n 30` |
| `account-audit.mjs` | Full 7-stage Direct + Metrika audit dossier (`Critical` / `Medium` / `Hygiene` findings) | `--counter-id`, `--goals`, `--top-n 25` |

### Transport, output & safety flags

- **Hosted HTTP env vars**: `OHMY_SEO_MCP_URL` (defaults to `https://mcp.ohmy-seo.ru/mcp`) and `OHMY_SEO_MCP_AUTH` (or `OHMY_SEO_API_KEY`; overridable via `--url` and `--token`).
- **Local stdio**: pass `--stdio` (auto-resolves `packages/yandex-seo/dist/index.js` or `mcp-yandex-seo`, or pass `--server-cmd "..."`).
- **Common flags**: `--account <label>`, `--client-login <login>`, `--from <YYYY-MM-DD>`, `--to <YYYY-MM-DD>`, `--campaigns <id1,id2>`, `--counter-id <id>`, `--goals <id1,id2>`, `--format md|json|csv` (default `md`), `--out <path>` (writes file; otherwise writes report to `stdout`), `--verbose` (enables debug diagnostics on `stderr`; also via `DEBUG=1` or `OHMY_SEO_VERBOSE=1`).
- **Dry-run safety default**: all 4 analytical scripts are strictly read-only. `audit-bids.mjs` is also **read-only / dry-run by default** even with `--propose` or `--apply`; mutating bids requires `--apply --confirm --acknowledge-live "<expected_ack>"` (plus server-side `OHMY_SEO_ALLOW_LIVE_MUTATIONS=true` & `YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true`).

## Combinatorial ЕПК upload recipe (verified live)

Everything is **v501**. Order: **Campaign → AdGroup → images/videos (optional) → sitelinks set (optional) → callouts (optional) → combinatorial ad → verify → (human OK) → moderate.** Do this with the typed tools; the JSON below is the underlying API shape (also what `yandex_direct_api` would POST).

**Step 0 — currency minimums** (never hardcode rubles). Money is integer **micros** (amount × 1 000 000), same multiplier for every currency. Read floors via `yandex_direct_dictionaries({ dictionary: "Currencies" })` (or `Dictionaries.get{Currencies}`, e.g. USD `MinimumDailyBudget` = 10000000 = $10/day, `MinimumBid` = 10000, `MinimumWeeklySpendLimit` = 10000000). `DailyBudget` sits at campaign level with **no** `Currency` sub‑field — it follows the account. Note: `DailyBudget` is deprecated on manual strategies (Direct warning `10179`) — prefer `WeeklySpendLimit` (`weekly_budget` / `weekly_budget_micros` in `yandex_direct_update_budgets`).

**Step 1 — ЕПК campaign** → `create_campaign` / `POST /json/v501/campaigns`. The `UnifiedCampaign` structure (not a `Type` field) makes it ЕПК. `Search` must be an active strategy (not `SERVING_OFF`) or the ad has nowhere to serve. Created `DRAFT`/`OFF`.

```json
{"method":"add","params":{"Campaigns":[{
  "Name":"epk-<slug>","StartDate":"<YYYY-MM-DD>",
  "DailyBudget":{"Amount":10000000,"Mode":"STANDARD"},
  "UnifiedCampaign":{
    "BiddingStrategy":{"Search":{"BiddingStrategyType":"HIGHEST_POSITION"},"Network":{"BiddingStrategyType":"SERVING_OFF"}},
    "Settings":[{"Option":"ADD_METRICA_TAG","Value":"YES"}]}}]}}
```

**Step 2 — ad group** → `create_adgroup` / `POST /json/v501/adgroups`. **Do NOT send `Type`** (error 8000 — the group inherits it from the ЕПК). `RegionIds` is required on the group, not the campaign (look up IDs via `yandex_direct_dictionaries({ dictionary: "GeoRegions", query: "..." })`).

**Step 3 — combinatorial ad** → `create_ad_unified` / `POST /json/v501/ads`. One `ResponsiveAd` object is the whole pool. Optional media first: `upload_image` → hashes; `upload_video` → `creative_id`.

| Field | Rule |
|---|---|
| `Titles` | array, **1–7**, each ≤56 chars, each word ≤22 |
| `Texts` | array, **1–3**, each ≤81 chars, each word ≤23 |
| `Href` | **singular** string ≤1024 — NOT `Hrefs` |
| `AdImageHashes` | MCP `image_hashes`, array **1–5** — combinatorial images. RSYa carousel (2–10 slides) is **not in the JSON API** — add in the Direct UI |
| `SitelinkSetId` | singular id from `create_sitelinks_set` |
| `AdExtensionIds` | flat array of callout ids (≤50) — NOT `AdExtensions:{Items}` |
| `VideoExtensionIds` | MCP `video_extension_ids`: **1–6 CreativeIds** from `upload_video` (not AdVideos hex ids). On **add** send a bare array; on **update** the tool wraps `{Items:[…]}` — a bare array on update returns 8000 «cannot contain an array» |
| `BusinessId` | Yandex.Business organisation id (optional; ad level only) |

**Media tools.** `yandex_direct_upload_image` → `{ad_image_hash}` (JPEG/PNG ≤10 MB). `yandex_direct_upload_video` → `{video_id, creative_id}`: AdVideos.add (`url` / `file_path` / `base64`) → poll until `READY` → Creatives.add `VideoExtensionCreative`. Empty `Errors: []` on add is success (do not treat as failure). If still converting, retry with `video_id`. Attach `creative_id` via `video_extension_ids`. Spec: MP4/WebM/MOV/AVI, 5–60 s, ≥360p, ≤100 MB. Hosted cloud: image = `base64` (MCP body ≤16 MB); video = `url` or `video_id` only — no `base64`/`file_path`.

**Cap: ≤3 non‑archived `RESPONSIVE_AD` per group** (error 7001). One combinatorial ad already holds up to 7×3 combinations — one per group is normal. Do **not** explode a pool into 21 single‑title ads (that's the retired model).

**Step 4 — verify** (read‑only), confirm `Type=UNIFIED_CAMPAIGN`, `State`/`Status`, `Search` active. Do **not** `moderate_ads` or launch without an explicit human OK.

## Point editing & corrections

Beyond upload, the MCP surgically edits **existing** objects. Each update tool sends **only the fields you pass**; array fields (`excluded_sites`, `negative_keywords`, `region_ids`) on `update_campaign` / `update_adgroup` are a **full replace** (pass `[]` to clear) — prefer `yandex_direct_excluded_sites` (`append`/`remove`), `yandex_direct_negative_keywords_add` (`append`), and `yandex_direct_negative_keyword_sets` (`append`/`attach`) for safe incremental edits.

- **`update_campaign`** — routes each field to the right place. Campaign top level: `name`, `daily_budget_micros` (manual strategy only; auto strategies use `weekly_budget_micros` inside `strategy`), `excluded_sites` (площадки‑исключения РСЯ), `negative_keywords` (полная замена списка), `notification` (email under `EmailSettings`, not `.Email`), `time_targeting` (hourly schedule). Inside `UnifiedCampaign`: typed `strategy` (below), `search_placements` (Места показа: `search_results`, `maps`, `product_gallery`, `dynamic_places`, `search_organization_list`), `attribution_model` (short codes `LC`/`LSC`/`FC`/`LYDC`/`LSCCD`/`FCCD`/`LYDCCD`/`AUTO`), `settings` toggles, `tracking_params`, `counter_ids`, `priority_goals:[{goal_id, value}]` (value = conversion value / ценность конверсии в micros; на update автоматически передаётся с `Operation: "SET"`). ExtendedGeoTargeting = options `ENABLE_AREA_OF_INTEREST_TARGETING` / `ENABLE_CURRENT_AREA_TARGETING` / `ENABLE_REGULAR_AREA_TARGETING`. Escape hatches: `raw_fields` / `raw_unified_fields`.
- **`update_budgets`** — batch or uniform campaign budget updates (`updates: [{ campaign_id, weekly_budget | weekly_budget_micros | daily_budget | daily_budget_micros }]` or `campaign_ids` + `weekly_budget_micros`/`daily_budget_micros`). Prefers `WeeklySpendLimit` (preserves strategy settings + placement types) over deprecated `DailyBudget` (warning `10179`), validates currency floors, auto-chunks >10 campaigns, and previews before → after diffs on `dry_run: true` or `confirm: false` in batch/weekly mode.
- **`set_bids`** — manual Search/Network bids (`mode: "set"`) or traffic-volume auto-bidding (`mode: "set_auto"`) via `KeywordBids.set` / `KeywordBids.setAuto`. Accepts currency units or micros, checks `max_increase_factor` against live bids, previews when `confirm: false`, and requires `acknowledge_live` on write.
- **`manage_keywords`** — bulk `add` (with pre-flight duplicate check + optional initial bid), `suspend`, `resume`, or `delete` (dry-run on `confirm: false`; `delete` requires `acknowledge_live`).
- **`negative_keyword_sets`** — read (`mode: "get"`, ungated) or manage shared `NegativeKeywordSharedSets` (`add`, `append`, `replace`, `delete`, `attach` to ad groups). Auto-sanitizes dot-before-letter tokens (`8.5spjff` → `8.5 spjff`) and enforces the 20,000-char shared-set limit.
- **`excluded_sites`** — read (`mode: "get"`, ungated) or safely edit `ExcludedSites` (`append`, `remove`, `replace`) across both ЕПК (`v501`) and classic (`v5`) campaigns while enforcing the 1,000-site limit per campaign.
- **`update_adgroup`** — `name`, `region_ids`, `negative_keywords`, `tracking_params`.
- **`update_adgroup_autotargeting`** — точечная настройка автотаргетинга группы объявлений (`---autotargeting` via `Keywords.update`). Валидные категории API: `EXACT`, `ALTERNATIVE`, `COMPETITOR`, `BROADER`, `ACCESSORY`. Запрещено выключать все категории одновременно (ошибка 5005); категория `EXACT` защищена от случайного выключения.
- **`update_ad`** — a combinatorial `RESPONSIVE_AD`: `titles`, `texts`, `href`, `image_hashes` (1–5), `video_extension_ids` (1–6 **CreativeIds** from `upload_video`), `sitelinks_set_id`, `ad_extensions`, `business_id`. **`carousel_image_hashes` is rejected** (`CAROUSEL_UI_ONLY`). **Pass `ad_id` as a STRING of digits** — never a JSON number. Update wraps `VideoExtensionIds` as `{Items:[…]}`.
- **`set_placements`** — view (`action: "get"`, ungated) or update (`action: "set"`, requires `confirm: true`) ЕПК search placement types (`search_results`, `maps`, `product_gallery`, `dynamic_places`, `search_organization_list`).
- **`set_bid_modifiers`** (`mode: add|set|delete|get`) — `bid_modifier` is a **percent coefficient** (100 = no change, 50 = −50 %, 130 = +30 %). `mode: "get"` supports `types` (`["ALL"]` or specific types) and `only_negative: true`. **On ЕПК only `mobile` / `desktop` / `desktop_only` / `video` apply**; demographics/regional/retargeting belong to classic types.
- **`negative_keywords_add`** — campaign or group, `mode: replace | append | get`. Prefer `append` (reads + merges + dedupes).
- **`link_metrika_goals` (⚠️ ВНИМАНИЕ: legacy)** — только для классических `TEXT_CAMPAIGN` (`/json/v5/campaigns`). **НЕ использовать на ЕПК (`UNIFIED_CAMPAIGN`)** — используйте `update_campaign` (`counter_ids` + `priority_goals`).
- **YAML bundle** — optional `epk_settings:` in `_campaign.yaml`, applied **post‑create to every campaign** the strategy creates.

### Typed bidding `strategy`

Pick a strategy without hand‑building JSON. `strategy: { type, placement?, weekly_budget_micros?, bid_ceiling_micros?, goal_id?, avg_cpc_micros?, avg_cpa_micros?, cpa_micros?, crr? }`.

| `type` | Strategy | Needs |
|---|---|---|
| `manual` | Manual (HIGHEST_POSITION) | — (search‑only; allows daily or weekly budget) |
| `max_clicks` | Max clicks | `weekly_budget_micros` |
| `avg_cpc` | Average CPC | `avg_cpc_micros` |
| `max_conversions` | Max conversions | `weekly_budget_micros` (+opt `goal_id`) |
| `avg_cpa` | Average CPA | `avg_cpa_micros` + `goal_id` |
| `pay_for_conversion` | Pay per conversion | `cpa_micros` + `goal_id` |
| `avg_crr` / `pay_for_conversion_crr` | Cost‑revenue ratio (ДРР) | `crr` + `goal_id` |
| `serving_off` | Paused | — |

`placement` = `search` \| `network` \| `both` (default `both` for auto). The builder maps this to a **live‑compatible** `{ Search, Network }`: the strategy sits on one side; the other is `SERVING_OFF` or `NETWORK_DEFAULT`. Conversion types need a real Metrika `goal_id`. Auto strategies use `weekly_budget_micros` (daily budget is manual‑only and deprecated per 10179). There is no `AVERAGE_ROI` on ЕПК — use the CRR strategies.

## Coverage matrix

| Area | Tool | ЕПК / Hosted via API |
|---|---|---|
| Account health, analytics presets, period compare, waste & creative/keyword/bid audits | `account_health`, `analytics`, `compare_periods`, `waste_audit`, `audit_bids`, `get_bids`, `audit_keywords`, `audit_creatives` | ✅ (read-only) |
| Metrika goals, Direct traffic report & Direct↔Metrika cliff reconciliation | `yandex_metrika_list_goals`, `yandex_metrika_direct_report`, `yandex_direct_metrika_reconcile` | ✅ (read-only) |
| Reference lookups (clients, geo regions, currencies, sitelinks, callouts, retargeting) | `list_clients`, `dictionaries`, `list_retargeting` | ✅ (read-only) |
| Safe bid, keyword, shared negative-set & excluded-site operations | `set_bids`, `manage_keywords`, `negative_keyword_sets`, `excluded_sites` | ✅ (`confirm: false` dry-run; `get` ungated) |
| Create ЕПК / group / combinatorial ad | `create_campaign` / `create_adgroup` / `create_ad_unified` | ✅ |
| Upload image / video extension | `upload_image` / `upload_video` | ✅ |
| RSYa carousel (2–10 slides) | — (Direct UI / bulk actions) | ❌ not in Ads.add/update |
| Budget, bidding strategies, placements, hourly schedule | `create_campaign` + `update_campaign` + `update_budgets` (`WeeklySpendLimit`) + `set_placements` | ✅ |
| Inspect full campaign settings & placements | `get_campaign_details` (`v501` / `auto` for ЕПК) | ✅ |
| Auto-targeting categories | `update_adgroup_autotargeting` (`EXACT`/`ALTERNATIVE`/`COMPETITOR`/`BROADER`/`ACCESSORY`) | ✅ |
| Bid adjustments — device + video | `set_bid_modifiers` | ✅ |
| Bid adjustments — demographics / regional / retargeting | `set_bid_modifiers` (pass‑through) | ❌ classic campaigns only |
| Excluded network sites, negative keywords, attribution, extended geo, notifications | `excluded_sites`, `negative_keywords_add`, `negative_keyword_sets`, `update_campaign` | ✅ |
| Metrika counter + goal + conversion value | `create_campaign` / `update_campaign` (`counter_ids` + `priority_goals`) | ✅ |
| Point‑edit campaign / group / ad | `update_campaign` / `update_adgroup` / `update_ad` | ✅ |
| Product feeds + moderation status | `feeds` | ✅ |
| Frequency capping (частота показов) | — | ❌ not exposed by the API for ЕПК |
| Anything not surfaced | `yandex_direct_api` / `raw_fields` | ✅ (raw) |

## Beyond Direct — Metrika, Webmaster, inventory & cache

The same server also fronts the other Yandex APIs and housekeeping tools:

- **Typed Metrika & reconciliation tools** (prefer over raw `yandex_metrika_api`):
  - **`yandex_metrika_list_goals`** — list and filter goals (`query`) on a counter via Management v1 to resolve `goal_id`s before running Direct/Metrika reports or configuring `PriorityGoals`.
  - **`yandex_metrika_direct_report`** — Stat v1 behavioral (`visits`, `bounceRate`, `pageDepth`, `avgVisitDurationSeconds`) and per-goal conversion report strictly for Yandex Direct traffic across 6 slices (`date`, `campaign`, `landing_page`, `device`, `geo`, `goal`).
  - **`yandex_direct_metrika_reconcile`** — reconciles Direct clicks and conversions against Metrika visits and goal reaches; auto-resolves linked `CounterIds` from Direct campaigns when `counter_id` is omitted, supports separate `direct_account` / `metrika_account` labels, and detects `TRACKING_CLIFF_DETECTED` and `ZERO_METRIKA_VISITS` anomalies.
- **Raw gateways**: **`yandex_metrika_api`** and **`yandex_webmaster_api`** (`{ endpoint, method?, params?, body?, account? }`). GET responses are cached.
- **Inventory** (cached, cross‑account): `list_sites` (Webmaster hosts), `list_counters` (Metrika counters), `find_property` (resolve a domain/counter name → canonical id, `kind: site|counter`), `refresh_inventory` (force a re‑fetch).
- **Cache**: `cache_stats` (size + top tools), `invalidate_cache` (clear entries by tool/account/age). GET results are cached with TTL `MCP_YANDEX_SEO_CACHE_TTL_API` (default 3600 s); mutating calls auto‑invalidate related GETs.

These read/gateway tools need no live‑mutation flags. For write endpoints reached through the Metrika/Webmaster gateways, apply the same caution as any live mutation.

### Companion packages in the ohmy-seo monorepo

When working across multiple platforms, use the sister MCP packages:
- **Google Search Console (`@ohmy-seo/google-search-console` / `mcp-gsc`)**: `gsc_search_analytics`, `gsc_url_inspection`, `gsc_list_sites`, `gsc_list_sitemaps`, `gsc_submit_sitemap`.
- **Google Analytics 4 (`@ohmy-seo/ga4` / `mcp-ga4`)**: `ga4_run_report`, `ga4_run_realtime_report`, `ga4_batch_run_reports`, `ga4_run_pivot_report`, `ga4_list_properties`, `ga4_get_metadata`, `ga4_list_custom_dimensions`, `ga4_list_conversion_events`.
- **Google Tag Manager (`@ohmy-seo/gtm` / `mcp-gtm`)**: `gtm_list_containers`, `gtm_list_workspaces`, `gtm_list_tags`, `gtm_create_tag`, `gtm_update_tag`, `gtm_delete_tag`, `gtm_create_version`, `gtm_publish_version`, `gtm_rollback`.
- **Google Ads (`@ohmy-seo/google-ads` / `mcp-google-ads`)**: 44 tools for GAQL queries, reports, campaigns, and mutations with two-step safety gating.
- **Mutagen (`@ohmy-seo/mutagen` / `mcp-mutagen`)**: `mutagen_competition`, `mutagen_parser_mass`, `mutagen_serp_report`.
- **XMLStock (`@ohmy-seo/xmlstock` / `mcp-xmlstock`)**: `xmlstock_yandex_serp`, `xmlstock_google_serp`, `xmlstock_archive_search`, `xmlstock_usage_stats`.
- **Roistat (`@ohmy-seo/roistat` / `mcp-roistat`)**: read-only multi-channel attribution and analytics reporting.

## Safety gate

1. `OHMY_SEO_ALLOW_LIVE_MUTATIONS=true` — global; no writes without it.
2. `YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true` — Direct‑specific.
3. `confirm: true` on every mutating call (dry-run previews when `confirm: false` on `set_bids`, `manage_keywords`, `negative_keyword_sets`, `excluded_sites`, and batch/weekly `update_budgets`).
4. `acknowledge_live` exact ack string for destructive/high-impact ops (`delete_campaigns`, `pause_campaigns`, `moderate_ads`, `update_budgets`, `set_bids`, `manage_keywords` delete, `negative_keyword_sets` delete, `set_bid_modifiers` delete, `feeds` delete) — the tool echoes `expected_ack` in its dry-run preview or error.

**Default pattern even under "free rein":** create in **DRAFT/OFF**, search‑only serving, manual `HIGHEST_POSITION` or a low weekly cap, **no auto‑moderation, no auto‑launch**. Free rein means "make the trade‑offs", not "remove the safety rails". Read‑only tools (and `mode: "get"` / `action: "get"` reads) need no flags.

## The big‑int ad‑Id trap

Yandex **ad** IDs exceed JavaScript's `2⁵³` (e.g. `1914841739704982433`). `JSON.parse` silently rounds them (`…2433` → `…2500`), so a delete/moderate/update by a rounded id hits 8800 «Ad not found» or the wrong object.

**MCP contract:** `ad_id` / `ad_ids` are **strings of digits**. The gateway parses JSON with `parseJsonSafe` (quotes unsafe integers before `JSON.parse`) and rejects already-rounded numbers. Tools stringify the Id on the wire.

If you script the raw API yourself: read responses as **raw text**, extract the id with a regex, send it back **quoted** (`"Id":"1914…2433"`), never as a JSON number. Campaign (~10⁹) and group IDs are safe as numbers.

## Constraints

- **NEVER** write ad-hoc Python/shell scripts to parse TSV/JSON from `get_stats` / `yandex_direct_api` when a typed analyst tool or `skills/ohmy-seo-mcp/scripts/*.mjs` script covers the task.
- **NEVER** build a classic `TextAd`/`TextImageAd` — combinatorial `RESPONSIVE_AD` in a `UNIFIED_CAMPAIGN` only.
- **NEVER** post a combinatorial ad into a `TEXT_CAMPAIGN` (accepted but never serves on search).
- **NEVER** use `yandex_direct_link_metrika_goals` on a ЕПК (`UNIFIED_CAMPAIGN`) — use `yandex_direct_update_campaign` (`counter_ids` + `priority_goals`).
- **NEVER** send `Type` in `AdGroups.add` on v501.
- **NEVER** turn off all auto-targeting categories simultaneously (error 5005) or send legacy `TARGET_QUERIES`.
- **NEVER** turn off all search placement types simultaneously on ЕПК (at least one must be `YES`).
- **NEVER** call filesystem-based tools (`upload_from_yaml`, `render_to_xlsx`, `file_path`) over the hosted cloud MCP gateway.
- **NEVER** round‑trip an ad Id through a JS `Number`.
- **NEVER** hardcode `Currency:"RUB"` or a ruble floor — resolve the account currency and read minimums from `yandex_direct_dictionaries({ dictionary: "Currencies" })`.
- **NEVER** run a mutating call without both `*_ALLOW_LIVE_MUTATIONS` flags **and** an explicit per‑turn human OK.
- **NEVER** assume idempotency from name uniqueness — Yandex allows duplicate names; compare by `Id` from a `get`, never by `Name`.
- **NEVER** exceed 3 non‑archived combinatorial ads per group.
- **NEVER** put `Title`/`Text` in `Ads.get` `FieldNames` — use `ResponsiveAdFieldNames` sub‑selectors (or `yandex_direct_list_ads` with `api_version: "v501"`).
- **NEVER** log OAuth tokens, client secrets, or the master key (`console.log` is forbidden on stdio MCP servers; write diagnostics only to `stderr`).

## Reference

- [`references/analyst-playbooks.md`](references/analyst-playbooks.md) — step-by-step playbooks, thresholds, dry-run → confirm workflows, and CLI invocations for all 6 PPC analyst events.
- [`references/yandex-direct-api-quirks.md`](references/yandex-direct-api-quirks.md) — the full set of live‑verified API gotchas (v501‑only ads, big‑int IDs, bid‑modifier ЕПК matrix, strategy compatibility, `PriorityGoals` Operation, `DailyBudget` 10179 deprecation, 10-campaign `CampaignIds` cap 4001, dot-before-letter negative-keyword syntax, Reports `Goals`/`AttributionModels`, `ExcludedSites` 1,000-site cap, cloud dual-mode `get` exemptions).
- [`templates/yaml-bundle.md`](templates/yaml-bundle.md) — реальная folder-схема `_campaign.yaml` + `group-*.yaml`, `upload_strategy`, лимиты pool, `epk_settings`.
