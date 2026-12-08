# PPC Analyst & Manager Playbooks (`mcp-yandex-seo`)

Concrete, step-by-step playbooks for the 6 core marketer/analyst workflows. All analytical steps are read-only; mutations always preview in dry-run first (`confirm: false`) and execute only after explicit human approval (`confirm: true` + `acknowledge_live` where required).

> If an agency account is used, discover sub-cabinets first via `yandex_direct_list_clients({ account, query? })` and pass `client_login` on every Direct tool call.

---

## 1. Drop Triage («почему просели трафик / клики / заявки?»)

**Turnkey CLI:**
```bash
node skills/ohmy-seo-mcp/scripts/triage-drop.mjs \
  --account <acc> [--client-login <login>] [--counter-id <id>] \
  [--from YYYY-MM-DD --to YYYY-MM-DD --compare-from YYYY-MM-DD --compare-to YYYY-MM-DD] \
  [--goals <g1,g2>] [--format md|json|csv] [--out drop-triage.md]
```

**MCP step-by-step:**
1. **Account Health Snapshot** — `yandex_direct_account_health({ account, client_login, days: 14, include_changes: true, tight_budget_cpc_multiplier: 5, goals? })`
   - Check `alerts[]` (`high` / `medium` / `info`):
     - `PAYMENT_OR_STATUS_ISSUE` — stopped/suspended campaigns or payment blocks (`StatusPayment`, `State: "SUSPENDED"`).
     - `SPEND_DROP` — recent 3 completed days' average daily spend dropped **>= 50%** (`medium`) or **>= 70%** / `0` (`high`) vs earlier baseline days in the lookback window.
     - `TIGHT_BUDGET` — effective daily budget (`DailyBudget` or `WeeklySpendLimit / 7`) is **< 5× `avg_cpc`** (`budget_below_cpc_multiplier`, `high`) or recent 3-day daily spend is **>= 85%** of the effective daily cap (`near_daily_cap`, `medium`).
     - `REJECTED_ADS` — rejected creatives (`Status: "REJECTED"`).
     - `RARELY_SERVED_GROUPS` — ad groups with `ServingStatus: "RARELY_SERVED"` (keyword/bid/coverage starvation).
     - `NEGATIVE_BID_MODIFIERS` — active modifiers `< 100%` (especially `0`, hard-disable).
   - Inspect `changes` (`/json/v5/changes` for the last 7 days) to see whether campaigns, ad groups, or ads were modified right before the drop.
2. **Period-over-Period Deltas** — run `yandex_direct_compare_periods`:
   - `dimension: "campaign"`, `preset_window: "last_7_vs_prev_7"` (or `"yesterday_vs_prev_7_avg"` / `"custom"` with `normalize_daily: true` for uneven windows) — isolates which campaigns drove `top_drops`.
   - `dimension: "slot"` — checks whether `PREMIUMBLOCK` (special placement / top search block) vs `OTHER` / `NONE` impressions or clicks collapsed, indicating lost top-of-page auction share.
   - `dimension: "geo"` — isolates regional traffic losses (budget/geo-targeting/modifier regressions).
3. **Auction Bid Coverage Check** — `yandex_direct_audit_bids({ account, client_login, campaign_ids?, target_volume: 95 })`
   - Check `summary.under_target`, `summary.under_85`, `summary.zero`, and `summary.parked` (`bid_currency <= 5` by default): if bids dropped below `need85` / `need95`, the campaign is losing auction volume.
4. **Cross-Platform Tracking Reconciliation** — `yandex_direct_metrika_reconcile({ account, client_login, counter_id?, date_from, date_to, goal_ids?, drop_threshold_pct: 50, min_clicks_per_day: 10 })`
   - Resolves `CounterIds` from Direct campaigns automatically if `counter_id` is omitted.
   - If Direct clicks held steady (`>= 10/day`) while `visit_to_click_ratio` (`metrika_visits / direct_clicks`) dropped **>= 50%** (`TRACKING_CLIFF_DETECTED`) or `metrika_visits === 0` (`ZERO_METRIKA_VISITS`), the "lead drop" is a counter/cookie-banner/UTM/redirect break on the landing site — not an ad auction issue.

