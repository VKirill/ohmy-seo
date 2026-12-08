import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { parseJsonSafe } from "./json-safe.js";
/** The hosted surface is explicit: SDK readOnlyHint annotations are not authorization. */
const READ_TOOLS = new Set([
  'list_accounts', 'list_google_accounts', 'list_sites', 'list_counters', 'find_property',
  'refresh_inventory', 'cache_stats', 'invalidate_cache',
  'yandex_metrika_api', 'yandex_webmaster_api', 'yandex_direct_api',
  'yandex_direct_list_campaigns', 'yandex_direct_list_adgroups', 'yandex_direct_list_ads',
  'yandex_direct_list_keywords', 'yandex_direct_get_stats', 'yandex_direct_get_change_history',
  'yandex_direct_get_search_terms', 'yandex_direct_get_campaign_details',
  'yandex_direct_account_health', 'yandex_direct_analytics', 'yandex_direct_compare_periods',
  'yandex_direct_waste_audit', 'yandex_direct_audit_bids', 'yandex_direct_get_bids',
  'yandex_direct_audit_keywords', 'yandex_direct_audit_creatives', 'yandex_direct_list_retargeting',
  'yandex_direct_list_clients', 'yandex_direct_dictionaries',
  'yandex_metrika_list_goals', 'yandex_metrika_direct_report', 'yandex_direct_metrika_reconcile',
  'gsc_list_sites', 'gsc_search_analytics', 'gsc_url_inspection', 'gsc_list_sitemaps',
  'ga4_list_properties', 'ga4_get_metadata', 'ga4_list_custom_dimensions', 'ga4_list_conversion_events',
  'ga4_run_report', 'ga4_run_realtime_report', 'ga4_batch_run_reports', 'ga4_run_pivot_report',
  'gtm_list_accounts', 'gtm_list_containers', 'gtm_list_workspaces', 'gtm_list_tags',
  'gtm_list_triggers', 'gtm_list_variables', 'gtm_list_versions', 'gtm_get_version',
  'gtm_list_user_permissions',
  'ads_list_accessible_customers', 'ads_get_customer', 'ads_list_campaigns', 'ads_list_ad_groups',
  'ads_list_ads', 'ads_list_keywords', 'ads_list_negative_keywords', 'ads_list_budgets', 'ads_list_shared_sets',
  'ads_run_query', 'ads_resource_metadata', 'ads_search_terms_report', 'ads_keyword_performance_report',
  'ads_campaign_performance_report', 'ads_change_history', 'ads_recommendations',
]);

const WRITE_TOOLS = new Set([
  'yandex_direct_upload_image', 'yandex_direct_upload_video', 'yandex_direct_create_campaign', 'yandex_direct_create_adgroup',
  'yandex_direct_create_ad_unified', 'yandex_direct_link_metrika_goals', 'yandex_direct_pause_campaigns',
  'yandex_direct_resume_campaigns', 'yandex_direct_moderate_ads', 'yandex_direct_delete_campaigns',
  'yandex_direct_negative_keywords_add', 'yandex_direct_update_budgets', 'yandex_direct_create_sitelinks_set',
  'yandex_direct_create_promo_extension', 'yandex_direct_update_adgroup_autotargeting',
  'yandex_direct_set_bid_modifiers', 'yandex_direct_update_campaign', 'yandex_direct_update_adgroup',
  'yandex_direct_update_ad', 'yandex_direct_feeds', 'yandex_direct_set_placements',
  'yandex_direct_set_bids', 'yandex_direct_manage_keywords', 'yandex_direct_negative_keyword_sets',
  'yandex_direct_excluded_sites',
  // gsc_indexing_publish is not hosted: it needs the indexing scope, which the app does not request.
  'gsc_submit_sitemap', 'gsc_delete_sitemap',
  'ga4_update_property', 'ga4_create_custom_dimension', 'ga4_update_custom_dimension', 'ga4_archive_custom_dimension',
  'ga4_create_key_event', 'ga4_delete_key_event', 'ga4_update_data_retention',
  'gtm_create_workspace', 'gtm_create_tag', 'gtm_create_trigger', 'gtm_create_variable',
  'gtm_update_tag', 'gtm_delete_tag', 'gtm_create_version', 'gtm_publish_version', 'gtm_rollback',
  'gtm_create_container', 'gtm_delete_container', 'gtm_update_account',
  'gtm_create_user_permission', 'gtm_update_user_permission', 'gtm_delete_user_permission',
  'ads_create_campaign_budget', 'ads_create_campaign', 'ads_add_campaign_criteria', 'ads_create_ad_group',
  'ads_add_keywords', 'ads_add_negative_keywords', 'ads_create_ad', 'ads_update_ad_group', 'ads_update_campaign',
  'ads_attach_shared_set', 'ads_apply_recommendation', 'ads_enable_campaign', 'ads_pause_campaign', 'ads_update_budget',
  'ads_remove_keywords', 'ads_remove_negative_keywords', 'ads_remove_ads', 'ads_remove_campaign', 'ads_detach_shared_set',
]);
const GENERIC_TOOLS = new Set(['yandex_metrika_api', 'yandex_webmaster_api', 'yandex_direct_api']);
const DUAL_MODE_GET_TOOLS = new Set([
  'yandex_direct_set_bid_modifiers',
  'yandex_direct_negative_keywords_add',
  'yandex_direct_feeds',
  'yandex_direct_negative_keyword_sets',
  'yandex_direct_excluded_sites',
]);
/**
 * Direct write tools whose handlers strictly guarantee a read-only dry-run preview
 * whenever `confirm` is false or omitted. Live mutations still require `confirm: true`.
 */
