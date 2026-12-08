#!/usr/bin/env node
import { config as dotenvConfig } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
dotenvConfig({ path: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env") });

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getMasterKey } from "@ohmy-seo/mcp-core/crypto";
import { registerOauth } from "./registry/oauth.js";
import { registerInventory } from "./registry/inventory.js";
import { registerCache } from "./registry/cache.js";
import { registerGateways } from "./registry/gateways.js";
import { registerDirectRead } from "./registry/direct-read.js";
import { registerDirectReadExtra } from "./registry/direct-read-extra.js";
import { registerDirectAnalytics } from "./registry/direct-analytics.js";
import { registerDirectWrite } from "./registry/direct-write.js";
import { registerDirectOps } from "./registry/direct-ops.js";
import { registerDirectBundle } from "./registry/direct-bundle.js";
import { registerMetrikaRead } from "./registry/metrika-read.js";

const server = new McpServer(
  { name: "mcp-yandex-seo", version: "0.8.0" },
  {
    instructions:
      "You have access to mcp-yandex-seo: 60+ tools for Russian SEO/PPC analytics and Yandex API automation (Direct, Metrika, Webmaster, OAuth). " +
      "ALWAYS prefer high-level analyst, diagnostic, audit, and reconciliation tools before falling back to raw yandex_direct_api / yandex_metrika_api or ad-hoc scripts: " +
      "yandex_direct_account_health (first-step cabinet snapshot + alerts), " +
      "yandex_direct_analytics (11 presets: campaigns, keywords, search_queries, goals, slots_devices, placements, geo, demographics, day_of_week, ads, executive_summary), " +
      "yandex_direct_compare_periods (period-over-period deltas across any dimension), " +
      "yandex_direct_waste_audit (4-bucket spend leakage & negative-keyword/placement candidates), " +
      "yandex_direct_audit_bids & yandex_direct_get_bids (AuctionBids traffic-volume coverage audit & live tiers), " +
      "yandex_direct_audit_keywords (duplicates, cannibalization, self-blocking negatives, RARELY_SERVED), " +
      "yandex_direct_audit_creatives (moderation, asset completeness, URL/UTM hygiene), " +
      "yandex_metrika_list_goals & yandex_metrika_direct_report (Metrika goals + behavioral/conversion slices for Direct traffic), " +
      "yandex_direct_metrika_reconcile (cross-platform Direct vs Metrika clicks/visits/conversions cliff detection). " +
      "Reference & operator tools: yandex_direct_list_clients (discover client_login), yandex_direct_dictionaries (GeoRegions, Currencies, Sitelinks, AdExtensions), " +
      "yandex_direct_list_retargeting, yandex_direct_set_bids, yandex_direct_manage_keywords, yandex_direct_negative_keyword_sets, yandex_direct_excluded_sites. " +
      "Yandex Direct is combinatorial-ЕПК-only: create/point-edit campaigns, groups and combinatorial RESPONSIVE_AD; typed bidding strategies (manual + auto conversion); bid adjustments (корректировки); negative keywords; excluded sites; product feeds; Metrika counter + goals + conversion value. Mutating tools default to dry-run preview where supported and require confirm: true + OHMY_SEO_ALLOW_LIVE_MUTATIONS=true + YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS=true (plus acknowledge_live on destructive/high-impact ops). See the ohmy-seo-mcp skill for the full playbook. " +
      "Generic API gateways (only when no typed tool covers the endpoint): " +
      "yandex_metrika_api — any Yandex Metrika endpoint; see skill yandex-metrica (cookbook.md). " +
      "yandex_webmaster_api — any Yandex Webmaster endpoint; see skill yandex-webmaster (cookbook.md). " +
      "yandex_direct_api — any Yandex Direct v5 endpoint (Bearer auth, optional client_login); see skill yandex-direct (cookbook.md). " +
      "Campaign settings that list_campaigns does not return (bidding strategy, Metrika counters, PriorityGoals, attribution model) are available via yandex_direct_get_campaign_details. " +
      "Inventory tools: list_sites, list_counters, find_property, refresh_inventory. " +
      "OAuth management: list_oauth_apps, register_oauth_app, delete_oauth_app, list_accounts, start_oauth_flow, complete_oauth_flow, delete_account, set_default_account. " +
      "Cache tools: invalidate_cache, cache_stats. " +
      "GET responses are cached (TTL MCP_YANDEX_SEO_CACHE_TTL_API, default 3600 s). " +
      "On rate-limit errors, wait the seconds suggested in the error text before retry. " +
      "Most tools accept an optional 'account' parameter to select a specific connected Yandex account.",
  },
);

function validateRequiredEnv(): void {
  try {
    getMasterKey();
  } catch (err) {
    console.error("FATAL: " + (err as Error).message);
    process.exit(1);
  }
}

registerOauth(server);
registerInventory(server);
registerCache(server);
registerGateways(server);
registerDirectRead(server);
registerDirectReadExtra(server);
registerDirectAnalytics(server);
registerDirectWrite(server);
registerDirectOps(server);
registerDirectBundle(server);
registerMetrikaRead(server);

const REGISTERED_TOOL_GROUPS = [
  "oauth",
  "inventory",
  "cache",
  "gateways",
  "direct-read",
  "direct-read-extra",
  "direct-analytics",
  "direct-write",
  "direct-ops",
  "direct-bundle",
  "metrika-read",
] as const;

async function main(): Promise<void> {
  validateRequiredEnv();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[mcp-yandex-seo] registered tool groups: ${REGISTERED_TOOL_GROUPS.join(", ")}`);
  console.error("mcp-yandex-seo v0.8.0 running via stdio");
}

main().catch((err: Error) => {
  console.error("FATAL:", err.message);
  process.exit(1);
});