**Remediation routing:**
- `TIGHT_BUDGET` → `yandex_direct_update_budgets` (`updates: [{ campaign_id, weekly_budget }]`, preview `confirm: false` → apply `confirm: true` + `acknowledge_live`).
- `under_target` / `PREMIUMBLOCK` drop → `yandex_direct_audit_bids({ propose_changes: true })` → `yandex_direct_set_bids`.
- `RARELY_SERVED_GROUPS` → `yandex_direct_audit_keywords` → merge groups or lift low-bid phrases.
- `TRACKING_CLIFF_DETECTED` → inspect `yandex_metrika_direct_report({ slice: "landing_page" })` and escalate site tag / cookie consent / redirect UTM loss.

---

## 2. Bid Audit & Rebalance («проверь/подними ставки»)

**Turnkey CLI:**
```bash
# Read-only audit + dry-run preview
node skills/ohmy-seo-mcp/scripts/audit-bids.mjs \
  --account <acc> [--client-login <login>] [--campaigns <c1,c2>] \
  [--target-volume 95] [--max-bid 120] [--skip-prefix "По минималке"] [--propose]

# Live apply (only after reviewing expected_ack from preview)
node skills/ohmy-seo-mcp/scripts/audit-bids.mjs \
  --account <acc> --propose --max-bid 120 --apply --confirm \
  --acknowledge-live "I-UNDERSTAND-BIDS-LIVE:<acc>:<count>:<max_bid_micros>"
```

**MCP step-by-step:**
1. **Audit Coverage** — `yandex_direct_audit_bids({ account, client_login, campaign_ids?, target_volume: 95, skip_campaign_prefixes?, parked_threshold: 5, overpaid_multiplier: 2.0, include_performance_days: 7, propose_changes: true, max_proposed_bid? })`
   - **Coverage buckets**:
     - `gte_100` (`>= 100%` volume), `95_99`, `85_94`, `65_84`, `lt_65`, `zero` (`0%` forecasted traffic at current bid).
     - `parked`: active bid `> 0` and `<= parked_threshold` (default `5` currency units).
     - `overpaid`: `bid_currency > need100 * overpaid_multiplier` (default `> 2.0 × need100`).
     - `no_forecast`: `AuctionBids` empty (no search forecast available).
     - `skipped`: campaign name starts with any `skip_campaign_prefixes`.
   - Inspect `lagging_keywords` (below `target_volume` ranked by gap/7d spend), `overpaid_keywords`, and `proposed_updates` (capped at `500` items per batch, bounded by `max_proposed_bid`).
   - For single-group/keyword spot inspection, use `yandex_direct_get_bids({ campaign_ids | ad_group_ids | keyword_ids })` to see raw `need100`, `need95`, `need85`, `current_volume_pct`.
2. **Dry-Run Preview (zero writes)** — `yandex_direct_set_bids({ mode: "set", updates: proposed_updates, max_increase_factor: 3, confirm: false, account, client_login })`
   - `set_bids` compares proposed bids against live bids, flags any jump exceeding `max_increase_factor`, converts currency units to micros, and returns `expected_ack` (`I-UNDERSTAND-BIDS-LIVE:<account_or_default>:<count>:<max_bid_micros>`).
   - For automatic volume-following bids, pass `mode: "set_auto"` with `target_volume` (`5..100`), optional `increase_percent` (`0..1000`), and `max_bid` / `max_bid_micros`.
3. **Human Approval → Live Write** — re-call `yandex_direct_set_bids` with `confirm: true` and `acknowledge_live: "<expected_ack>"`.

---

## 3. Weekly Waste Cleanup («почисти запросы / площадки РСЯ / минусы»)

**Turnkey CLI:**
```bash
node skills/ohmy-seo-mcp/scripts/cleanup-waste.mjs \
  --account <acc> [--client-login <login>] [--campaigns <c1,c2>] \
  [--min-waste-cost 500] [--min-clicks 3] [--kind all|queries|placements|keywords] \
  [--format md|json|csv] [--out waste-audit.md]
```

