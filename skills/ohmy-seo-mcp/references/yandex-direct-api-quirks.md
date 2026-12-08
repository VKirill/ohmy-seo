# Yandex.Direct API quirks — verified-live gotchas (combinatorial ЕПК era)

Quirks that bite every combinatorial upload. Confirmed live against `<client_login>` cabinets (USD and RUB) in 2026. Everything here assumes the **combinatorial-only** model: ЕПК (`UNIFIED_CAMPAIGN`) + `RESPONSIVE_AD` on `/json/v501/`. Classic `TextAd`/`TextImageAd` are retired — don't build them.

## 1. Combinatorial ads only serve on search inside a ЕПК (v501)

A `RESPONSIVE_AD` (combinatorial: 1–7 `Titles`, 1–3 `Texts`) shows **on search only inside a `UNIFIED_CAMPAIGN`** created on `/json/v501/`. Posting a `ResponsiveAd` into a classic `TEXT_CAMPAIGN` is **accepted** (returns an Id) but the ad has nowhere to serve on search — the returned Id fools you. Posting to `/json/v5/ads` returns error **3500** ("use v501"). Campaign **type is immutable** — you can never convert a `TEXT_CAMPAIGN` into ЕПК; create a new one.

Create-campaign body: the `UnifiedCampaign` structure (not a `Type` field) makes it ЕПК; `DailyBudget` sits at campaign level; `Search` must be an active strategy (not `SERVING_OFF`):

```json
{"method":"add","params":{"Campaigns":[{
  "Name":"epk-...","StartDate":"2026-07-08",
  "DailyBudget":{"Amount":10000000,"Mode":"STANDARD"},
  "UnifiedCampaign":{"BiddingStrategy":{
    "Search":{"BiddingStrategyType":"HIGHEST_POSITION"},
    "Network":{"BiddingStrategyType":"SERVING_OFF"}}}}]}}
```

Reads back as `Type: "UNIFIED_CAMPAIGN"`. (Note: the code helper `buildUnifiedPerformanceCampaignPayload` uses the WRONG names `UnifiedPerformanceCampaign`/`UNIFIED_PERFORMANCE_CAMPAIGN` — the API wants `UnifiedCampaign`/`UNIFIED_CAMPAIGN`.)

## 2. `Type` is forbidden in `AdGroups.add` on v501

