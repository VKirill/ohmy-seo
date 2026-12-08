import { describe, expect, it, vi } from 'vitest';
import { assertHostedCall, isHostedTool, hostedTool, ToolPolicyError } from '../apps/gateway/src/tool-policy';
import { WindowLimiter } from '../apps/gateway/src/request-security';
// @ts-expect-error zero-dependency .mjs script without .d.ts
import { runAuditBids } from '../../skills/ohmy-seo-mcp/scripts/audit-bids.mjs';

describe('hosted tool authorization', () => {
  it('hosts every Google write tool backing a requested scope, each behind confirm:true', () => {
    const writes = ['gsc_submit_sitemap', 'ga4_update_property', 'ga4_create_custom_dimension', 'ga4_update_custom_dimension',
      'ga4_archive_custom_dimension', 'ga4_create_key_event', 'ga4_delete_key_event', 'ga4_update_data_retention',
      'gtm_create_container', 'gtm_delete_container', 'gtm_update_account', 'gtm_create_user_permission',
      'gtm_update_user_permission', 'gtm_delete_user_permission', 'gtm_create_version', 'gtm_publish_version'];
    for (const name of writes) {
      expect(isHostedTool(name)).toBe(true);
      expect(() => assertHostedCall(name, {})).toThrow('confirm');
      expect(() => assertHostedCall(name, { confirm: true })).not.toThrow();
    }
    expect(() => assertHostedCall('gtm_list_user_permissions', {})).not.toThrow();
    expect(isHostedTool('gsc_indexing_publish')).toBe(false);
    expect(() => assertHostedCall('gtm_rollback', { to_version_id: '1' })).not.toThrow();
    expect(() => assertHostedCall('gtm_rollback', { to_version_id: '1', plan_id: 'p' })).toThrow('confirm');
    expect(isHostedTool('yandex_direct_set_placements')).toBe(true);
    expect(() => assertHostedCall('yandex_direct_set_placements', { campaign_id: 123, action: 'get' })).not.toThrow();
    expect(() => assertHostedCall('yandex_direct_set_placements', { campaign_id: 123 })).not.toThrow();
    expect(() => assertHostedCall('yandex_direct_set_placements', { campaign_id: 123, action: 'set' })).toThrow('confirm');
    expect(() => assertHostedCall('yandex_direct_set_placements', { campaign_id: 123, maps: true })).toThrow('confirm');
    expect(() => assertHostedCall('yandex_direct_set_placements', { campaign_id: 123, maps: true, confirm: true })).not.toThrow();
  });
  it('hosts Google Ads reads and gates every mutation, while keeping OAuth management unhosted', () => {
    const reads = ['ads_list_accessible_customers', 'ads_get_customer', 'ads_list_campaigns', 'ads_list_ad_groups',
      'ads_list_ads', 'ads_list_keywords', 'ads_list_negative_keywords', 'ads_list_budgets', 'ads_list_shared_sets',
      'ads_run_query', 'ads_resource_metadata', 'ads_search_terms_report', 'ads_keyword_performance_report',
      'ads_campaign_performance_report', 'ads_change_history', 'ads_recommendations'];
    const writes = ['ads_create_campaign_budget', 'ads_create_campaign', 'ads_add_campaign_criteria', 'ads_create_ad_group',
      'ads_add_keywords', 'ads_add_negative_keywords', 'ads_create_ad', 'ads_update_ad_group', 'ads_update_campaign',
      'ads_attach_shared_set', 'ads_apply_recommendation', 'ads_enable_campaign', 'ads_pause_campaign', 'ads_update_budget',
      'ads_remove_keywords', 'ads_remove_negative_keywords', 'ads_remove_ads', 'ads_remove_campaign', 'ads_detach_shared_set'];
    for (const name of reads) {
      expect(isHostedTool(name)).toBe(true);
      expect(() => assertHostedCall(name, {})).not.toThrow();
    }
    for (const name of writes) {
      expect(isHostedTool(name)).toBe(true);
      expect(() => assertHostedCall(name, {})).toThrow('confirm');
      expect(() => assertHostedCall(name, { confirm: true })).not.toThrow();
    }
    for (const name of ['list_google_oauth_apps', 'register_google_oauth_app', 'delete_google_oauth_app',
      'start_google_oauth_flow', 'complete_google_oauth_flow', 'delete_google_account',
      'set_default_google_account', 'register_google_service_account']) {
      expect(isHostedTool(name)).toBe(false);
    }
  });
  it.each(['register_google_service_account', 'yandex_direct_render_to_xlsx', 'delete_account', 'start_oauth_flow',
    'yandex_direct_upload_from_yaml', 'unknown_tool'])('denies %s before execution', name => {
    expect(isHostedTool(name)).toBe(false);
    expect(() => assertHostedCall(name, {})).toThrow();
  });
  it.each(['yandex_metrika_api', 'yandex_webmaster_api'])('permits GET and requires explicit confirmation for writes in %s', name => {
    expect(() => assertHostedCall(name, { endpoint: '/v4/user' })).not.toThrow();
    for (const method of ['POST', 'PUT', 'DELETE', 'get']) expect(() => assertHostedCall(name, { endpoint: '/v4/user', method })).toThrow();
    expect(() => assertHostedCall(name, { endpoint: '/v4/user', body: { method: 'delete' } })).toThrow();
  });
  it.each(['/../user', '/%2e%2e/user', '/%252e%252e/user', '//evil.test', '/test?method=delete', '/test#x', '/test\\x', '/test%0ax'])('rejects ambiguous endpoint %s', endpoint => {
    expect(() => assertHostedCall('yandex_webmaster_api', { endpoint })).toThrow();
  });
  it('keeps 19-digit Direct ad Ids when the generic body is a JSON string', () => {
    const raw = '{"method":"get","params":{"SelectionCriteria":{"Ids":[1914841739704982433]}}}';
    expect(() => assertHostedCall('yandex_direct_api', { endpoint: '/json/v5/ads', body: raw })).not.toThrow();
  });
  it('allows Direct reads including JSON strings, legacy params promotion and reports', () => {
    for (const args of [{ body: { method: 'get' } }, { body: '{"method":"get"}' }, { params: { method: 'get' } }]) {
      expect(() => assertHostedCall('yandex_direct_api', { endpoint: '/json/v5/campaigns', ...args })).not.toThrow();
    }
    expect(() => assertHostedCall('yandex_direct_api', { endpoint: '/json/v5/reports', body: { params: { ReportType: 'CAMPAIGN_PERFORMANCE_REPORT' } } })).not.toThrow();
  });
  it('rejects Direct writes through every body representation and endpoint escape', () => {
    for (const method of ['add', 'update', 'delete', 'suspend', 'resume', 'Get']) {
      for (const args of [{ body: { method } }, { body: JSON.stringify({ method }) }, { params: { method } }]) {
        expect(() => assertHostedCall('yandex_direct_api', { endpoint: '/json/v5/campaigns', ...args })).toThrow();
      }
    }
    expect(() => assertHostedCall('yandex_direct_api', { endpoint: '/json/v5/campaigns/reports', body: {} })).toThrow();
    expect(() => assertHostedCall('yandex_direct_api', { endpoint: '/json/v5/campaigns', body: { method: 'delete' }, params: { method: 'get' } })).toThrow();
  });
});