**MCP step-by-step:**
1. **4-Bucket Spend Leakage Audit** — `yandex_direct_waste_audit({ account, client_login, date_range_type: "LAST_30_DAYS", campaign_ids?, goals?, min_waste_cost: 500, min_clicks: 3, top_n: 20 })`
   - **`search_query_candidates`**: queries with `0` conversions, `cost >= min_waste_cost`, and `clicks >= min_clicks` (negative-keyword candidates).
   - **`placement_candidates`**: RSYa (`AD_NETWORK`) sites/apps with `0` conversions and `cost >= min_waste_cost`. Check `campaign_excluded_sites_capacity` (`max_excluded_sites = 1000`, `remaining_capacity`) before adding domains.
   - **`keyword_candidates`**: active keywords spending with `0` conversions.
   - **`segment_candidates`**: device / slot / geo slices draining spend without conversions.
   - **`rarely_served_groups`**: ad groups flagged `RARELY_SERVED`.
2. **Keyword Structure & Hygiene Audit** — `yandex_direct_audit_keywords({ account, client_login, campaign_ids?, top_n: 50 })`
   - Flags duplicate phrases, cross-campaign/cross-group cannibalization, self-blocking campaign/group negative keywords, inline negative conflicts, `SUSPENDED` / `REJECTED` / `RARELY_SERVED` phrases, and autotargeting status (`---autotargeting`).
3. **Apply Cleanup Safely (Dry-Run First):**
   - **Shared Negative Keyword Sets** — `yandex_direct_negative_keyword_sets({ mode: "get" })` (read-only, ungated) → `mode: "append"` or `"add"` (`confirm: false` preview → `confirm: true`). Auto-sanitizes syntax traps (`8.5spjff` → `8.5 spjff`) and enforces the **20,000-char** shared-set limit (`DIRECT_NEGSET_MAX_CHARS`). Attach to groups with `mode: "attach"`.
   - **Campaign/Group Negatives** — `yandex_direct_negative_keywords_add({ target: { campaign_id } | { ad_group_id }, mode: "append", keywords: [...], confirm: true })` (always use `append`, never `replace`, to avoid wiping existing negatives).
   - **RSYa Excluded Sites** — `yandex_direct_excluded_sites({ mode: "get", campaign_ids })` (ungated) → `mode: "append"` (`confirm: false` preview → `confirm: true`). Normalizes domains and enforces the **1,000-site limit** per campaign across both ЕПК (`v501`) and classic (`v5`).
   - **Pause / Delete Dead Keywords** — `yandex_direct_manage_keywords({ mode: "suspend" | "delete", ids: [...], confirm: false })` → review preview → `confirm: true` (+ `acknowledge_live` for `delete`).

---

## 4. Client Weekly / Monthly Report («сделай отчёт клиенту»)

**Turnkey CLI:**
```bash
node skills/ohmy-seo-mcp/scripts/client-report.mjs \
  --account <acc> [--client-login <login>] [--counter-id <id>] \
  [--from 2026-02-01 --to 2026-02-28] [--goals <g1,g2>] \
  [--format md|json|csv] [--out client-report.md]
```

**MCP step-by-step:**
1. **Discover Goal IDs (if unknown)** — `yandex_metrika_list_goals({ counter_id, account? })`.
2. **Executive Summary & Campaign Breakdown** — `yandex_direct_analytics`:
   - `preset: "executive_summary"` — totals + daily trend + top campaigns.
   - `preset: "campaigns"` (with `goals`, `attribution_models`) — per-campaign impressions, clicks, CTR, AvgCpc, cost, conversions, CPA, revenue, `by_goal`.
   - `preset: "goals"` — goal-level conversions and revenue per campaign.
   - `preset: "slots_devices"` — search vs network / desktop vs mobile breakdown.
   - Additional available presets: `keywords`, `search_queries`, `placements`, `geo`, `demographics`, `day_of_week`, `ads`.
3. **Period Comparison Deltas** — `yandex_direct_compare_periods({ dimension: "campaign", preset_window: "last_7_vs_prev_7" | "custom", period_a, period_b, goals? })` for WoW/MoM diff columns.
4. **Post-Click Behavioral Quality (Metrika)** — `yandex_metrika_direct_report({ counter_id, date_from, date_to, slice: "campaign" | "landing_page", goal_ids? })` for `visits`, `bounceRate`, `pageDepth`, `avgVisitDurationSeconds`, and Metrika goal conversion rate.

---

## 5. Full Account Audit («проведи аудит кабинета»)

**Turnkey CLI:**
```bash
node skills/ohmy-seo-mcp/scripts/account-audit.mjs \
  --account <acc> [--client-login <login>] [--counter-id <id>] \
  [--goals <g1,g2>] [--top-n 25] [--format md|json|csv] [--out audit-dossier.md]
```