Sending `Type: "UNIFIED_AD_GROUP"` (or any `Type`) in the group body returns error **8000** «Элемент массива AdGroups содержит неизвестный параметр Type». The group inherits its type from the ЕПК campaign — omit `Type` entirely. `RegionIds` is still required (see #4).

```json
{"method":"add","params":{"AdGroups":[{"Name":"cluster","CampaignId":<id>,"RegionIds":[1]}]}}
```

## 3. Ad Ids exceed 2^53 — never round-trip them through a JS Number

Combinatorial **ad** Ids look like `1914841739704982433` — larger than `Number.MAX_SAFE_INTEGER`. `JSON.parse` / `response.json()` silently rounds them (`…2433` → `…2500`), so a later `delete`/`moderate`/`update` by that Id returns **8800** «Объект не найден» (or hits the wrong object).

**MCP:** `ad_id` / `ad_ids` are Zod **strings of digits**. Gateway `parseJsonSafe` quotes unsafe integers before parse; already-rounded numbers are rejected. `list_ads` / `update_ad` / `moderate_ads` / change-history keep the exact digits and send `Id` as a string.

If you script the raw API: read as **raw text**, extract digits, send them **quoted**:

```js
const body = await resp.text();                  // NOT resp.json()
const adId = (body.match(/"Id":(\d+)/) || [])[1]; // exact digits as string
// update/delete: "Id":"<adId>"  — never a JSON number
```

Campaign Ids (~9-digit) and group Ids (~10-digit) are under 2^53 and safe as numbers; only ad Ids need this.

## 4. RegionIds lives on AdGroup, not Campaign

The API ignores `RegionIds` on `Campaigns.add/update` and **requires** it on `AdGroups.add`. Use `buildAdGroupPayload({ region_ids: [...] })`. Standard IDs: `1` Московская область, `213` Москва, `2` СПб, `10174` Ленинградская обл., `0`/empty вся Россия (avoid unless asked).

## 5. Money is micros and currency-aware — never hardcode RUB

All amounts are integer **micros** (value × 1 000 000), same multiplier for every currency. The account currency is fixed (e.g. **USD**; read via `Clients.get` → `Currency`). Minimums come from `Dictionaries.get {Currencies}` — do not hardcode a ruble floor. Verified USD floors: `MinimumDailyBudget` 10000000 ($10/day), `MinimumBid` 10000 ($0.01), `MinimumWeeklySpendLimit` 10000000 ($10/wk), `MinimumAverageCPC` 30000 ($0.03), `MaximumBid` 700000000 ($700). `DailyBudget` at campaign level needs no `Currency` sub-field (follows the account). (Code helper `buildUnifiedPerformanceCampaignPayload` hardcodes `Currency:"RUB"` — a bug for USD accounts.)

## 6. Text >81 chars fails the whole ad (error 5001)

Each `Texts[]` entry must be ≤81 chars (each word ≤23); each `Titles[]` entry ≤56 (each word ≤22). An over-length text returns **5001** «Превышена допустимая длина ... поле Text не должно превышать 81 символ» and the ad is rejected. Validate every title/text with a separate QA script **before** the upload — this is the single most common silent killer (it looked like "462 ads failed" in one run that was really all length overflows).

## 7. Combinatorial ad cap: max 3 non-archived ads per group

One `RESPONSIVE_AD` already holds the **whole** pool (up to 7 titles × 3 texts — Yandex assembles the combinations internally). So one combinatorial ad per group is normal. The group limit is **3 non-archived `RESPONSIVE_AD`** (10 including archived); a 4th returns error **7001** «Достигнуто максимальное количество комбинаторных объявлений в группе - 3». Use 2–3 only for genuinely different creative concepts — **do not** explode a 7×3 pool into 21 separate ads (that's the retired single-title model and it trips this cap immediately).

## 8. `Ads.get` FieldNames enum is restricted — `Title`/`Text` are not valid

`Ads.get` `FieldNames` accepts only: `AdCategories, AgeLabel, AdGroupId, CampaignId, Id, State, Status, StatusClarification, Type, Subtype`. `Title`/`Text` there → error **8000**. To read creative text use the `ResponsiveAdFieldNames` sub-selector (e.g. `["Titles","Texts","Href","AdImageHashes"]`), not the top-level `FieldNames`. For per-group dedup, compare the desired pool against existing ads (or a local record) rather than expecting title/text in the flat field list.

## 9. `AcceptResult` is undefined on successful responses

Successful `AdGroups.add`/`Ads.add` returns `{"AddResults":[{"Id":…,"Errors":[]}]}` — no `AcceptResult` (it only appears when moderation is triggered, which we don't). Don't `JSON.stringify(accept).slice(...)` — it crashes with `Cannot read properties of undefined`. Print `Id` and `Errors.length` only, and always read **per-ad** `AddResults[].Errors` (a "0 added" run hides its real reason there — 5001/7001/etc — not in the top-level `error`).

## 10. `/clients` is unreliable for agency accounts

`<account>` returns `{"Clients":[]}` even though it manages `<client_login>`, etc. Don't trust `/clients` to enumerate cabinets — pass the `Client-Login` header explicitly and trust the human-provided `client_login`. (`Clients.get` IS reliable for reading the current cabinet's `Currency` once you pass its `Client-Login`.)

## 11. Duplicate group/campaign names are allowed (idempotency gotcha)

Yandex does **not** enforce unique names. Retrying a non-idempotent upload creates 3–5 duplicate campaigns / groups. Always compare by **`Id`**, pulled once from a `get`, never by `Name`. Clean duplicates via `*.delete` (mutating — needs the flag) before adding new ones.

## 12. `Keywords.add` is for targeting, not minus-words

Plain `Keywords.add` adds **targeting** keywords. For negative keywords use the MCP tool `yandex_direct_negative_keywords_add({ target: { ad_group_id: gid }, keywords: [...], mode: "append", confirm: true })` — it calls `AdGroups.update` with `NegativeKeywords.Items` (or `Campaigns.update` for `{ campaign_id: cid }`).

## 13. `account-resolver` scope resolution and multi-account selection

If multiple accounts are connected and none is marked as default, or if scopes were registered without `direct:api`, `account-resolver` reports that the account lacks the required scope or prompts to specify one. Pass the explicit `account` label to the tool (and `client_login` for agency sub-cabinets). Or invoke the raw gateway `yandex_direct_api({ account: "<account_label>", client_login: "...", endpoint: "...", params: { ... } })`.

## 14. Reports/date ranges use the cabinet timezone

Reports `DateFrom`/`DateTo` are interpreted in the cabinet TZ (Europe/Moscow for RU cabinets). Pre-compute dates with `TZ=Europe/Moscow date +%F` for "yesterday".

## 15. `runDirectModerateAds` needs TWO flags + a per-call ack string

Moderation (`direct-moderate-ads.js`) gates on: (1) `OHMY_SEO_ALLOW_LIVE_MUTATIONS=true`, (2) `YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true` (separate, platform-isolated), (3) `acknowledge_live` equal exactly to `I-UNDERSTAND-MODERATE-LIVE:<account_label>:<campaign_id>` (the tool echoes the expected string in its error). Export both flags in the same shell that runs the script. Moderation only submits DRAFT/NEW ads to review — it does **not** flip campaign ON/OFF. Returns `{"moderated":N,"total_candidates":M,"errors":[...]}`.

```bash
OHMY_SEO_ALLOW_LIVE_MUTATIONS=true YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true \
node -e "import('./packages/yandex-seo/dist/tools/direct-moderate-ads.js').then(async ({runDirectModerateAds})=>{
  const r = await runDirectModerateAds({ campaign_ids:[CID], confirm:true,
    acknowledge_live:'I-UNDERSTAND-MODERATE-LIVE:<account>:'+CID, account:'<account>', client_login:'<client_login>' });
  console.log(JSON.stringify(r,null,2)); });"
```

## 16. BidModifiers on ЕПК: only device + video; `add` returns `Ids` (array); no `toggle`

`/json/v5/bidmodifiers` (v501 works too). On a `UNIFIED_CAMPAIGN` the API accepts **only** `MobileAdjustment`, `DesktopAdjustment`, `DesktopOnlyAdjustment` (mutually exclusive with `Desktop` → error 6000), and `VideoAdjustment`. Demographics/regional/retargeting belong to classic campaign types and still 8000 on ЕПК — but on **add** their field names are **plural arrays**: `DemographicsAdjustments`, `RegionalAdjustments`, `RetargetingAdjustments` (singular `DemographicsAdjustment` is unknown parameter). `get` still uses `DemographicsAdjustmentFieldNames`. Method quirks: `add` returns `AddResults[].Ids` (an **array**, unlike Campaigns/Ads which return `Id`); there is **no `toggle` method and no `Enabled` field** (method `toggle` → error 55) — change a coefficient with `set`; `get` requires `SelectionCriteria.Levels` (`["CAMPAIGN","AD_GROUP"]`) and per-type `<Type>AdjustmentFieldNames`, and its base `FieldNames` accept only `Id, CampaignId, AdGroupId, Level, Type`. `BidModifier` is a percent coefficient (100 = no change). Tool: `runDirectSetBidModifiers({ mode:"add"|"set"|"delete"|"get", … })`.

## 17. `Campaigns.update` on ЕПК: field placement is split (top level vs `UnifiedCampaign`)

On `Campaigns.update` (v501) some fields sit at the **campaign top level** and some **inside `UnifiedCampaign`** — put them in the wrong place and you get 8000 «unknown parameter». Verified live:
- **Top level:** `Name`, `DailyBudget`, `ExcludedSites:{Items}`, `NegativeKeywords:{Items}`, `Notification:{EmailSettings:{…}}` (email is `EmailSettings`, **not** `Notification.Email` → 8000), `TimeTargeting`.
- **Inside `UnifiedCampaign`:** `BiddingStrategy`, `AttributionModel`, `TrackingParams`, `Settings:[{Option,Value}]`, `CounterIds:{Items}`, `PriorityGoals:{Items}`.
- `AttributionModel` takes **short codes only**: `LC, LSC, FC, LYDC, LSCCD, FCCD, LYDCCD, AUTO` (long names → 8000 listing the valid enum).
- **ExtendedGeoTargeting** = the `UnifiedCampaign.Settings` options `ENABLE_AREA_OF_INTEREST_TARGETING` / `ENABLE_CURRENT_AREA_TARGETING` / `ENABLE_REGULAR_AREA_TARGETING`. Full valid ЕПК `Settings.Option` enum: `ADD_METRICA_TAG, ADD_TO_FAVORITES, ENABLE_AREA_OF_INTEREST_TARGETING, ENABLE_CURRENT_AREA_TARGETING, ENABLE_REGULAR_AREA_TARGETING, ENABLE_SITE_MONITORING, REQUIRE_SERVICING, ENABLE_COMPANY_INFO, CAMPAIGN_EXACT_PHRASE_MATCHING_ENABLED, ALTERNATIVE_TEXTS_ENABLED`.
Tool `runDirectUpdateCampaign` routes each field for you; use `raw_fields` / `raw_unified_fields` for anything unsurfaced.

## 18. Frequency capping is NOT settable via the API for ЕПК

Every candidate — `FrequencyCap`, `NetworkFrequencyCap`, at campaign level or inside `UnifiedCampaign` — is rejected as 8000 «unknown parameter». Частота показов can only be set in the UI for ЕПК. Do not promise it via the API.

## 19. `Ads.update` needs a STRING Id; edits can re-trigger moderation

Editing a `RESPONSIVE_AD` via `Ads.update` (v501) hits the same big-int trap as #3: pass `Id` as a **string** or you get 8800 «Ad not found». `runDirectUpdateAd` always stringifies `ad_id`. Only the `ResponsiveAd` sub-fields you pass are changed; changing creative (titles/texts/href/images/video) can send the ad back to moderation. Carousel is not an update field — see §23. `Notification.EmailSettings.SendWarnings` may return warning 10165 «Parameter will not be applied» depending on account config — benign, the rest of the update still applies (the tool surfaces `warnings[]`).

**`VideoExtensionIds` on update is `{Items:[CreativeId,…]}`**, not a bare array. Live error 8000: «Ads.ResponsiveAd.VideoExtensionIds cannot contain an array». `create_ad_unified` (Ads.add) still sends a bare array of 1–6 CreativeIds. IDs are **VideoExtension CreativeIds** from `yandex_direct_upload_video` / Creatives.add — not AdVideos hex ids.

## 20. Товарные фиды — `Feeds.get` needs Ids OR no SelectionCriteria; `Status` = moderation

`/json/v5/feeds` runs the product-feed service (add/get/update/delete). Quirk: `Feeds.get` with an **empty** `SelectionCriteria: {}` errors 8000 «Omitted required parameter Ids». To **list all** feeds, OMIT `SelectionCriteria` entirely; to fetch specific ones, pass `SelectionCriteria: { Ids: [...] }`. Valid `FieldNames`: `Id, Name, BusinessType, SourceType, FilterSchema, UpdatedAt, CampaignIds, NumberOfItems, NumberOfListings, Status, TitleAndTextSources, Fields` — the **`Status`** field is the feed processing/moderation state (e.g. `NEW`). `Feeds.add` shape: `{ Name, BusinessType, SourceType:"URL", UrlFeed:{Url,…} }` or `SourceType:"FILE", FileFeed:{Filename,Data(base64)}`. The API normalises an unrecognised `BusinessType` to `OTHER`. Tool: `runDirectFeeds({ mode:"add"|"get"|"update"|"delete", … })`. «Мастер кампаний» has no dedicated API create type; `SmartCampaign` / `CpmBannerCampaign` containers ARE accepted (need a valid Search+Network strategy), `DynamicTextCampaign` returns 3500 «creation not supported».

## 21. `PriorityGoals` on UPDATE require `Operation:"SET"` (create must NOT send it)

CounterIds + Metrika goals + conversion value work on ЕПК: `UnifiedCampaign.CounterIds:{Items}` and `UnifiedCampaign.PriorityGoals:{Items:[{GoalId, Value}]}` (Value = ценность/стоимость конверсии in account-currency micros). Asymmetry: on **create** the PriorityGoals items take NO `Operation`; on **update** each item MUST carry `Operation:"SET"` — `ADD`/`REMOVE` return 3500 «only the SET operation is supported» and omitting it returns 8000 «Operation omitted». For conversion-cost bidding, `PAY_FOR_CONVERSION{Cpa,GoalId}` and `AVERAGE_CPA{AverageCpa,GoalId}` are structurally accepted (they reach «goal not found» with a fake goal — i.e. valid shape). The `create_campaign`/`update_campaign` tools expose `priority_goals:[{goal_id, value?}]` and handle the Operation asymmetry for you; the goal must exist in a linked counter.

## 22. ЕПК bidding strategies — the strategy lives on ONE side; Search+Network compat is strict

Full ЕПК Search `BiddingStrategyType` enum (live): `AVERAGE_CPC, AVERAGE_CPA, PAY_FOR_CONVERSION, WB_MAXIMUM_CONVERSION_RATE, HIGHEST_POSITION, SERVING_OFF, WB_MAXIMUM_CLICKS, AVERAGE_CRR, PAY_FOR_CONVERSION_CRR, MAX_PROFIT, PAY_FOR_CONVERSION_MAX_PROFIT, AVERAGE_CPA_MULTIPLE_GOALS, PAY_FOR_CONVERSION_MULTIPLE_GOALS`. **There is no `AVERAGE_ROI`** on ЕПК — use the CRR (доля рекламных расходов) strategies instead. Compatibility rules (verified live):
- The strategy sits on **one** side (Search OR Network); the other side is `SERVING_OFF` (single placement) or `NETWORK_DEFAULT` (both — networks follow Search). Putting two different auto strategies on both sides → 4000 «These strategies are not compatible». Putting the SAME auto strategy on both sides is ALSO «not compatible».
- `HIGHEST_POSITION` (manual) pairs **only** with Network `SERVING_OFF` (`HIGHEST_POSITION` + `NETWORK_DEFAULT` → «not compatible»). `MAXIMUM_COVERAGE` is not a valid Network type here (`NETWORK_DEFAULT` is).
- Conversion strategies (`AVERAGE_CPA`, `WB_MAXIMUM_CONVERSION_RATE`, `PAY_FOR_CONVERSION`, `*_CRR`) require a real Metrika `GoalId` — a fake one yields 4000 «goal not found», which confirms the STRUCTURE is valid.
- Settings-struct keys: `WB_MAXIMUM_CLICKS→WbMaximumClicks{WeeklySpendLimit,BidCeiling?}`, `AVERAGE_CPC→AverageCpc{AverageCpc,WeeklySpendLimit?}`, `WB_MAXIMUM_CONVERSION_RATE→WbMaximumConversionRate{WeeklySpendLimit,GoalId?,BidCeiling?}`, `AVERAGE_CPA→AverageCpa{AverageCpa,GoalId,WeeklySpendLimit?,BidCeiling?}`, `PAY_FOR_CONVERSION→PayForConversion{Cpa,GoalId}`.
- **Daily budget is meaningful only for manual** — an auto strategy with `DailyBudget` warns 10162 «Дневной бюджет имеет смысл только для ручных стратегий»; auto strategies use `WeeklySpendLimit`.

The `create_campaign`/`update_campaign` tools (and bundle `epk_settings`) expose a typed `strategy` param — `{ type: manual|max_clicks|avg_cpc|max_conversions|avg_cpa|pay_for_conversion|avg_crr|pay_for_conversion_crr|serving_off, placement: search|network|both, weekly_budget_micros?, bid_ceiling_micros?, goal_id?, avg_cpc_micros?, avg_cpa_micros?, cpa_micros?, crr? }` — and `buildEpkBiddingStrategy` maps it to a live-compatible `{ Search, Network }`, so you never hand-assemble the pair (the raw `bidding_strategy` escape hatch still exists).

## 23. RSYa carousel is **not** in the public JSON API

UI «Карусель»: 2–10 slides, ≥450×450, ≤10 MB, ЕПК combinatorial ads, shown in РСЯ Smart Design. Official `ResponsiveAdAdd` / `ResponsiveAdUpdate` have **no `Carousel` field**. Live `Ads.add` returns «not supported»; `Ads.update` returns 8000 «Unknown parameter: Carousel». `Ads.get` returns combinatorial `AdImages.Items[].ImageHash` (1–5), not carousel order.

MCP: `carousel_image_hashes` on `create_ad_unified` / `update_ad` is **rejected** with `CAROUSEL_UI_ONLY` — do not send it. Add slides in the Direct UI or bulk ad actions. `image_hashes` (1–5) still maps to `AdImageHashes`.

## 24. Video extensions: AdVideos → Creatives → VideoExtensionIds

Three live-verified steps (v5 upload/creatives, v501 ads):

1. `POST /json/v5/advideos` add `{AdVideos:[{Url}|{VideoData,Name}]}` → hex `video_id` (queued, Status `NEW`/`CONVERTING`/`READY`/`ERROR` via AdVideos.get).
2. Wait `READY`, then `POST /json/v5/creatives` add `{Creatives:[{VideoExtensionCreative:{VideoId}}]}` → numeric `creative_id`. Retry if the video is still processing.
3. Attach 1–6 CreativeIds to the ad: Ads.add `VideoExtensionIds:[…]`; Ads.update `VideoExtensionIds:{Items:[…]}`.

Tool: `yandex_direct_upload_video` (url / file_path / base64, or `video_id` to finish). Do **not** put AdVideos ids into `video_extension_ids`. Spec: MP4/WebM/MOV/AVI, 5–60 s, ≥360p, ≤100 MB.

## 25. Места показа на поиске (PlacementTypes) — живут внутри BiddingStrategy.Search

В интерфейсе Директа блок «Места показа» для ЕПК позволяет разделять показы:
- «Поисковая выдача» (`SearchResults`)
- «Товарная галерея» (`ProductGallery`)
- «Динамические места» (`DynamicPlaces`)
- «Яндекс Карты» (`Maps`)
- «Список организаций в поисковой выдаче» (`SearchOrganizationList`)

В Direct API v501:
- `PlacementTypes` **не является** отдельным полем `UnifiedCampaign` (попытка передать его на верхнем уровне даёт 8000 «unknown parameter»).
- Поле живёт строго внутри **`UnifiedCampaign.BiddingStrategy.Search.PlacementTypes`** со значениями `"YES"` / `"NO"`.
- В `Campaigns.get` для выборки этих полей **обязательно** передавать специальный параметр:
  `UnifiedCampaignSearchStrategyPlacementTypesFieldNames: ["SearchResults", "ProductGallery", "DynamicPlaces", "Maps", "SearchOrganizationList"]`.
- В `Campaigns.update` при обновлении необходимо сохранять текущие параметры поисковой автостратегии и передавать обновлённый `PlacementTypes`.
- Нельзя отключить все места показа одновременно (хотя бы одно должно быть `"YES"`).
- Инструменты: `yandex_direct_set_placements` (action: "get" / "set"), `yandex_direct_get_campaign_details` (автоматически включает PlacementTypes), `yandex_direct_update_campaign` (параметр `search_placements`).

## 26. `link_metrika_goals` vs `update_campaign` на ЕПК — привязка счетчиков и целей

Утилита `yandex_direct_link_metrika_goals` была написана для классических `TEXT_CAMPAIGN` на эндпоинте `/json/v5/campaigns`. Она оборачивает параметры в `TextCampaign` и использует устаревшие стратегии (`WB_DAILY_BUDGET`, `AVERAGE_ROI`), которых нет в ЕПК.
- **Попытка вызвать `yandex_direct_link_metrika_goals` на ЕПК-кампании** возвращает ошибку 8000 или обновляет не те поля.
- **Для ЕПК (`UNIFIED_CAMPAIGN`) правильный инструмент — `yandex_direct_update_campaign`**:
  - `counter_ids: [12345678]` — передаёт `UnifiedCampaign.CounterIds.Items`.
  - `priority_goals: [{ goal_id: 111, value: 5000000 }]` — передаёт `UnifiedCampaign.PriorityGoals.Items` с обязательным в v501 полем `Operation: "SET"`.
  - При необходимости оптимизации конверсионной автостратегии (`max_conversions`, `avg_cpa`, `pay_for_conversion`) — указывать `goal_id` прямо в блоке `strategy: { ... }`.

## 27. Автотаргетинг на группах ЕПК — служебная фраза `---autotargeting`

В Yandex Direct автотаргетинг группы объявлений представлен не как отдельный эндпоинт, а как служебная ключевая фраза со специальным значением `---autotargeting` в сервисе `Keywords`.
- При создании группы объявлений в ЕПК автотаргетинг создаётся автоматически.
- Для обновления категорий автотаргетинга используется метод `Keywords.update` (инструмент `yandex_direct_update_adgroup_autotargeting`).
- **Категории API:** `EXACT` (целевые запросы), `ALTERNATIVE` (альтернативные), `COMPETITOR` (запросы с упоминанием конкурентов), `BROADER` (сопутствующие / широкие запросы), `ACCESSORY` (запросы с упоминанием аксессуаров).
- **Устаревшие имена:** имя `TARGET_QUERIES` не имеет аналога среди категорий фраз и отбрасывается; `BROAD_MATCH` транслируется в `BROADER`; `EXACT_MENTION` транслируется в `EXACT`.
- **Ошибка 5005:** «Запрещено выключать все категории в автотаргетинге». Хотя бы одна категория должна оставаться `"YES"`. Категория `EXACT` охраняется от случайного отключения.

## Reports: transient failures and `ok: false`

`yandex_direct_get_search_terms`, `yandex_direct_get_stats` and `/json/v5/reports` via `yandex_direct_api` retry HTTP 500/502/503/504, network errors and Direct codes 52, 1000, 9000 (2→4→8→16 s or `retryIn`, within 90 s). A failed report returns `isError: true` with `status`, `error_code` and Direct's `error` body — never treat `ok: false` as an empty report.

Direct lets one report be requested **at most once per 10 s**; polling sooner returns **56** «Данный метод можно запрашивать не чаще чем 1 раз в 10 секунд». The tools wait `retryIn` from 201/202 but never less than 10 s, and treat 56 as "too early": they wait and request the **same `ReportName`** again. A new name queues a new report and hits 56 again — so never retry with a fresh name.

If the report is still building after 90 s, the tools return `ok: false, pending: true, report_name, retry_after_ms` (no `isError`, no rows). Repeat the same call with that `report_name` (`ReportName` for `yandex_direct_api`) **and the same parameters** after `retry_after_ms`: Direct keeps building the report under that name and returns it when ready. A fresh name starts a new build from zero, so a slow report never finishes when every retry renames it; the same name with other parameters is not rejected — Direct builds a different report under it — so keep one name per set of parameters. `yandex_direct_get_search_terms` accepts an optional `report_name`; without it the name is derived from the request (params + Moscow day, + hour for `TODAY`), so a plain repeat also picks up the same report.

## Timeouts: `{ error: "timeout", retryable: true }`

Direct sometimes takes more than 30 s to answer a heavy read, most often `keywordbids get` with `AuctionBids` at the top of the hour, when many bid managers run at once. Every Direct request in `yandex_direct_api` and the dedicated Direct tools waits up to **50 s** (`DIRECT_HTTP_TIMEOUT_MS`). A read (`method: get`, `check*`, `hasSearchVolume`, `deduplicate`, or HTTP GET) that times out or loses the connection is sent once more after 2 s. If that fails too, the tool returns `isError: true` with JSON `{ ok: false, error: "timeout" | "network", retryable: true, timeout_ms, attempts, message }`; repeat the call a minute later. A write (`add`, `update`, `set`, `setAuto`, …) is never resent: after a timeout, read the object back to see whether the change was applied. Before v0.12.2 this surfaced as `Unexpected error: AbortError: This operation was aborted` after 30 s.

## Errors in HTTP 200 bodies and blocked logins

Direct answers request-level failures with **HTTP 200** and a top-level `{ "error": { error_code, error_string, error_detail } }`. All Direct tools, `yandex_direct_api` included, return these as `ok: false` with the body in `body`, and never cache them. Treat `ok: true` as success only.

Error **3000** («No access to API», e.g. "The user's account is blocked») and **513** (login not connected to Direct) concern the login, not the request. After either one OhMySEO stops sending requests for that login, meaning the account or `account + client_login` pair (an agency's other sub-clients are not affected), for **6 hours**. Calls return `ok: false, status: 403, body: { skipped: true, error, blocked_since, recheck_after }` without reaching Direct. `list_accounts` shows these logins under `direct_access_denied`. Once access is fixed in the cabinet, call `yandex_direct_api` with `force_refresh: true` to check again right away; the first successful answer lifts the block.

Agency accounts (`treby.treby`, `agency.vechkasov`, `kirill.vech-e`, `kirill.vech-e2` …) get **8000** «Specify the user's login in the HTTP Client-Login header» without `client_login`. Every Direct tool accepts `client_login`; list the sub-clients with `yandex_direct_list_clients` (uses `AgencyClients.get` with automatic fallback to `Clients.get`), or via `yandex_direct_api` `POST /json/v5/agencyclients` (`method: "get"`, `FieldNames: ["Login","ClientInfo"]`).

## 28. `DailyBudget` deprecation on manual strategies (warning `10179` → `WeeklySpendLimit`)

Yandex Direct deprecated `DailyBudget` at the campaign top level and returns warning **10179** when setting `DailyBudget` — even on manual strategies (`HIGHEST_POSITION` → `BiddingStrategy.Search.HighestPosition.WeeklySpendLimit` / `MANUAL_CPM` → `ManualCpm.WeeklySpendLimit`).
- **Rule:** Prefer weekly budgets (`WeeklySpendLimit`) over `DailyBudget` across both auto and manual strategies.
- **Gotcha on `Campaigns.update`:** Passing `WeeklySpendLimit` inside `BiddingStrategy` requires preserving the rest of the campaign's existing `Search` / `Network` strategy settings and `PlacementTypes` (`SearchResults`, `ProductGallery`, `DynamicPlaces`, `Maps`, `SearchOrganizationList`), otherwise Direct overwrites or rejects the strategy.
- **MCP:** `yandex_direct_update_budgets` accepts `updates: [{ campaign_id, weekly_budget | weekly_budget_micros }]` (or shared `weekly_budget_micros`), reads the current campaign (`v501`/`v5`) with `PlacementTypes`, injects `WeeklySpendLimit` into the active strategy side(s) without clobbering settings, validates currency floors via `Clients.get` + `Dictionaries.get{Currencies}`, and warns when legacy `daily_budget*` is used.

## 29. 10-campaign `SelectionCriteria.CampaignIds` cap (error `4001`) & `LimitedBy` pagination

Direct `*.get` services (`AdGroups.get`, `Ads.get`, `Keywords.get`, `KeywordBids.get`, `Bids.get`) cap `SelectionCriteria` array sizes:
- `CampaignIds`: **max 10** per request (sending 11+ returns error **4001** «Превышено ограничение на количество элементов в массиве CampaignIds»)
- `AdGroupIds`: **max 1,000** per request
- `Ids` / `KeywordIds`: **max 10,000** per request (also the max `Page.Limit`; further rows arrive via `result.LimitedBy` → `Page.Offset`)

**MCP:** `fetchDirectPaginated` (`packages/yandex-seo/src/lib/direct-batch.ts`) automatically chunks `CampaignIds` in batches of 10, `AdGroupIds` in batches of 1,000, and `Ids` in batches of 10,000, and loops `LimitedBy` pagination until `maxTotal`. Both `yandex_direct_list_adgroups`, `yandex_direct_list_ads`, `yandex_direct_list_keywords`, `yandex_direct_get_bids`, and all audit tools inherit this automatically.

## 30. Dot-before-letter negative-keyword syntax quirk (`8.5spjff` / `832.4х5000`)

Real search queries often contain model numbers or dimensions where a decimal number is glued directly to letters (e.g. `8.5spjff`, `832.4х5000`, `foo.bar`, `.ru`). Direct rejects a dot immediately before a letter in `NegativeKeywords` / `NegativeKeywordSharedSets` as invalid syntax (and enforces **max 7 words**, **max 35 chars per word**, **max 4,096 chars per phrase**, and **20,000 chars total per shared set**).
- **MCP:** `sanitizeNegativeKeyword` (`packages/yandex-seo/src/lib/direct-batch.ts`) splits decimal-letter joins (`8.5spjff` → `8.5 spjff`, `832.4х5000` → `832.4 х5000`), strips dots not strictly between two digits (`foo.bar` → `foo bar`), preserves valid Direct operators (`-`, `!`, `+`, `""`, `[]`), and reports any length/word/delimiter violations before calling `NegativeKeywordSharedSets.add/update` in `yandex_direct_negative_keyword_sets`.

## 31. Reports v5 `Goals` + `AttributionModels` and goal-suffixed TSV columns

When passing `Goals: [goalId1, ...]` (and optional `AttributionModels: ["LSC", "FC", ...]`) in a `/json/v5/reports` request alongside `Conversions` / `Revenue`, Direct does **not** return bare `Conversions` / `Revenue` columns for those goals — instead it emits goal-suffixed TSV columns:
- `Conversions_<goalId>_<model>` (e.g. `Conversions_123456_LSC`) and `Revenue_<goalId>_<model>` (in micros, or `Conversions_<goalId>` / `Revenue_<goalId>` when no attribution model suffix is present).
- Missing values arrive as `"--"` in TSV.
- **MCP:** `runDirectReport` + `parseGoalMetrics` (`packages/yandex-seo/src/lib/direct-reports.ts`) and `yandex_direct_get_stats`, `yandex_direct_get_search_terms`, `yandex_direct_analytics`, `yandex_direct_compare_periods`, and `yandex_direct_waste_audit` accept `goals` and `attribution_models`, parse both suffixed and base columns into `conversions`, `revenue`, and `by_goal[goalId]`, and convert micros to currency units.

## 32. `ExcludedSites` 1,000-site cap per campaign

Yandex Direct limits `ExcludedSites` (площадки-исключения РСЯ) to **1,000 entries per campaign**. Because `Campaigns.update` replaces the entire `ExcludedSites.Items` array on write, naive callers risk wiping existing exclusions or failing at >1,000 sites.
- **MCP:** `yandex_direct_excluded_sites` supports `mode: "get" | "append" | "remove" | "replace"`, works across both ЕПК (`/json/v501/campaigns`) and classic (`/json/v5/campaigns`) campaigns, normalizes domains (trimmed + lowercased), enforces the 1,000-site cap per campaign, and previews before/after counts & `remaining_capacity` when `confirm: false`. `yandex_direct_waste_audit` also reports `campaign_excluded_sites_capacity` per campaign.

## 33. Cloud dual-mode `mode: "get"` and dry-run preview exemptions

On the hosted Streamable HTTP gateway (`hosting/apps/gateway/src/tool-policy.ts`), mutating tools require `confirm: true`. Two explicit read-safe exemptions avoid blocking read-only inspection or dry-run previews over hosted MCP:
- **`DUAL_MODE_GET_TOOLS` (`mode: "get"`):** `yandex_direct_set_bid_modifiers`, `yandex_direct_negative_keywords_add`, `yandex_direct_feeds`, `yandex_direct_negative_keyword_sets`, `yandex_direct_excluded_sites`.
- **`yandex_direct_set_placements`:** `action: "get"` (or omitting `action` and all 5 placement boolean flags).
- **`PREVIEW_SAFE_WRITE_TOOLS` (`confirm: false` or `confirm` omitted):** `yandex_direct_update_budgets`, `yandex_direct_set_bids`, `yandex_direct_manage_keywords`, `yandex_direct_negative_keyword_sets`, `yandex_direct_excluded_sites` — allowed through the gateway for dry-run preview only (matching `gtm_rollback`); live mutations still require `confirm: true` (plus `acknowledge_live` where required by the tool), and malformed non-boolean `confirm` values are rejected.

All read-only tools in `READ_TOOLS` (including the 11 `direct-analytics` tools and 3 `metrika-read` tools) are always ungated.
