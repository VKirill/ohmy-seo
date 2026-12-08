import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createMcpClient,
  logStep,
  parseCommonArgs,
  parseJsonSafe,
  setVerbose,
} from "../../../skills/ohmy-seo-mcp/scripts/lib/mcp-client.mjs";
import {
  formatCsv,
  formatCurrency,
  formatJson,
  formatMarkdownTable,
  formatPct,
  formatSignedDelta,
  writeReportOutput,
} from "../../../skills/ohmy-seo-mcp/scripts/lib/formatters.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setVerbose(false);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseJsonSafe", () => {
  it("preserves 19-digit Yandex Direct ad_id as an exact string while keeping safe ints as numbers", () => {
    const raw = '{"ad_id":1914841739704982433,"campaign_id":123456789,"ctr":0.018604651162790697,"note":"id \\"1914841739704982433\\" stays string","neg":-9007199254740999}';
    const parsed = parseJsonSafe(raw) as Record<string, unknown>;

    expect(parsed.ad_id).toBe("1914841739704982433");
    expect(typeof parsed.ad_id).toBe("string");
    expect(parsed.campaign_id).toBe(123456789);
    expect(typeof parsed.campaign_id).toBe("number");
    expect(parsed.ctr).toBeCloseTo(0.018604651162790697, 15);
    expect(parsed.note).toBe('id "1914841739704982433" stays string');
    expect(parsed.neg).toBe("-9007199254740999");
  });
});

describe("createMcpClient (Streamable HTTP)", () => {
  it("sends required Streamable HTTP headers, JSON-RPC envelope, and preserves 19-digit ad_id", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      const innerPayload = '{"ok":true,"ads":[{"ad_id":1914841739704982433,"clicks":42}]}';
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: innerPayload }],
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createMcpClient({
      url: "https://mcp.example.test/mcp",
      token: "ohmy_secret_token_abc123",
    });
    expect(client.transport).toBe("http");

    const result = (await client.callTool("yandex_direct_analytics", {
      preset: "ads",
      date_from: "2026-01-01",
      date_to: "2026-01-07",
    })) as { ok: boolean; ads: Array<{ ad_id: string; clicks: number }> };

    expect(result.ok).toBe(true);
    expect(result.ads[0]!.ad_id).toBe("1914841739704982433");
    expect(result.ads[0]!.clicks).toBe(42);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [reqUrl, reqInit] = fetchMock.mock.calls[0]!;
    expect(reqUrl).toBe("https://mcp.example.test/mcp");
    expect(reqInit?.method).toBe("POST");
    expect(reqInit?.headers).toEqual({
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer ohmy_secret_token_abc123",
    });

    const sentBody = JSON.parse(reqInit?.body as string);
    expect(sentBody).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "yandex_direct_analytics",
        arguments: {
          preset: "ads",
          date_from: "2026-01-01",
          date_to: "2026-01-07",
        },
      },
    });

    await client.close();
  });

  it("parses text/event-stream (SSE) responses including keepalives and big-int IDs", async () => {
    const sseBody = [
      ": keepalive",
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"ad_id\\":1914841739704982433}"}]}}',
      "",
    ].join("\n");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
    );

    const client = createMcpClient({ url: "https://mcp.example.test/mcp", token: "ohmy_test" });
    const res = (await client.callTool("yandex_direct_get_ads", {})) as { ad_id: string };
    expect(res.ad_id).toBe("1914841739704982433");
  });

  it("retries HTTP 429 honoring Retry-After header before succeeding", async () => {
    const slept: number[] = [];
    const responses = [
      new Response(JSON.stringify({ error: "rate_limit" }), {
        status: 429,
        headers: { "Retry-After": "2", "Content-Type": "application/json" },
      }),
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"ok":true}' }] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ];

    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal("fetch", fetchMock);

    const client = createMcpClient({
      url: "https://mcp.example.test/mcp",
      token: "ohmy_test",
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    });

    const res = await client.callTool("yandex_direct_account_health", {});
    expect(res).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([2000]);
  });

  it("auto-polls pending: true responses reusing the exact report_name", async () => {
    const slept: number[] = [];
    const seenArgs: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const rpc = JSON.parse(init?.body as string);
      seenArgs.push(rpc.params.arguments);

      if (seenArgs.length === 1) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: false,
                    pending: true,
                    report_name: "rep-stable-42",
                    retry_after_ms: 1500,
                  }),
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  pending: false,
                  report_name: "rep-stable-42",
                  rows: [{ Clicks: "15" }],
                }),
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createMcpClient({
      url: "https://mcp.example.test/mcp",
      token: "ohmy_test",
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    });

    const res = (await client.callTool("yandex_direct_analytics", { preset: "campaigns" })) as {
      ok: boolean;
      report_name: string;
      rows: Array<{ Clicks: string }>;
    };

    expect(res.ok).toBe(true);
    expect(res.report_name).toBe("rep-stable-42");
    expect(res.rows).toEqual([{ Clicks: "15" }]);
    expect(slept).toEqual([1500]);
    expect(seenArgs).toEqual([
      { preset: "campaigns" },
      { preset: "campaigns", report_name: "rep-stable-42" },
    ]);
  });

  it("respects autoPollPending: false and surfaces tool errors cleanly", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const rpc = JSON.parse(init?.body as string);
      if (rpc.params.name === "pending_tool") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ pending: true, report_name: "r-1", retry_after_ms: 5000 }) }],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            isError: true,
            content: [{ type: "text", text: "Account not found" }],
          },
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createMcpClient({ url: "https://mcp.example.test/mcp", token: "ohmy_test" });

    const pendingRes = await client.callTool("pending_tool", {}, { autoPollPending: false });
    expect(pendingRes).toEqual({ pending: true, report_name: "r-1", retry_after_ms: 5000 });

    await expect(client.callTool("failing_tool", {})).rejects.toThrow("Tool failing_tool failed: Account not found");
    const allowedErr = await client.callTool("failing_tool", {}, { allowError: true });
    expect(allowedErr).toMatchObject({ isError: true, error: "Account not found" });
  });

  it("supports listTools over HTTP", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const rpc = JSON.parse(init?.body as string);
        expect(rpc.method).toBe("tools/list");
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "yandex_direct_account_health" }] },
          }),
          { status: 200 },
        );
      }),
    );

    const client = createMcpClient({ url: "https://mcp.example.test/mcp", token: "ohmy_test" });
    const tools = await client.listTools();
    expect(tools).toEqual([{ name: "yandex_direct_account_health" }]);
  });

  it("retries 502/503 and enforces maxPollWaitMs on persistent pending responses", async () => {
    const slept: number[] = [];
    const pendingResponse = (id: number) =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify({ pending: true, report_name: "slow-rep", retry_after_ms: 400 }) }] },
        }),
        { status: 200 },
      );

    const responses = [
      new Response("bad gateway", { status: 502 }),
      new Response("unavailable", { status: 503 }),
      pendingResponse(1),
      pendingResponse(2),
      pendingResponse(3),
    ];

    vi.stubGlobal("fetch", vi.fn(async () => responses.shift()!));

    const client = createMcpClient({
      url: "https://mcp.example.test/mcp",
      token: "ohmy_test",
      retryDelayMs: 10,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    });

    await expect(
      client.callTool("yandex_direct_analytics", {}, { maxPollWaitMs: 500 }),
    ).rejects.toThrow(/stayed pending after 500ms/);

    expect(slept).toEqual([10, 20, 400, 100]);
  });
});