describe('bounded request quotas', () => {
  it('limits a client, isolates other clients, expires windows and bounds memory', () => {
    const limiter = new WindowLimiter(2, 100, 2);
    expect(limiter.allow('a', 0)).toBe(true);
    expect(limiter.allow('a', 1)).toBe(true);
    expect(limiter.allow('a', 2)).toBe(false);
    expect(limiter.allow('b', 2)).toBe(true);
    expect(limiter.allow('c', 3)).toBe(false);
    expect(limiter.allow('c', 103)).toBe(true);
    expect(limiter.allow('a', 104)).toBe(true);
  });
});

it('restores dedicated mutations with confirmation and advertises the gateway fields', () => {
  for (const name of ['yandex_direct_pause_campaigns', 'gtm_publish_version', 'gsc_submit_sitemap']) {
    expect(isHostedTool(name)).toBe(true);
    expect(() => assertHostedCall(name, {})).toThrow('confirm');
    expect(() => assertHostedCall(name, { confirm: true })).not.toThrow();
    expect(hostedTool({ name, inputSchema: { type: 'object', properties: {} } }).inputSchema.properties).toHaveProperty('confirm');
  }
});
it('allows confirmed Webmaster, Metrika and Direct writes through all accepted body forms', () => {
  for (const name of ['yandex_webmaster_api', 'yandex_metrika_api']) {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect(() => assertHostedCall(name, { endpoint: '/v4/user/123/hosts', method, confirm: true, acknowledge_live: `${method} /v4/user/123/hosts` })).not.toThrow();
      expect(() => assertHostedCall(name, { endpoint: '/v4/user/123/hosts', method, confirm: true, acknowledge_live: `${method} /wrong` })).toThrow();
    }
  }
  for (const payload of [{ body: { method: 'update' } }, { body: '{"method":"update"}' }, { params: { method: 'update' } }]) {
    expect(() => assertHostedCall('yandex_direct_api', { endpoint: '/json/v5/campaigns', confirm: true, acknowledge_live: 'UPDATE /json/v5/campaigns', ...payload })).not.toThrow();
  }
});
it('allows image data but rejects server-file and arbitrary-URL uploads', () => {
  expect(() => assertHostedCall('yandex_direct_upload_image', { base64: 'test', confirm: true })).not.toThrow();
  for (const args of [{ file_path: '/etc/passwd' }, { url: 'http://127.0.0.1/' }]) {
    expect(() => assertHostedCall('yandex_direct_upload_image', { ...args, confirm: true })).toThrow();
  }
});
it('allows Direct-fetched video URLs and video_id, rejects files and base64', () => {
  expect(() => assertHostedCall('yandex_direct_upload_video', { url: 'https://cdn.example/v.mp4', confirm: true })).not.toThrow();
  expect(() => assertHostedCall('yandex_direct_upload_video', { video_id: '6ab6a59cd3856b50316563d2005', confirm: true })).not.toThrow();
  expect(() => assertHostedCall('yandex_direct_upload_video', { base64: 'AAAA', confirm: true })).toThrow();
  expect(() => assertHostedCall('yandex_direct_upload_video', { file_path: '/tmp/v.mp4', confirm: true })).toThrow();
  expect(() => assertHostedCall('yandex_direct_upload_video', { url: 'https://cdn.example/v.mp4', video_id: 'x', confirm: true })).toThrow();
});

