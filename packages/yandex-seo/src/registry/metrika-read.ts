import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DirectMetrikaReconcileInputSchema,
  runDirectMetrikaReconcile,
} from "../tools/direct-metrika-reconcile.js";
import {
  MetrikaDirectReportInputSchema,
  runMetrikaDirectReport,
} from "../tools/metrika-direct-report.js";
import {
  MetrikaListGoalsInputSchema,
  runMetrikaListGoals,
} from "../tools/metrika-list-goals.js";
import { READ_ONLY } from "./_shared.js";

export function registerMetrikaRead(server: McpServer): void {
  server.registerTool(
    "yandex_metrika_list_goals",
    {
      title: "Yandex Metrika — List Counter Goals",
      description:
        "List goals configured on a Yandex Metrika counter via Management v1, with optional case-insensitive " +
        "substring filtering by goal name or type. Use this to discover goal_ids before running Direct or Metrika " +
        "conversion reports or linking PriorityGoals. Read-only.",
      inputSchema: MetrikaListGoalsInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runMetrikaListGoals(args),
  );

  server.registerTool(
    "yandex_metrika_direct_report",
    {
      title: "Yandex Metrika — Behavioral & Conversion Report for Direct Traffic",
      description:
        "Query Yandex Metrika Stat v1 behavioral and conversion metrics specifically for Yandex Direct traffic " +
        "(visits, bounceRate, pageDepth, avgVisitDurationSeconds, and per-goal reaches/conversion_rate). " +
        "Supports slices: date, campaign, landing_page, device, geo, goal. Prefer over raw yandex_metrika_api " +
        "when analyzing Direct post-click engagement. Read-only.",
      inputSchema: MetrikaDirectReportInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runMetrikaDirectReport(args),
  );

  server.registerTool(
    "yandex_direct_metrika_reconcile",
    {
      title: "Yandex Direct + Metrika — Cross-Platform Tracking Reconciliation",
      description:
        "Reconcile Yandex Direct clicks and conversions against Yandex Metrika visits and goal reaches over a date " +
        "window. Automatically resolves linked CounterIds from Direct campaigns when counter_id is omitted, " +
        "supports separate direct_account / metrika_account labels, and detects tracking cliffs (sudden drops " +
        "in visit-to-click ratio) and conversion discrepancies. Read-only.",
      inputSchema: DirectMetrikaReconcileInputSchema.shape,
      annotations: READ_ONLY,
    },
    async (args) => runDirectMetrikaReconcile(args),
  );
}
