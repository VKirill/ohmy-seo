import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockExecuteApiCall = vi.fn();

vi.mock("../src/lib/api-gateway.js", () => ({
  executeApiCall: (...args: unknown[]) => mockExecuteApiCall(...args),
}));

const {
  DIRECT_NEGSET_MAX_CHARS,
  runDirectNegativeKeywordSets,
} = await import("../src/tools/direct-negative-keyword-sets.js");
const {
  DIRECT_MAX_EXCLUDED_SITES,
  runDirectExcludedSites,
} = await import("../src/tools/direct-excluded-sites.js");

function parseText<T = Record<string, unknown>>(res: {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}): T {
  return JSON.parse(res.content[0]!.text) as T;
}

const savedEnv = {
  OHMY_SEO_ALLOW_LIVE_MUTATIONS: process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS,
  YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS: process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS,
  LOG_LEVEL: process.env.LOG_LEVEL,
  DEBUG: process.env.DEBUG,
};

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  mockExecuteApiCall.mockReset();
  delete process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS;
  delete process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS;
  process.env.LOG_LEVEL = "error";
  delete process.env.DEBUG;
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreEnv();
});

describe("runDirectNegativeKeywordSets", () => {
  it("runs mode='get' ungated without env flags or confirm, defaulting include_keywords by ids presence", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          NegativeKeywordSharedSets: [
            { Id: 101, Name: "Base Trash", NegativeKeywords: ["бесплатно", "скачать"] },
            { Id: 102, Name: "Competitors", NegativeKeywords: { Items: ["конкурент"] } },
          ],
        },
      },
    });

    // Listing all sets omits keywords by default for compactness
    const listRes = await runDirectNegativeKeywordSets({ mode: "get" });
    expect(consoleSpy).not.toHaveBeenCalled();
    expect(listRes.isError).toBeUndefined();
    const listBody = parseText<{
      mode: string;
      ok: boolean;
      count: number;
      sets: Array<Record<string, unknown>>;
    }>(listRes);
    expect(listBody.ok).toBe(true);
    expect(listBody.count).toBe(2);
    expect(listBody.sets[0]).toEqual({
      id: 101,
      name: "Base Trash",
      keyword_count: 2,
      char_length: 16,
      remaining_chars: DIRECT_NEGSET_MAX_CHARS - 16,
    });
    expect(listBody.sets[0]!.keywords).toBeUndefined();

    // Fetching specific ids includes keywords by default
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          NegativeKeywordSharedSets: [
            { Id: 101, Name: "Base Trash", NegativeKeywords: ["бесплатно", "скачать"] },
          ],
        },
      },
    });

    const singleRes = await runDirectNegativeKeywordSets({ mode: "get", ids: [101] });
    const singleBody = parseText<{
      ok: boolean;
      sets: Array<Record<string, unknown>>;
    }>(singleRes);
    expect(singleBody.ok).toBe(true);
    expect(singleBody.sets[0]).toEqual({
      id: 101,
      name: "Base Trash",
      keyword_count: 2,
      char_length: 16,
      remaining_chars: DIRECT_NEGSET_MAX_CHARS - 16,
      keywords: ["бесплатно", "скачать"],
    });
  });

  it("sanitizes 8.5spjff, drops invalid/empty phrases, dedupes case-insensitively on append, and previews with 0 writes", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          NegativeKeywordSharedSets: [
            { Id: 501, Name: "General", NegativeKeywords: ["Бесплатно", "8.5 spjff"] },
          ],
        },
      },
    });

    const dryRes = await runDirectNegativeKeywordSets({
      mode: "append",
      id: 501,
      keywords: [
        "8.5spjff", // sanitizes to "8.5 spjff" -> duplicates existing
        "БЕСПЛАТНО", // case-insensitive duplicate
        "   ", // empty -> skipped
        "один два три четыре пять шесть семь восемь", // >7 words -> skipped
        "foo.bar", // sanitizes to "foo bar" -> added
        "Скачать", // added
      ],
      confirm: false,
    });

    expect(dryRes.isError).toBeUndefined();
    // Only 1 read call (get), 0 write calls
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
    expect(mockExecuteApiCall.mock.calls[0]![0].body.method).toBe("get");

    const body = parseText<{
      dry_run: boolean;
      mode: string;
      preview: {
        id: number;
        before_count: number;
        after_count: number;
        added: string[];
        duplicate_count: number;
      };
      sanitized_changes: Array<{ original: string; sanitized: string }>;
      skipped: Array<{ original: string; reasons: string[] }>;
    }>(dryRes);

    expect(body.dry_run).toBe(true);
    expect(body.mode).toBe("append");
    expect(body.preview.before_count).toBe(2);
    expect(body.preview.after_count).toBe(4);
    expect(body.preview.added).toEqual(["foo bar", "Скачать"]);
    expect(body.preview.duplicate_count).toBe(2);
    expect(body.sanitized_changes).toEqual([
      { original: "8.5spjff", sanitized: "8.5 spjff" },
      { original: "foo.bar", sanitized: "foo bar" },
    ]);
    expect(body.skipped.map((s) => s.original)).toEqual([
      "   ",
      "один два три четыре пять шесть семь восемь",
    ]);
  });

  it("blocks append/add when resulting totalChars exceeds 20,000 characters with 0 writes", async () => {
    const existingPhrase = "a".repeat(30);
    const existing = Array.from({ length: 660 }, (_, i) => `${existingPhrase}${String(i).padStart(4, "0")}`);
    // 660 * 34 = 22440? Wait: keep existing at 19,800 chars (600 * 33 = 19,800)
    const existingWithin = Array.from({ length: 600 }, (_, i) => `${"w".repeat(29)}${String(i).padStart(4, "0")}`);
    // 600 * 33 = 19,800 chars; adding 300 chars pushes to 20,100 > 20,000

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          NegativeKeywordSharedSets: [
            { Id: 502, Name: "Large Set", NegativeKeywords: existingWithin },
          ],
        },
      },
    });

    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    const res = await runDirectNegativeKeywordSets({
      mode: "append",
      id: 502,
      keywords: Array.from({ length: 15 }, (_, i) => `${"z".repeat(18)}${String(i).padStart(2, "0")}`), // 15 * 20 = 300 chars
      confirm: true,
    });

    expect(res.isError).toBe(true);
    // Only the initial get was called; NO update call!
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
    const body = parseText<{
      ok: boolean;
      error: string;
      max_chars: number;
      total_chars: number;
    }>(res);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("NEGSET_CHAR_LIMIT_EXCEEDED");
    expect(body.max_chars).toBe(20_000);
    expect(body.total_chars).toBe(20_100);
    expect(existing.length).toBe(660);
  });

  it("executes live append when confirm=true and env flags are set", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            NegativeKeywordSharedSets: [
              { Id: 501, Name: "General", NegativeKeywords: ["бесплатно"] },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            UpdateResults: [{ Id: 501, Errors: [], Warnings: [] }],
          },
        },
      });

    const res = await runDirectNegativeKeywordSets({
      mode: "append",
      id: 501,
      keywords: ["8.5spjff", "Бесплатно"],
      confirm: true,
    });

    expect(res.isError).toBeUndefined();
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(2);
    const writeCall = mockExecuteApiCall.mock.calls[1]![0];
    expect(writeCall.endpoint).toBe("/json/v5/negativekeywordsharedsets");
    expect(writeCall.body).toEqual({
      method: "update",
      params: {
        NegativeKeywordSharedSets: [
          {
            Id: 501,
            NegativeKeywords: ["бесплатно", "8.5 spjff"],
          },
        ],
      },
    });

    const body = parseText<{ ok: boolean; after_count: number; added_count: number }>(res);
    expect(body.ok).toBe(true);
    expect(body.after_count).toBe(2);
    expect(body.added_count).toBe(1);
  });

  it("attaches sets to ad groups by merging NegativeKeywordSharedSetIds in append mode and previewing on dry-run", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          AdGroups: [
            {
              Id: 2001,
              Name: "Group 1",
              CampaignId: 100,
              NegativeKeywordSharedSetIds: { Items: [10, 20] },
            },
            {
              Id: 2002,
              Name: "Group 2",
              CampaignId: 100,
              NegativeKeywordSharedSetIds: null,
            },
          ],
        },
      },
    });

    // Dry-run first: 0 write calls
    const dryRes = await runDirectNegativeKeywordSets({
      mode: "attach",
      ids: [20, 30],
      ad_group_ids: [2001, 2002],
      confirm: false,
    });

    expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
    const dryBody = parseText<{
      dry_run: boolean;
      preview: { ad_groups: Array<{ ad_group_id: number; before_set_ids: number[]; after_set_ids: number[] }> };
    }>(dryRes);
    expect(dryBody.dry_run).toBe(true);
    expect(dryBody.preview.ad_groups).toEqual([
      expect.objectContaining({
        ad_group_id: 2001,
        before_set_ids: [10, 20],
        after_set_ids: [10, 20, 30],
      }),
      expect.objectContaining({
        ad_group_id: 2002,
        before_set_ids: [],
        after_set_ids: [20, 30],
      }),
    ]);

    // Live attach
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";
    mockExecuteApiCall.mockReset();
    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            AdGroups: [
              { Id: 2001, NegativeKeywordSharedSetIds: { Items: [10, 20] } },
              { Id: 2002, NegativeKeywordSharedSetIds: null },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            UpdateResults: [{ Id: 2001 }, { Id: 2002 }],
          },
        },
      });

    const liveRes = await runDirectNegativeKeywordSets({
      mode: "attach",
      ids: [20, 30],
      ad_group_ids: [2001, 2002],
      confirm: true,
    });

    expect(mockExecuteApiCall).toHaveBeenCalledTimes(2);
    const writeCall = mockExecuteApiCall.mock.calls[1]![0];
    expect(writeCall.endpoint).toBe("/json/v5/adgroups");
    expect(writeCall.body).toEqual({
      method: "update",
      params: {
        AdGroups: [
          { Id: 2001, NegativeKeywordSharedSetIds: { Items: [10, 20, 30] } },
          { Id: 2002, NegativeKeywordSharedSetIds: { Items: [20, 30] } },
        ],
      },
    });
    const liveBody = parseText<{ ok: boolean }>(liveRes);
    expect(liveBody.ok).toBe(true);
  });

  it("enforces dry-run expected_ack and exact I-UNDERSTAND-NEGSET-DELETE ack on delete", async () => {
    // 1. Dry-run returns expected_ack with 0 API calls
    const dryRes = await runDirectNegativeKeywordSets({
      mode: "delete",
      ids: [302, 301],
      account: "client-a",
      confirm: false,
    });
    expect(mockExecuteApiCall).not.toHaveBeenCalled();
    const dryBody = parseText<{
      dry_run: boolean;
      expected_ack: string;
    }>(dryRes);
    expect(dryBody.dry_run).toBe(true);
    expect(dryBody.expected_ack).toBe("I-UNDERSTAND-NEGSET-DELETE:client-a:301,302");

    // 2. Wrong ack rejected even with env flags + confirm=true
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";
    const badAckRes = await runDirectNegativeKeywordSets({
      mode: "delete",
      ids: [302, 301],
      account: "client-a",
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-NEGSET-DELETE:client-a:302,301",
    });
    expect(mockExecuteApiCall).not.toHaveBeenCalled();
    const badAckBody = parseText<{ ok: boolean; error: string; expected_ack: string }>(badAckRes);
    expect(badAckBody.ok).toBe(false);
    expect(badAckBody.error).toBe("ACK_MISMATCH");
    expect(badAckBody.expected_ack).toBe("I-UNDERSTAND-NEGSET-DELETE:client-a:301,302");

    // 3. Exact ack succeeds
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          DeleteResults: [{ Id: 301 }, { Id: 302 }],
        },
      },
    });
    const okRes = await runDirectNegativeKeywordSets({
      mode: "delete",
      ids: [302, 301],
      account: "client-a",
      confirm: true,
      acknowledge_live: "I-UNDERSTAND-NEGSET-DELETE:client-a:301,302",
    });
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
    expect(mockExecuteApiCall.mock.calls[0]![0].body).toEqual({
      method: "delete",
      params: { SelectionCriteria: { Ids: [301, 302] } },
    });
    const okBody = parseText<{ ok: boolean; deleted_ids: number[] }>(okRes);
    expect(okBody.ok).toBe(true);
    expect(okBody.deleted_ids).toEqual([301, 302]);
  });
});