describe('Yandex Direct & Metrika analyst/operator hosted policy', () => {
  const newReadTools = [
    'yandex_direct_account_health',
    'yandex_direct_analytics',
    'yandex_direct_compare_periods',
    'yandex_direct_waste_audit',
    'yandex_direct_audit_bids',
    'yandex_direct_get_bids',
    'yandex_direct_audit_keywords',
    'yandex_direct_audit_creatives',
    'yandex_direct_list_retargeting',
    'yandex_direct_list_clients',
    'yandex_direct_dictionaries',
    'yandex_metrika_list_goals',
    'yandex_metrika_direct_report',
    'yandex_direct_metrika_reconcile',
  ];

  const previewSafeWriteTools: Array<{ name: string; previewArgs: Record<string, unknown> }> = [
    { name: 'yandex_direct_update_budgets', previewArgs: { updates: [{ campaign_id: 1, weekly_budget: 5000 }] } },
    { name: 'yandex_direct_set_bids', previewArgs: { mode: 'set', updates: [{ keyword_id: 1, search_bid: 50 }] } },
    { name: 'yandex_direct_manage_keywords', previewArgs: { mode: 'add', keywords: [] } },
    { name: 'yandex_direct_negative_keyword_sets', previewArgs: { mode: 'add', name: 'Test', keywords: [] } },
    { name: 'yandex_direct_excluded_sites', previewArgs: { mode: 'append', campaign_ids: [1], sites: ['bad.example'] } },
  ];

  const nonPreviewDualModeTools: Array<{ name: string; mutatingModes: string[] }> = [
    { name: 'yandex_direct_set_bid_modifiers', mutatingModes: ['add', 'set', 'delete'] },
    { name: 'yandex_direct_negative_keywords_add', mutatingModes: ['append', 'replace'] },
    { name: 'yandex_direct_feeds', mutatingModes: ['add', 'update', 'delete'] },
  ];

  const allDualModeGetTools = [
    'yandex_direct_set_bid_modifiers',
    'yandex_direct_negative_keywords_add',
    'yandex_direct_feeds',
    'yandex_direct_negative_keyword_sets',
    'yandex_direct_excluded_sites',
  ];

  it('hosts all 14 new read-only Direct and Metrika tools without confirmation', () => {
    for (const name of newReadTools) {
      expect(isHostedTool(name)).toBe(true);
      expect(() => assertHostedCall(name, {})).not.toThrow();
    }
  });

  it('allows dry-run previews (confirm:false or omitted) for preview-safe Direct write tools while keeping confirm advertised and rejecting non-boolean confirm', () => {
    for (const { name, previewArgs } of previewSafeWriteTools) {
      expect(isHostedTool(name)).toBe(true);
      expect(() => assertHostedCall(name, previewArgs)).not.toThrow();
      expect(() => assertHostedCall(name, { ...previewArgs, confirm: false })).not.toThrow();
      expect(() => assertHostedCall(name, { ...previewArgs, confirm: true })).not.toThrow();
      expect(() => assertHostedCall(name, { ...previewArgs, confirm: 'true' })).toThrow(ToolPolicyError);
      expect(() => assertHostedCall(name, { ...previewArgs, confirm: 'true' })).toThrow('confirm');
      expect(() => assertHostedCall(name, { ...previewArgs, confirm: 1 })).toThrow(ToolPolicyError);
      const schema = hostedTool({ name, inputSchema: { type: 'object', properties: {} } });
      expect(schema.inputSchema.properties).toHaveProperty('confirm');
      expect(schema.annotations?.readOnlyHint).toBe(false);
    }
  });

  it('exempts mode="get" on all 5 dual-mode tools and still gates non-preview dual-mode mutations without confirm:true', () => {
    for (const name of allDualModeGetTools) {
      expect(isHostedTool(name)).toBe(true);
      expect(() => assertHostedCall(name, { mode: 'get' })).not.toThrow();
    }
    const allCheckedModes = ['add', 'set', 'append', 'remove', 'replace', 'delete', 'attach'];
    for (const { name, mutatingModes } of nonPreviewDualModeTools) {
      expect(() => assertHostedCall(name, {})).toThrow(ToolPolicyError);
      expect(() => assertHostedCall(name, { confirm: true })).not.toThrow();

      for (const mode of new Set([...mutatingModes, ...allCheckedModes])) {
        expect(() => assertHostedCall(name, { mode })).toThrow(ToolPolicyError);
        expect(() => assertHostedCall(name, { mode, confirm: true })).not.toThrow();
      }
    }
  });

  it('passes audit-bids.mjs --propose dry-run preview and live apply through real assertHostedCall', async () => {
    const dispatched: Array<{ name: string; args: Record<string, unknown> }> = [];
    const hostedClient = {
      async callTool(name: string, args: Record<string, unknown>) {
        assertHostedCall(name, args);
        dispatched.push({ name, args });
        if (name === 'yandex_direct_audit_bids') {
          return {
            ok: true,
            currency: 'RUB',
            summary: { active_keywords: 1, lagging: 1 },
            proposed_updates: [{ keyword_id: 501, keyword: 'купить диван', current_bid: 20, proposed_bid: 45 }],
          };
        }
        return {
          ok: true,
          dry_run: args.confirm !== true,
          expected_ack: 'I-UNDERSTAND-BIDS-LIVE:acc:501',
          updates_count: 1,
        };
      },
    };

    const preview = await runAuditBids(hostedClient, { account: 'acc', propose: true });
    expect(preview.report.mode).toBe('dry_run_preview');
    expect(preview.report.warnings).toEqual([]);
    expect(preview.report.set_bids?.dry_run).toBe(true);
    expect(dispatched.map(d => d.name)).toEqual(['yandex_direct_audit_bids', 'yandex_direct_set_bids']);
    expect(dispatched[1].args.confirm).toBe(false);

    dispatched.length = 0;
    const live = await runAuditBids(hostedClient, {
      account: 'acc',
      apply: true,
      confirm: true,
      acknowledgeLive: 'I-UNDERSTAND-BIDS-LIVE:acc:501',
    });
    expect(live.report.mode).toBe('live_apply');
    expect(live.report.set_bids?.dry_run).toBe(false);
    expect(dispatched[1].args.confirm).toBe(true);
  });

  it('advertises dry-run previews on preview-safe tools and logs metadata only under DEBUG_FIX', () => {
    const previewDesc = hostedTool({ name: 'yandex_direct_set_bids', inputSchema: { type: 'object', properties: {} } }).description ?? '';
    const strictDesc = hostedTool({ name: 'yandex_direct_pause_campaigns', inputSchema: { type: 'object', properties: {} } }).description ?? '';
    expect(previewDesc).toContain('dry-run preview');
    expect(strictDesc).not.toContain('dry-run preview');

    const prevDebug = process.env.DEBUG_FIX;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.env.DEBUG_FIX = '1';
      assertHostedCall('yandex_direct_excluded_sites', {
        mode: 'append',
        account: 'secret-tenant-label',
        sites: ['sensitive-domain.example'],
        confirm: false,
      });
      const logged = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(logged).toContain('[tool][FIX] preview_allowed tool=yandex_direct_excluded_sites');
      expect(logged).not.toContain('secret-tenant-label');
      expect(logged).not.toContain('sensitive-domain.example');
    } finally {
      errSpy.mockRestore();
      if (prevDebug === undefined) delete process.env.DEBUG_FIX;
      else process.env.DEBUG_FIX = prevDebug;
    }
  });
});
