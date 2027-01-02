import { z } from "zod";

/**
 * Dynamic Response Composition & Conversational Context Contracts.
 *
 * Backward-compatible extension to `AgentResponseSummaryEventPayload` (`schemaVersion: 1`):
 * - Every content block is strictly typed via discriminated union (`.strict()`).
 * - Zero raw HTML, SVG source, JavaScript, or arbitrary executable markup allowed.
 * - All numeric business values originate strictly from backend tools / domain services
 *   and must pass server-side grounding validation before emission.
 */

export const AGENT_RESPONSE_BLOCK_TYPES = [
  "TEXT",
  "HEADING",
  "METRIC_GRID",
  "CHART",
  "DATA_TABLE",
  "RANKED_LIST",
  "INSIGHT_LIST",
  "RECOMMENDATION",
  "WARNING",
] as const;

export type AgentResponseBlockType = (typeof AGENT_RESPONSE_BLOCK_TYPES)[number];

export const AGENT_CHART_TYPES = [
  "LINE",
  "BAR",
  "HORIZONTAL_BAR",
  "PIE",
  "DONUT",
  "AREA",
  "MULTI_SERIES",
] as const;

export type AgentChartType = (typeof AGENT_CHART_TYPES)[number];

export const AGENT_VALUE_FORMATS = ["IDR", "PERCENT", "COUNT", "TEXT"] as const;
export type AgentValueFormat = (typeof AGENT_VALUE_FORMATS)[number];

export const AGENT_CHART_VALUE_FORMATS = ["IDR", "PERCENT", "COUNT"] as const;
export type AgentChartValueFormat = (typeof AGENT_CHART_VALUE_FORMATS)[number];

export const AGENT_SEMANTIC_TONES = ["default", "good", "thin", "warn", "danger", "info"] as const;
export type AgentSemanticTone = (typeof AGENT_SEMANTIC_TONES)[number];

export const AGENT_CHART_SERIES_TONES = [
  "good",
  "thin",
  "unsure",
  "loss",
  "cost",
  "fee",
  "step1",
  "step2",
  "step3",
  "step4",
] as const;
export type AgentChartSeriesTone = (typeof AGENT_CHART_SERIES_TONES)[number];

const BLOCK_MVP_TOOL_ENUM = z.enum([
  "get_products",
  "get_sales_summary",
  "get_cost_config",
  "calculate_margins",
  "recommend_price",
  "propose_price_change",
  "get_proposal_status",
  "get_activity",
]);

const scalarDatumSchema = z.union([z.string().max(240), z.number().finite(), z.null()]);
const tableCellSchema = z.union([z.string().max(300), z.number().finite(), z.boolean(), z.null()]);

export const agentTextBlockSchema = z
  .object({
    type: z.literal("TEXT"),
    content: z.string().trim().min(1).max(3000),
    emphasis: z.enum(["normal", "lead", "muted"]).optional(),
  })
  .strict();

export type AgentTextBlock = z.infer<typeof agentTextBlockSchema>;

export const agentHeadingBlockSchema = z
  .object({
    type: z.literal("HEADING"),
    level: z.union([z.literal(2), z.literal(3)]),
    text: z.string().trim().min(1).max(200),
  })
  .strict();

export type AgentHeadingBlock = z.infer<typeof agentHeadingBlockSchema>;

export const agentMetricItemSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    label: z.string().trim().min(1).max(120),
    /** Exact numeric string (IDR integer or decimal rate/count) or null when missing (`null !== "0"`). */
    value: z.string().trim().min(1).max(80).nullable(),
    formattedValue: z.string().trim().min(1).max(120),
    unit: z.enum(AGENT_VALUE_FORMATS),
    delta: z.string().trim().min(1).max(80).optional(),
    tone: z.enum(AGENT_SEMANTIC_TONES).optional(),
    estimated: z.boolean().optional(),
    missing: z.boolean().optional(),
    sourceRef: z.string().trim().min(1).max(120),
  })
  .strict();

export type AgentMetricItem = z.infer<typeof agentMetricItemSchema>;

export const agentMetricGridBlockSchema = z
  .object({
    type: z.literal("METRIC_GRID"),
    title: z.string().trim().min(1).max(160).optional(),
    items: z.array(agentMetricItemSchema).min(1).max(8),
  })
  .strict();

export type AgentMetricGridBlock = z.infer<typeof agentMetricGridBlockSchema>;

export const agentChartSeriesSchema = z
  .object({
    key: z.string().trim().min(1).max(60),
    label: z.string().trim().min(1).max(100),
    format: z.enum(AGENT_CHART_VALUE_FORMATS),
    tone: z.enum(AGENT_CHART_SERIES_TONES).optional(),
  })
  .strict();

export type AgentChartSeries = z.infer<typeof agentChartSeriesSchema>;

export const agentChartProvenanceSchema = z
  .object({
    sourceTools: z.array(BLOCK_MVP_TOOL_ENUM).min(1).max(8),
    totalReconciledCount: z.number().int().min(0),
    isEstimated: z.boolean().optional(),
    isStale: z.boolean().optional(),
    note: z.string().trim().min(1).max(300).optional(),
  })
  .strict();