describe("runDirectExcludedSites", () => {
  it("runs mode='get' ungated showing remaining_capacity", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          Campaigns: [
            {
              Id: 7001,
              Name: "EPK RSYA",
              Type: "UNIFIED_CAMPAIGN",
              ExcludedSites: { Items: ["dsp.bad.ru", "play.bad.com"] },
            },
            {
              Id: 7002,
              Name: "Classic RSYA",
              Type: "TEXT_CAMPAIGN",
              ExcludedSites: null,
            },
          ],
        },
      },
    });

    const res = await runDirectExcludedSites({
      mode: "get",
      campaign_ids: [7001, 7002],
    });

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(res.isError).toBeUndefined();
    const body = parseText<{
      mode: string;
      ok: boolean;
      max_sites_per_campaign: number;
      campaigns: Array<{
        campaign_id: number;
        count: number;
        remaining_capacity: number;
        sites: string[];
      }>;
    }>(res);

    expect(body.ok).toBe(true);
    expect(body.max_sites_per_campaign).toBe(DIRECT_MAX_EXCLUDED_SITES);
    expect(body.campaigns).toEqual([
      {
        campaign_id: 7001,
        name: "EPK RSYA",
        type: "UNIFIED_CAMPAIGN",
        count: 2,
        remaining_capacity: 998,
        sites: ["dsp.bad.ru", "play.bad.com"],
      },
      {
        campaign_id: 7002,
        name: "Classic RSYA",
        type: "TEXT_CAMPAIGN",
        count: 0,
        remaining_capacity: 1000,
        sites: [],
      },
    ]);
  });

  it("deduplicates normalized sites on append and remove in dry-run preview with 0 writes", async () => {
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          Campaigns: [
            {
              Id: 7001,
              Name: "EPK RSYA",
              Type: "UNIFIED_CAMPAIGN",
              ExcludedSites: { Items: ["bad1.ru", "Bad2.RU"] },
            },
          ],
        },
      },
    });

    const appendPreview = await runDirectExcludedSites({
      mode: "append",
      campaign_ids: [7001],
      sites: ["  BAD2.ru ", "new-bad.com", "NEW-BAD.COM", ""],
      confirm: false,
    });

    expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
    const appendBody = parseText<{
      dry_run: boolean;
      mode: string;
      preview: Array<{
        campaign_id: number;
        before_count: number;
        added: string[];
        removed: string[];
        after_count: number;
        remaining_capacity: number;
      }>;
    }>(appendPreview);

    expect(appendBody.dry_run).toBe(true);
    expect(appendBody.preview[0]).toMatchObject({
      campaign_id: 7001,
      before_count: 2,
      added: ["new-bad.com"],
      removed: [],
      after_count: 3,
      remaining_capacity: 997,
    });

    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          Campaigns: [
            {
              Id: 7001,
              Name: "EPK RSYA",
              Type: "UNIFIED_CAMPAIGN",
              ExcludedSites: { Items: ["bad1.ru", "Bad2.RU", "keep.ru"] },
            },
          ],
        },
      },
    });

    const removePreview = await runDirectExcludedSites({
      mode: "remove",
      campaign_ids: [7001],
      sites: ["  bad2.ru  ", "nonexistent.ru"],
      confirm: false,
    });
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(2);
    const removeBody = parseText<{
      dry_run: boolean;
      preview: Array<{
        before_count: number;
        added: string[];
        removed: string[];
        after_count: number;
      }>;
    }>(removePreview);
    expect(removeBody.dry_run).toBe(true);
    expect(removeBody.preview[0]).toMatchObject({
      before_count: 3,
      added: [],
      removed: ["Bad2.RU"],
      after_count: 2,
    });
  });

  it("blocks writes when resulting excluded sites exceed 1,000 per campaign", async () => {
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";

    const existing999 = Array.from({ length: 999 }, (_, i) => `site-${i}.ru`);
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          Campaigns: [
            {
              Id: 7001,
              Name: "Full RSYA",
              Type: "UNIFIED_CAMPAIGN",
              ExcludedSites: { Items: existing999 },
            },
          ],
        },
      },
    });

    const res = await runDirectExcludedSites({
      mode: "append",
      campaign_ids: [7001],
      sites: ["extra-1.ru", "extra-2.ru"],
      confirm: true,
    });

    expect(res.isError).toBe(true);
    // Only the initial Campaigns.get was executed; 0 write calls
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);

    const body = parseText<{
      ok: boolean;
      error: string;
      max_sites: number;
      offending_campaigns: Array<{
        campaign_id: number;
        before_count: number;
        after_count: number;
        excess: number;
      }>;
    }>(res);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("EXCLUDED_SITES_CAP_EXCEEDED");
    expect(body.max_sites).toBe(1000);
    expect(body.offending_campaigns).toEqual([
      {
        campaign_id: 7001,
        name: "Full RSYA",
        type: "UNIFIED_CAMPAIGN",
        before_count: 999,
        after_count: 1001,
        excess: 1,
      },
    ]);
  });

  it("enforces confirm gate and routes UNIFIED_CAMPAIGN to v501 and TEXT_CAMPAIGN to v5 on live write", async () => {
    // 1. Missing env flags with confirm=true returns ConfirmGateError without writing
    mockExecuteApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        result: {
          Campaigns: [
            {
              Id: 7001,
              Name: "EPK RSYA",
              Type: "UNIFIED_CAMPAIGN",
              ExcludedSites: { Items: ["old.ru"] },
            },
          ],
        },
      },
    });

    const gateRes = await runDirectExcludedSites({
      mode: "append",
      campaign_ids: [7001],
      sites: ["new.ru"],
      confirm: true,
    });
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(1);
    const gateBody = parseText<{ ok: boolean; error: string }>(gateRes);
    expect(gateBody.ok).toBe(false);
    expect(gateBody.error).toBe("MISSING_GLOBAL_FLAG");

    // 2. Live write with flags set routes UNIFIED_CAMPAIGN -> v501 and TEXT_CAMPAIGN -> v5
    process.env.OHMY_SEO_ALLOW_LIVE_MUTATIONS = "true";
    process.env.YANDEX_DIRECT_ALLOW_LIVE_MUTATIONS = "true";
    mockExecuteApiCall.mockReset();

    mockExecuteApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            Campaigns: [
              {
                Id: 7001,
                Name: "EPK RSYA",
                Type: "UNIFIED_CAMPAIGN",
                ExcludedSites: { Items: ["old.ru"] },
              },
              {
                Id: 7002,
                Name: "Classic RSYA",
                Type: "TEXT_CAMPAIGN",
                ExcludedSites: { Items: ["classic-old.ru"] },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            UpdateResults: [{ Id: 7001, Errors: [], Warnings: [] }],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          result: {
            UpdateResults: [
              {
                Id: 7002,
                Errors: [],
                Warnings: [{ Code: 10001, Message: "Minor domain warning" }],
              },
            ],
          },
        },
      });

    const liveRes = await runDirectExcludedSites({
      mode: "append",
      campaign_ids: [7001, 7002],
      sites: ["  BAD-SITE.RU  "],
      confirm: true,
    });

    expect(liveRes.isError).toBeUndefined();
    expect(mockExecuteApiCall).toHaveBeenCalledTimes(3);

    const v501Call = mockExecuteApiCall.mock.calls[1]![0];
    expect(v501Call.endpoint).toBe("/json/v501/campaigns");
    expect(v501Call.body).toEqual({
      method: "update",
      params: {
        Campaigns: [{ Id: 7001, ExcludedSites: { Items: ["old.ru", "bad-site.ru"] } }],
      },
    });

    const v5Call = mockExecuteApiCall.mock.calls[2]![0];
    expect(v5Call.endpoint).toBe("/json/v5/campaigns");
    expect(v5Call.body).toEqual({
      method: "update",
      params: {
        Campaigns: [{ Id: 7002, ExcludedSites: { Items: ["classic-old.ru", "bad-site.ru"] } }],
      },
    });

    const liveBody = parseText<{
      mode: string;
      ok: boolean;
      results: Array<{
        campaign_id: number;
        endpoint: string;
        ok: boolean;
        Warnings: Array<{ Code: number }>;
      }>;
    }>(liveRes);

    expect(liveBody.ok).toBe(true);
    expect(liveBody.results[0]).toMatchObject({
      campaign_id: 7001,
      endpoint: "/json/v501/campaigns",
      ok: true,
    });
    expect(liveBody.results[1]).toMatchObject({
      campaign_id: 7002,
      endpoint: "/json/v5/campaigns",
      ok: true,
      Warnings: [{ Code: 10001, Message: "Minor domain warning" }],
    });
  });
});