describe("createMcpClient (local stdio transport)", () => {
  it("performs initialize -> notifications/initialized -> tools/call -> close against a child process", async () => {
    const dir = makeTempDir("mcp-stdio-mock-");
    const serverPath = join(dir, "mock-mcp-server.mjs");

    writeFileSync(
      serverPath,
      `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "notifications/initialized") {
    initialized = true;
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "echo_ad" }] }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const payload = '{"initialized":' + initialized + ',"ad_id":1914841739704982433,"arg":"' + (msg.params.arguments.tag || "") + '"}';
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: payload }] }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const client = createMcpClient({
      stdio: true,
      serverCmd: `${process.execPath} "${serverPath}"`,
    });
    expect(client.transport).toBe("stdio");

    const tools = await client.listTools();
    expect(tools).toEqual([{ name: "echo_ad" }]);

    const result = (await client.callTool("echo_ad", { tag: "smoke" })) as {
      initialized: boolean;
      ad_id: string;
      arg: string;
    };
    expect(result).toEqual({
      initialized: true,
      ad_id: "1914841739704982433",
      arg: "smoke",
    });

    await client.close();
  });
});

describe("parseCommonArgs", () => {
  it("parses standard flags, CSV lists, defaults, and extraOptions", () => {
    const parsed = parseCommonArgs(
      [
        "--account",
        "main-acc",
        "--client-login",
        "agency-client",
        "--from",
        "2026-01-01",
        "--to",
        "2026-01-31",
        "--compare-from",
        "2025-12-01",
        "--compare-to",
        "2025-12-31",
        "--campaigns",
        "101, 102",
        "--counter-id",
        "555666",
        "--goals",
        "1,2,3",
        "--format",
        "csv",
        "--out",
        "/tmp/report.csv",
        "--stdio",
        "--apply",
        "--confirm",
        "--verbose",
        "--target-volume",
        "85",
      ],
      { "target-volume": { type: "string" } },
    );

    expect(parsed).toMatchObject({
      account: "main-acc",
      clientLogin: "agency-client",
      from: "2026-01-01",
      to: "2026-01-31",
      compareFrom: "2025-12-01",
      compareTo: "2025-12-31",
      campaigns: ["101", "102"],
      counterId: "555666",
      goals: ["1", "2", "3"],
      format: "csv",
      out: "/tmp/report.csv",
      stdio: true,
      apply: true,
      confirm: true,
      verbose: true,
      help: false,
      targetVolume: "85",
    });
  });

  it("defaults format to md and rejects invalid format values", () => {
    expect(parseCommonArgs([]).format).toBe("md");
    expect(() => parseCommonArgs(["--format", "xml"])).toThrow(/Invalid --format/);
  });
});

describe("formatters", () => {
  it("renders aligned Markdown tables with escaped pipes and em-dashes for null/undefined", () => {
    const table = formatMarkdownTable(
      ["Campaign", "Spend", "Notes"],
      [
        ["Brand | Search", 1250, null],
        ["Retargeting", undefined, "line1\nline2"],
      ],
      { align: ["left", "right", "left"] },
    );

    const lines = table.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("| Campaign        | Spend | Notes       |");
    expect(lines[1]).toBe("| --------------- | ----: | ----------- |");
    expect(lines[2]).toBe("| Brand \\| Search |  1250 | —           |");
    expect(lines[3]).toBe("| Retargeting     |     — | line1 line2 |");
  });

  it("formats RFC 4180 CSV with strict quoting and optional UTF-8 BOM", () => {
    const withBom = formatCsv(
      ["Query", "Note"],
      [
        ['buy "shoes", fast', "ok"],
        ["multi\nline", null],
      ],
    );
    expect(withBom.startsWith("\uFEFF")).toBe(true);
    expect(withBom.slice(1)).toBe(
      'Query,Note\n"buy ""shoes"", fast",ok\n"multi\nline",',
    );

    const noBom = formatCsv(["A"], [["plain"]], { bom: false });
    expect(noBom).toBe("A\nplain");
  });

  it("formats currency, percentages, signed deltas, and JSON", () => {
    expect(formatCurrency(1234.5, "RUB")).toBe("1,234.50 ₽");
    expect(formatCurrency(-99, "USD")).toBe("-99.00 $");
    expect(formatCurrency(null)).toBe("—");
    expect(formatPct(12.345)).toBe("12.35%");
    expect(formatSignedDelta(15, "%")).toBe("+15%");
    expect(formatSignedDelta(-3.456, " pp")).toBe("-3.46 pp");
    expect(formatSignedDelta(0, "%")).toBe("0%");
    expect(formatJson({ a: 1 }, { pretty: false })).toBe('{"a":1}');
  });

  it("writes report output to nested outPath or stdout", () => {
    const dir = makeTempDir("report-out-");
    const target = join(dir, "nested", "audit.md");
    writeReportOutput("# Audit\n", target);
    expect(readFileSync(target, "utf8")).toBe("# Audit\n");

    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    writeReportOutput("hello stdout");
    expect(stdoutSpy).toHaveBeenCalledWith("hello stdout\n");
  });
});

describe("logging and secret redaction", () => {
  it("writes diagnostics only to stderr and never leaks bearer tokens", async () => {
    const secret = "ohmy_super_secret_key_98765";
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(`Unauthorized for Bearer ${secret}`, { status: 401 })),
    );

    const client = createMcpClient({
      url: "https://mcp.example.test/mcp",
      token: secret,
    });

    await expect(client.callTool("yandex_direct_account_health", {})).rejects.toThrow();

    setVerbose(true);
    logStep("test", "debug", `Sending Authorization: Bearer ${secret}`, {
      token: secret,
      nested: { apiKey: secret, note: `key=${secret}` },
    });

    const stderrAll = stderrChunks.join("");
    expect(stderrAll).toContain("[ohmy-seo-script][test] DEBUG");
    expect(stderrAll).toContain("[REDACTED]");
    expect(stderrAll).not.toContain(secret);
    expect(stdoutSpy).not.toHaveBeenCalled();
  });
});