export type AgentChartProvenance = z.infer<typeof agentChartProvenanceSchema>;

export const agentChartBlockSchema = z
  .object({
    type: z.literal("CHART"),
    chartType: z.enum(AGENT_CHART_TYPES),
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(400).optional(),
    xKey: z.string().trim().min(1).max(60),
    xLabel: z.string().trim().min(1).max(80).optional(),
    yLabel: z.string().trim().min(1).max(80).optional(),
    valueFormat: z.enum(AGENT_CHART_VALUE_FORMATS),
    unit: z.string().trim().min(1).max(40),
    periodLabel: z.string().trim().min(1).max(80).optional(),
    series: z.array(agentChartSeriesSchema).min(1).max(6),
    data: z
      .array(z.record(z.string().min(1).max(60), scalarDatumSchema))
      .min(1)
      .max(30),
    provenance: agentChartProvenanceSchema,
    accessibleSummary: z.string().trim().min(1).max(500),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.chartType === "LINE" || val.chartType === "AREA") && val.data.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["data"],
        message: "Grafik LINE/AREA memerlukan minimal 2 titik data historis terverifikasi.",
      });
    }
    if (val.chartType === "MULTI_SERIES" && val.series.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["series"],
        message: "Grafik MULTI_SERIES memerlukan minimal 2 seri yang sebanding.",
      });
    }
    const seriesFormats = new Set(val.series.map((s) => s.format));
    if (seriesFormats.size > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["series"],
        message: "Grafik tidak boleh mencampur satuan atau format nilai berbeda dalam satu sumbu.",
      });
    }
  });

export type AgentChartBlock = z.infer<typeof agentChartBlockSchema>;

export const agentDataTableColumnSchema = z
  .object({
    key: z.string().trim().min(1).max(60),
    label: z.string().trim().min(1).max(100),
    type: z.enum(["TEXT", "IDR", "PERCENT", "COUNT", "STATUS"]),
    align: z.enum(["left", "right"]).optional(),
  })
  .strict();

export type AgentDataTableColumn = z.infer<typeof agentDataTableColumnSchema>;

export const agentDataTableBlockSchema = z
  .object({
    type: z.literal("DATA_TABLE"),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().min(1).max(400).optional(),
    columns: z.array(agentDataTableColumnSchema).min(1).max(10),
    rows: z.array(z.record(z.string().min(1).max(60), tableCellSchema)).max(50),
    totalRow: z.record(z.string().min(1).max(60), scalarDatumSchema).optional(),
    provenance: z
      .object({
        sourceTools: z.array(BLOCK_MVP_TOOL_ENUM).min(1).max(8),
        totalRowCount: z.number().int().min(0),
        truncated: z.boolean().optional(),
        note: z.string().trim().min(1).max(300).optional(),
      })
      .strict(),
    initialVisibleRows: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export type AgentDataTableBlock = z.infer<typeof agentDataTableBlockSchema>;

export const agentRankedListItemSchema = z
  .object({
    rank: z.number().int().min(1).max(50),
    id: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(200),
    sublabel: z.string().trim().min(1).max(200).optional(),
    formattedValue: z.string().trim().min(1).max(100),
    numericValue: z.string().trim().min(1).max(80).nullable(),
    valueFormat: z.enum(AGENT_CHART_VALUE_FORMATS),
    tone: z.enum(AGENT_SEMANTIC_TONES).optional(),
    estimated: z.boolean().optional(),
    badge: z.string().trim().min(1).max(60).optional(),
  })
  .strict();

export type AgentRankedListItem = z.infer<typeof agentRankedListItemSchema>;

export const agentRankedListBlockSchema = z
  .object({
    type: z.literal("RANKED_LIST"),
    title: z.string().trim().min(1).max(200).optional(),
    metricLabel: z.string().trim().min(1).max(80),
    items: z.array(agentRankedListItemSchema).min(1).max(30),
  })
  .strict();

export type AgentRankedListBlock = z.infer<typeof agentRankedListBlockSchema>;

export const agentInsightItemSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    label: z.string().trim().min(1).max(160),
    detail: z.string().trim().min(1).max(500),
    tone: z.enum(["info", "good", "warn", "danger"]).optional(),
  })
  .strict();

export type AgentInsightItem = z.infer<typeof agentInsightItemSchema>;

export const agentInsightListBlockSchema = z
  .object({
    type: z.literal("INSIGHT_LIST"),
    title: z.string().trim().min(1).max(200).optional(),
    items: z.array(agentInsightItemSchema).min(1).max(10),
  })
  .strict();

export type AgentInsightListBlock = z.infer<typeof agentInsightListBlockSchema>;

