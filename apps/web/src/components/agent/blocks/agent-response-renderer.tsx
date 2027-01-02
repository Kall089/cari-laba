"use client";

import { agentResponseBlockSchema, type AgentResponseBlock } from "@carilaba/domain";

import {
  AgentDataTable,
  AgentInsightList,
  AgentMetricGrid,
  AgentRankedList,
  AgentRecommendationCard,
  AgentTextBlock,
  AgentWarningBlock,
} from "@/components/agent/blocks/agent-blocks";
import { AgentChartBlock } from "@/components/agent/blocks/agent-chart-block";

/**
 * Schema-driven dynamic response renderer (`§F`).
 *
 * Defensively validates every block against `agentResponseBlockSchema` so invalid or unknown
 * payloads are safely ignored rather than crashing the UI, and never renders raw HTML/SVG strings.
 */
export function AgentResponseRenderer({
  blocks,
}: {
  readonly blocks: readonly AgentResponseBlock[] | readonly unknown[];
}) {
  const validatedBlocks: AgentResponseBlock[] = [];
  for (const raw of blocks) {
    const parsed = agentResponseBlockSchema.safeParse(raw);
    if (parsed.success) {
      validatedBlocks.push(parsed.data);
    }
  }

  if (validatedBlocks.length === 0) {
    return null;
  }

  return (
    <div className="mt-3.5 space-y-3.5" data-testid="agent-dynamic-blocks">
      {validatedBlocks.map((block, index) => {
        const key = `${block.type}-${index}`;
        switch (block.type) {
          case "TEXT":
            return <AgentTextBlock key={key} block={block} />;
          case "HEADING":
            return block.level === 2 ? (
              <h2 key={key} className="pt-1 text-base leading-6 font-bold text-text-primary">
                {block.text}
              </h2>
            ) : (
              <h3 key={key} className="pt-0.5 text-sm leading-5 font-bold text-text-primary">
                {block.text}
              </h3>
            );
          case "METRIC_GRID":
            return <AgentMetricGrid key={key} block={block} />;
          case "CHART":
            return <AgentChartBlock key={key} block={block} />;
          case "DATA_TABLE":
            return <AgentDataTable key={key} block={block} />;
          case "RANKED_LIST":
            return <AgentRankedList key={key} block={block} />;
          case "INSIGHT_LIST":
            return <AgentInsightList key={key} block={block} />;
          case "RECOMMENDATION":
            return <AgentRecommendationCard key={key} block={block} />;
          case "WARNING":
            return <AgentWarningBlock key={key} block={block} />;
        }
      })}
    </div>
  );
}
