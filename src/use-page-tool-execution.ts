"use client";

import { useEffect, useRef, useState } from "react";
import { encodePageToolResult, usePageToolsStore, type PageToolHandler, type PageToolInvocation } from "./page-tools.js";
import { activeToolsWithSubAgents, type SubAgent, type TimelineItem } from "./timeline.js";

const NO_SUB_AGENTS: SubAgent[] = [];

type SubmitResult = (toolCallId: string, content: string) => Promise<void>;

async function execute(handler: PageToolHandler, invocation: PageToolInvocation): Promise<string> {
  try {
    return encodePageToolResult(await handler(invocation));
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Executes each pending page tool call once per mount, only after complete
 * history is available, and submits its result. ConversationsPanel runs this
 * itself; custom thread UIs built from useConversation call it with the
 * thread timeline, whether history is ready, and setToolCallContent. Pass
 * the hook's subAgents as well so a sub-agent's page tool call runs even
 * after the conversation's agent has spoken again. Returns a delivery error
 * message, or null.
 */
export function usePageToolExecution(
  timeline: TimelineItem[],
  enabled: boolean,
  submit: SubmitResult,
  subAgents: SubAgent[] = NO_SUB_AGENTS,
): string | null {
  const store = usePageToolsStore();
  const executed = useRef(new Set<string>());
  const [error, setError] = useState<{ submit: SubmitResult; message: string } | null>(null);

  useEffect(() => {
    if (!store || !enabled) return;
    for (const item of activeToolsWithSubAgents(timeline, subAgents)) {
      if (item.status !== "running" || !item.tool || executed.current.has(item.toolCallId)) continue;
      const handler = store.resolve(item.tool);
      if (!handler) continue;
      executed.current.add(item.toolCallId);
      const { toolCallId, tool, args } = item;
      // A delivery failure must not re-execute the handler or be sent as a tool error.
      void execute(handler, { toolCallId, tool, args })
        .then((content) => submit(toolCallId, content))
        .catch((err: unknown) => {
          setError({
            submit,
            message: `Couldn't deliver the page tool result: ${err instanceof Error ? err.message : String(err)}`,
          });
        });
    }
  }, [timeline, enabled, store, submit, subAgents]);

  return error?.submit === submit ? error.message : null;
}