export const agentRecommendationItemSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    listingId: z.string().uuid().optional(),
    label: z.string().trim().min(1).max(200),
    sublabel: z.string().trim().min(1).max(200).optional(),
    currentPrice: z.string().trim().min(1).max(60).optional(),
    targetPrice: z.string().trim().min(1).max(60).optional(),
    currentMargin: z.string().trim().min(1).max(40).optional(),
    targetMargin: z.string().trim().min(1).max(40).optional(),
    monthlyDelta: z.string().trim().min(1).max(80).nullable().optional(),
    reason: z.string().trim().min(1).max(400),
    estimated: z.boolean().optional(),
    status: z.enum(["READY", "TARGET_MET", "REJECTED", "ACTION_REQUIRED"]).optional(),
  })
  .strict();

export type AgentRecommendationItem = z.infer<typeof agentRecommendationItemSchema>;

export const agentRecommendationBlockSchema = z
  .object({
    type: z.literal("RECOMMENDATION"),
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(500),
    isSimulation: z.boolean(),
    items: z.array(agentRecommendationItemSchema).min(1).max(15),
    disclaimer: z.string().trim().min(1).max(500),
  })
  .strict();

export type AgentRecommendationBlock = z.infer<typeof agentRecommendationBlockSchema>;

export const agentWarningBlockSchema = z
  .object({
    type: z.literal("WARNING"),
    tone: z.enum(["warn", "danger", "info"]),
    title: z.string().trim().min(1).max(200),
    items: z.array(z.string().trim().min(1).max(400)).min(1).max(10),
  })
  .strict();

export type AgentWarningBlock = z.infer<typeof agentWarningBlockSchema>;

export const agentResponseBlockSchema = z.discriminatedUnion("type", [
  agentTextBlockSchema,
  agentHeadingBlockSchema,
  agentMetricGridBlockSchema,
  agentChartBlockSchema,
  agentDataTableBlockSchema,
  agentRankedListBlockSchema,
  agentInsightListBlockSchema,
  agentRecommendationBlockSchema,
  agentWarningBlockSchema,
]);

export type AgentResponseBlock = z.infer<typeof agentResponseBlockSchema>;

export const MAX_RESPONSE_BLOCKS = 16;

// ============================================================================
// Conversational Context Continuity Contracts (Bounded, Workspace-Isolated)
// ============================================================================

export const agentConversationEntityRefSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(200),
    kind: z.enum(["product", "listing", "connection", "proposal"]),
    productId: z.string().uuid().optional(),
    listingId: z.string().uuid().optional(),
    connectionId: z.string().uuid().optional(),
    provider: z.string().trim().min(1).max(60).optional(),
    rankHint: z.enum(["highest_margin", "lowest_margin", "incomplete_cost", "focus"]).optional(),
  })
  .strict();

export type AgentConversationEntityRef = z.infer<typeof agentConversationEntityRefSchema>;

export const agentConversationStateSchema = z
  .object({
    referencedEntities: z.array(agentConversationEntityRefSchema).max(20),
    lastRecommendationIds: z.array(z.string().uuid()).max(10),
    lastProposalId: z.string().uuid().nullable(),
    lastMetricFocus: z
      .enum([
        "margin",
        "cost",
        "sales",
        "price",
        "store_comparison",
        "proposal",
        "catalog",
        "general",
      ])
      .nullable(),
    lastPricingMode: z.enum(["TARGET_MARGIN", "EXPLICIT_PRICE", "RELATIVE_PRICE"]).nullable(),
    lastTargetMarginPct: z.string().trim().max(24).nullable().optional(),
    lastSummaryExcerpt: z.string().trim().max(500).nullable(),
  })
  .strict();

export type AgentConversationState = z.infer<typeof agentConversationStateSchema>;

/**
 * Compacted persistent working memory for long multi-turn conversations (15–20+ turns).
 * Stored in `agent_conversations.compacted_summary` (JSONB) and merged into Gemini context
 * as a single compact block instead of re-sending full raw history on every turn.
 */
export const agentCompactedMemorySchema = z
  .object({
    compactedTurnCount: z.number().int().min(0).max(500),
    topicSummary: z.string().trim().max(900),
    activeEntities: z.array(agentConversationEntityRefSchema).max(15),
    activeTargetMarginPct: z.string().trim().max(24).nullable(),
    activePricingMode: z.enum(["TARGET_MARGIN", "EXPLICIT_PRICE", "RELATIVE_PRICE"]).nullable(),
    assumptions: z.array(z.string().trim().min(1).max(200)).max(6),
    decisions: z.array(z.string().trim().min(1).max(200)).max(6),
    lastProposalId: z.string().uuid().nullable(),
    lastRecommendationIds: z.array(z.string().uuid()).max(10),
    lastMetricFocus: z
      .enum([
        "margin",
        "cost",
        "sales",
        "price",
        "store_comparison",
        "proposal",
        "catalog",
        "general",
      ])
      .nullable(),
    updatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

export type AgentCompactedMemory = z.infer<typeof agentCompactedMemorySchema>;

export interface AgentConversationTurnRecord {
  readonly runId: string;
  readonly mode: "FIXED" | "AGENT";
  readonly userMessage: string | null;
  readonly assistantTitle: string | null;
  readonly assistantSummary: string | null;
  readonly executedTools: readonly string[];
  readonly conversationState: AgentConversationState | null;
  readonly createdAt: Date;
}