**MCP 7-stage checklist (all read-only):**
1. **Health & Budgets** — `yandex_direct_account_health({ days: 14, include_changes: true, goals? })` → payment/status issues, `TIGHT_BUDGET` (`< 5× AvgCpc` or `>= 85%` utilization), `SPEND_DROP`, `NEGATIVE_BID_MODIFIERS`.
2. **Creatives & Assets** — `yandex_direct_audit_creatives({ campaign_ids?, top_n: 50 })` → rejected/moderation ads (`StatusClarification`), missing sitelinks/callouts/images/video extensions, URL/UTM hygiene across v501 and v5 ads.
3. **Keyword Hygiene** — `yandex_direct_audit_keywords({ campaign_ids?, top_n: 50 })` → duplicates, cannibalization, self-blocking negatives, `RARELY_SERVED`, suspended/rejected phrases, autotargeting categories.
4. **Bid Coverage** — `yandex_direct_audit_bids({ target_volume: 95, include_performance_days: 7 })` → `under_target`, `parked`, `overpaid` (`> 2× need100`), `zero` coverage.
5. **Spend Leakage** — `yandex_direct_waste_audit({ date_range_type: "LAST_30_DAYS", min_waste_cost: 500, min_clicks: 3 })` → wasted search queries, RSYa placements (+ `ExcludedSites` remaining capacity out of 1,000), zero-conversion keywords/segments.
6. **Metrika Goals** — `yandex_metrika_list_goals({ counter_id })` → verify live goal IDs match campaign `PriorityGoals` / bidding strategy `goal_id`.
7. **Tracking Integrity** — `yandex_direct_metrika_reconcile({ counter_id?, date_from, date_to, goal_ids? })` → verify `visit_to_click_ratio` has no cliff (`TRACKING_CLIFF_DETECTED`) and Direct conversions align with Metrika goal reaches.

Compile findings by severity: **Critical** (`PAYMENT_OR_STATUS_ISSUE`, `TIGHT_BUDGET` `< 5× AvgCpc`, `TRACKING_CLIFF_DETECTED` / `ZERO_METRIKA_VISITS`, `REJECTED_ADS`, `SPEND_DROP >= 70%`) → **Medium** (`under_85` / `parked` bids, self-blocking negatives, cannibalization, high-waste queries/placements, missing assets, `RARELY_SERVED`) → **Hygiene** (duplicates, overpaid bids, URL/UTM gaps, non-zero negative modifiers).

---

## 6. Metrika Tracking Reconciliation («проверь Метрику / трекинг / цели»)

**MCP step-by-step:**
1. **Resolve Counter & Goals** — `find_property({ query, kind: "counter" })` (or `list_counters`) → `yandex_metrika_list_goals({ counter_id })`.
2. **Cross-Platform Reconciliation** — `yandex_direct_metrika_reconcile({ counter_id?, date_from, date_to, campaign_ids?, goal_ids?, account?, direct_account?, metrika_account?, client_login?, drop_threshold_pct: 50, min_clicks_per_day: 10 })`
   - Use `direct_account` + `metrika_account` when Direct and Metrika tokens live under different connected Yandex accounts.
   - Review `overall.visit_to_click_ratio`, `suspected_break_date`, `baseline_ratio` vs `recent_ratio`, `daily_comparison[]`, and `anomalies[]` (`ZERO_METRIKA_VISITS`, `TRACKING_CLIFF_DETECTED`).
3. **Slice Investigation** — if a drop or high bounce rate appears, drill into `yandex_metrika_direct_report`:
   - `slice: "date"` — exact day of break.
   - `slice: "landing_page"` — pinpoint broken URLs/redirects stripping `yclid` or UTM tags.
   - `slice: "campaign"` / `"device"` / `"geo"` / `"goal"` — isolate where visits or goal reaches diverged from Direct clicks/conversions.
4. **Verify Direct Campaign Counter Binding** — `yandex_direct_get_campaign_details({ ids: [...], api_version: "auto" })` to confirm `CounterIds` and `PriorityGoals` match the live Metrika counter and goals (fix via `yandex_direct_update_campaign`, never legacy `link_metrika_goals` on ЕПК).