const PREVIEW_SAFE_WRITE_TOOLS = new Set([
  'yandex_direct_update_budgets',
  'yandex_direct_set_bids',
  'yandex_direct_manage_keywords',
  'yandex_direct_negative_keyword_sets',
  'yandex_direct_excluded_sites',
]);

function isPolicyDebugEnabled(): boolean {
  return process.env.LOG_LEVEL === 'debug' || Boolean(process.env.DEBUG_FIX);
}

/** Add the gateway's confirmation fields to discovery, not just to execution. */
export function hostedTool(tool: Tool): Tool {
  if (!WRITE_TOOLS.has(tool.name) && !GENERIC_TOOLS.has(tool.name)) return tool;
  const properties = { ...tool.inputSchema.properties };
  properties.confirm ??= { type: 'boolean', description: 'Explicit confirmation of this write operation. Reads do not require it.' };
  if (GENERIC_TOOLS.has(tool.name)) properties.acknowledge_live = {
    type: 'string', description: 'For writes, echo "METHOD /endpoint" exactly (e.g. "POST /v4/user/123/hosts" or "UPDATE /json/v5/campaigns").',
  };
  const previewHint = PREVIEW_SAFE_WRITE_TOOLS.has(tool.name)
    ? ' Hosted writes require confirm:true (confirm:false or omitted returns a dry-run preview).'
    : ' Hosted writes require confirm:true; generic API writes also require acknowledge_live="METHOD /endpoint".';
  return { ...tool, inputSchema: { ...tool.inputSchema, properties },
    description: `${tool.description ?? ''}${previewHint}`,
    annotations: { ...tool.annotations, readOnlyHint: false },
  };
}

function requireWriteConfirmation(args: Record<string, unknown>, target?: string, toolName?: string): void {
  if (args.confirm !== true) {
    if (isPolicyDebugEnabled()) {
      console.error(`[tool][FIX] confirm_rejected tool=${toolName ?? 'unknown'} confirm_type=${typeof args.confirm}`);
    }
    throw new ToolPolicyError('Для записи требуется confirm:true.');
  }
  if (target && args.acknowledge_live !== target) {
    if (isPolicyDebugEnabled()) {
      console.error(`[tool][FIX] ack_rejected tool=${toolName ?? 'unknown'}`);
    }
    throw new ToolPolicyError(`Для этой операции требуется acknowledge_live="${target}".`);
  }
}

export function isHostedTool(name: string): boolean { return READ_TOOLS.has(name) || WRITE_TOOLS.has(name); }

export class ToolPolicyError extends Error {
  constructor(message = 'Операция недоступна в облачном MCP: доступ к файлам сервера и управление OAuth выполняются отдельно.') { super(message); }
}

export function assertHostedCall(name: string, args: Record<string, unknown>): void {
  if (!isHostedTool(name)) throw new ToolPolicyError();
  if (WRITE_TOOLS.has(name)) {
    if (name === 'yandex_direct_upload_image' && (args.file_path !== undefined || args.url !== undefined || typeof args.base64 !== 'string')) throw new ToolPolicyError('В облаке передайте изображение через base64; серверные пути и скачивание произвольных URL недоступны.');
    if (name === 'yandex_direct_upload_video') {
      if (args.file_path !== undefined || args.base64 !== undefined) throw new ToolPolicyError('В облаке передайте видео через url (Direct сам скачает) или video_id; base64 и серверные пути недоступны — лимит MCP-запроса не тянет файл ролика.');
      const sources = [typeof args.url === 'string', typeof args.video_id === 'string'].filter(Boolean).length;
      if (sources !== 1) throw new ToolPolicyError('В облаке передайте ровно одно из: url, video_id.');
    }
    // gtm_rollback step 1 only reads versions and stores a short-lived plan; step 2
    // (plan_id + confirm + acknowledge_live) is the write and stays gated.
    const rollbackPreview = name === 'gtm_rollback' && args.confirm !== true && args.plan_id === undefined;
    const placementsGet = name === 'yandex_direct_set_placements' &&
      (args.action === 'get' || (args.action === undefined &&
        args.search_results === undefined &&
        args.maps === undefined &&
        args.product_gallery === undefined &&
        args.dynamic_places === undefined &&
        args.search_organization_list === undefined));
    const dualModeGet = DUAL_MODE_GET_TOOLS.has(name) && args.mode === 'get';
    // Preview-safe Direct operator tools strictly return a read-only dry-run plan when
    // confirm is false or omitted; reject malformed non-boolean confirm values via the gate.
    const previewSafeWrite =
      PREVIEW_SAFE_WRITE_TOOLS.has(name) && (args.confirm === false || args.confirm === undefined);
    if (previewSafeWrite && isPolicyDebugEnabled()) {
      console.error(`[tool][FIX] preview_allowed tool=${name} confirm_present=${args.confirm !== undefined}`);
    }
    if (!rollbackPreview && !placementsGet && !dualModeGet && !previewSafeWrite) {
      requireWriteConfirmation(args, undefined, name);
    }
  }
  if (!GENERIC_TOOLS.has(name)) return;
  const endpoint = args.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length > 2048 || !endpoint.startsWith('/') ||
      endpoint.startsWith('//') || /[\\?#\x00-\x20]/.test(endpoint)) throw new ToolPolicyError();
  // Reject encoded separators, dot segments and controls too, including nested encoding.
  let decoded = endpoint;
  for (let i = 0; i < 4; i++) {
    try { decoded = decodeURIComponent(decoded); } catch { throw new ToolPolicyError(); }
    if (/[\\?#\x00-\x20]/.test(decoded) || decoded.startsWith('//') ||
        decoded.split('/').some(s => s === '.' || s === '..')) throw new ToolPolicyError();
  }
  if (/%[0-9a-f]{2}/i.test(decoded)) throw new ToolPolicyError();
  if (name !== 'yandex_direct_api') {
    const method = args.method ?? 'GET';
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(String(method))) throw new ToolPolicyError();
    if (method === 'GET') { if (args.body !== undefined) throw new ToolPolicyError(); }
    else requireWriteConfirmation(args, `${method} ${endpoint}`, name);
    return;
  }
  if ((args.method ?? 'POST') !== 'POST' || !/^\/json\/v(?:5|501)\/[a-z]+\/?$/.test(endpoint)) throw new ToolPolicyError();
  // Match the child's body normalization and params promotion before authorizing.
  let body = args.body ?? args.params;
  if (typeof body === 'string') {
    try { body = parseJsonSafe(body); } catch { throw new ToolPolicyError(); }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ToolPolicyError();
  const payload = body as Record<string, unknown>;
  if (/\/reports\/?$/.test(endpoint)) {
    if (payload.method !== undefined) throw new ToolPolicyError();
  } else if (payload.method !== 'get') {
    if (typeof payload.method !== 'string' || !/^[a-z][a-zA-Z]*$/.test(payload.method)) throw new ToolPolicyError();
    requireWriteConfirmation(args, `${payload.method.toUpperCase()} ${endpoint}`, name);
  }
}
