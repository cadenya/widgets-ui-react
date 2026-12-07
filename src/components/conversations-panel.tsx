"use client";

import { Fragment, useState, useSyncExternalStore, type ReactNode } from "react";
import { Box, Button, Callout, Flex, Heading, ScrollArea } from "@radix-ui/themes";
import { ExclamationTriangleIcon, UpdateIcon } from "@radix-ui/react-icons";
import { useConversation, useConversations, useWidgetConfig } from "../hooks.js";
import { usePageToolsStore } from "../page-tools.js";
import { usePageToolExecution } from "../use-page-tool-execution.js";
import { activeSubAgents, activeToolsWithSubAgents, type SubAgent, type ToolItem } from "../timeline.js";
import { resolveToolComponent, type ToolComponentRegistry } from "../tool-registry.js";
import { Composer, type ComposerVariant } from "./composer.js";
import { ConversationList } from "./conversation-list.js";
import { MessageThread } from "./message-thread.js";
import { QueuedMessages } from "./queued-messages.js";
import { SubAgentActivity } from "./sub-agent-activity.js";
import { ToolActivity } from "./tool-activity.js";

const noSubscription = () => () => {};
const noVersion = () => 0;

export interface ConversationsPanelProps {
  /**
   * Custom renderers for tool calls, keyed by the tool's id or external id.
   * A registered component replaces the default activity chip for the call's
   * active lifecycle, receiving the toolCalled payload, its folded status,
   * exposed arguments and result, and a submit callback wired to
   * setToolCallContent (bare tools). Components registered with
   * useToolComponent in a surrounding <PageToolsProvider> also apply; this
   * prop wins for the same tool.
   */
  toolComponents?: ToolComponentRegistry;
  /**
   * Where tool calls render. "activity" (default): the in-flight run shows
   * in a bar above the composer and clears when the agent's next message
   * arrives. "inline": every tool call — a registered component or the
   * default chip — renders in the thread at its position, persists after
   * the reply, and comes back with its arguments and result when the
   * conversation is reopened. Nothing re-executes on reload: page tools
   * only fire for calls still running.
   */
  toolPlacement?: ToolPlacement;
  /**
   * Composer style: "bar" (default) is a full-width footer; "pill" fuses the
   * input and send button into one rounded capsule; "floating" lifts the
   * capsule onto a shadowed card over a matte main area.
   */
  composer?: ComposerVariant;
  /**
   * What the composer does while the agent is responding. true (default):
   * the visitor keeps typing, and messages sent meanwhile are queued for the
   * agent's next reply, listed above the composer where they can be removed
   * until the agent picks them up. false: the composer waits, and the
   * visitor can only send once the agent has finished.
   */
  queueWhileResponding?: boolean;
  /**
   * Stream the agent's reply into the thread as it is generated. Off by
   * default: the reply then appears whole once it is complete.
   */
  streamReplies?: boolean;
  /**
   * Custom bubble colors. Each value is a full CSS background (gradients
   * work) or text color; unset values follow the surrounding Radix Theme.
   * Equivalent to setting the --cdny-bubble-* variables from CSS.
   */
  bubbleColors?: BubbleColors;
  /** Additional class for the panel root (sizing, positioning). */
  className?: string;
}

export type ToolPlacement = "activity" | "inline";

export interface BubbleColors {
  user?: string;
  userText?: string;
  assistant?: string;
  assistantText?: string;
}

/**
 * The accessible name of each sub-agent's group. Two sub-agents of the same
 * agent would otherwise read the same, so repeats are numbered.
 */
function subAgentGroupNames(subAgents: SubAgent[]): string[] {
  const seen = new Map<string, number>();
  return subAgents.map((subAgent) => {
    const name = subAgent.agentName || "Sub-agent";
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name} ${count}`;
  });
}

function bubbleColorStyle(colors: BubbleColors | undefined): Record<string, string> {
  if (!colors) return {};
  const style: Record<string, string> = {};
  if (colors.user) style["--cdny-bubble-user-bg"] = colors.user;
  if (colors.userText) style["--cdny-bubble-user-fg"] = colors.userText;
  if (colors.assistant) style["--cdny-bubble-assistant-bg"] = colors.assistant;
  if (colors.assistantText) style["--cdny-bubble-assistant-fg"] = colors.assistantText;
  return style;
}

/**
 * Full conversation widget: sidebar of past conversations, live message
 * thread, and composer. Drop inside a <CadenyaWidgetProvider>, within a
 * Radix Themes <Theme> — appearance, accent color, radius, and typography
 * all come from the surrounding Theme. The individual pieces
 * (ConversationList, MessageThread, Composer) and hooks are exported for
 * custom layouts.
 */
export function ConversationsPanel({
  toolComponents = {},
  toolPlacement = "activity",
  composer = "bar",
  queueWhileResponding = true,
  streamReplies = false,
  bubbleColors,
  className,
}: ConversationsPanelProps = {}) {
  const config = useWidgetConfig();
  const { conversations, loading: listLoading, error: listError, create, refresh } =
    useConversations();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const {
    timeline,
    subAgents,
    loading: threadLoading,
    error: threadError,
    reconnecting,
    sending,
    responding,
    isWorkerActive,
    conversationState,
    send,
    queuedMessages,
    removeQueuedMessage,
    approveToolCall,
    denyToolCall,
    acceptElicitation,
    declineElicitation,
    setToolCallContent,
    retry,
  } = useConversation(selectedId, { includeDeltas: streamReplies });

  const onSend = async (message: string) => {
    if (selectedId) {
      await send(message, { enqueue: queueWhileResponding });
      return;
    }
    // First message starts the conversation.
    const conversation = await create(message);
    setSelectedId(conversation.id);
  };

  // Components registered in a surrounding <PageToolsProvider> (for example
  // by <WidgetTools>) render calls the toolComponents prop doesn't cover.
  // Subscribing re-renders the panel when one registers after it mounts.
  const pageTools = usePageToolsStore();
  useSyncExternalStore(
    pageTools?.subscribe ?? noSubscription,
    pageTools?.componentsVersion ?? noVersion,
    pageTools?.componentsVersion ?? noVersion,
  );

  const pageToolError = usePageToolExecution(
    timeline,
    selectedId !== null && !threadLoading && !threadError,
    setToolCallContent,
    subAgents,
  );
  const error = listError ?? pageToolError;
  const waitsForReply = selectedId !== null && responding === true;
  const respondingPlaceholder = queueWhileResponding ? "Queue a follow-up…" : "Waiting for the reply…";
  // A sub-agent's open call stays in the bar after the agent speaks again:
  // the agent does not wait for its sub-agents, and the call still needs the
  // visitor.
  const tools = toolPlacement === "activity" ? activeToolsWithSubAgents(timeline, subAgents) : [];
  // The agent's own calls come first; each sub-agent's follow its name.
  const ownTools = tools.filter((item) => !item.origin);
  const runningSubAgents = selectedId
    ? activeSubAgents(subAgents, timeline, { ended: conversationState === "STATE_CLOSED" })
    : [];
  const subAgentGroups = runningSubAgents.map((subAgent) => ({
    subAgent,
    tools: tools.filter((item) => item.origin?.conversationId === subAgent.conversationId),
  }));
  const unnamedTools = tools.filter(
    (item) => item.origin && !runningSubAgents.some((subAgent) => subAgent.conversationId === item.origin?.conversationId),
  );

  // One tool call as its registered component (with the call's folded
  // state and a submit wired to setToolCallContent) or the default chip.
  // The custom wrapper's class names the placement, for embedder CSS.
  const renderToolItem = (item: ToolItem, placement: ToolPlacement): ReactNode => {
    const Custom =
      resolveToolComponent(toolComponents, item.tool) ?? pageTools?.resolveComponent(item.tool);
    if (Custom && item.tool) {
      return (
        <Box
          className={placement === "activity" ? "cdny-activity-custom" : "cdny-thread-tool-custom"}
          width="100%"
        >
          <Custom
            toolCall={{ toolCallId: item.toolCallId, tool: item.tool }}
            status={item.status}
            task={item.task}
            args={item.args}
            result={item.content}
            origin={item.origin}
            submit={(content) => setToolCallContent(item.toolCallId, content)}
          />
        </Box>
      );
    }
    return <ToolActivity item={item} onApprove={approveToolCall} onDeny={denyToolCall} />;
  };

  return (
    <Flex
      className={[
        "cdny-panel",
        composer === "floating" ? "cdny-panel-floating" : "",
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      height="100%"
      minHeight="28rem"
      overflow="hidden"
      style={{
        border: "1px solid var(--gray-a6)",
        borderRadius: "var(--radius-4)",
        background: "var(--color-panel-solid)",
        ...bubbleColorStyle(bubbleColors),
      }}
    >
      <Flex
        className="cdny-panel-sidebar"
        direction="column"
        width="15rem"
        flexShrink="0"
        style={{ borderRight: "1px solid var(--gray-a6)", background: "var(--gray-a2)" }}
      >
        <Box className="cdny-panel-header" px="4" py="3" style={{ borderBottom: "1px solid var(--gray-a6)" }}>
          <Heading as="h2" size="2">
            {config?.displayName ?? "Conversations"}
          </Heading>
        </Box>
        <ScrollArea scrollbars="vertical" className="cdny-list-scroll">
          <ConversationList
            conversations={conversations}
            selectedId={selectedId}
            onSelect={(id) => {
              setSelectedId(id);
              if (id === null) refresh();
            }}
            loading={listLoading}
          />
        </ScrollArea>
      </Flex>

      <Flex className="cdny-panel-main" direction="column" flexGrow="1" minWidth="0">
        {error && (
          <Callout.Root role="alert" color="red" size="1" m="3" mb="0" className="cdny-error">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{error}</Callout.Text>
          </Callout.Root>
        )}
        {threadError && (
          <Callout.Root role="alert" color="red" size="1" m="3" mb="0" className="cdny-error">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{threadError}</Callout.Text>
            <Button size="1" variant="soft" onClick={retry}>
              Retry connection
            </Button>
          </Callout.Root>
        )}
        {reconnecting && (
          <Callout.Root role="status" color="amber" size="1" m="3" mb="0" className="cdny-reconnecting">
            <Callout.Icon>
              <UpdateIcon />
            </Callout.Icon>
            <Callout.Text>Reconnecting to conversation…</Callout.Text>
          </Callout.Root>
        )}
        {selectedId ? (
          <MessageThread
            timeline={timeline}
            loading={threadLoading}
            responding={responding}
            isWorkerActive={isWorkerActive}
            renderTool={toolPlacement === "inline" ? (item) => renderToolItem(item, "inline") : undefined}
            onAcceptElicitation={acceptElicitation}
            onDeclineElicitation={declineElicitation}
          />
        ) : (
          <Flex className="cdny-thread cdny-thread-empty" flexGrow="1" align="center" justify="center">
            <Box as="span" style={{ color: "var(--gray-a10)" }}>
              Start a new conversation with {config?.displayName ?? "the agent"}.
            </Box>
          </Flex>
        )}
        {(tools.length > 0 || subAgentGroups.length > 0) && (
          <Flex
            className="cdny-activity"
            wrap="wrap"
            gap="2"
            px="3"
            py="2"
            aria-live="polite"
            aria-label="Tool activity"
            style={{ borderTop: "1px solid var(--gray-a6)", background: "var(--gray-a2)" }}
          >
            {[...ownTools, ...unnamedTools].map((item) => (
              <Fragment key={item.toolCallId}>{renderToolItem(item, "activity")}</Fragment>
            ))}
            {subAgentGroups.map(({ subAgent, tools: subAgentTools }, index) => (
              <Flex
                key={subAgent.conversationId}
                className="cdny-activity-sub-agent"
                role="group"
                aria-label={subAgentGroupNames(subAgentGroups.map((group) => group.subAgent))[index]}
                wrap="wrap"
                gap="2"
                width="100%"
              >
                <SubAgentActivity subAgent={subAgent} />
                {subAgentTools.map((item) => (
                  <Fragment key={item.toolCallId}>{renderToolItem(item, "activity")}</Fragment>
                ))}
              </Flex>
            ))}
          </Flex>
        )}
        <QueuedMessages variant={composer} messages={queuedMessages} onRemove={removeQueuedMessage} />
        <Composer
          variant={composer}
          attachedTop={queuedMessages.length > 0}
          onSend={onSend}
          disabled={
            sending || threadLoading || conversationState === "STATE_CLOSED" || (waitsForReply && !queueWhileResponding)
          }
          placeholder={
            !selectedId ? "Ask anything to get started…" : waitsForReply ? respondingPlaceholder : "Send a message…"
          }
        />
      </Flex>
    </Flex>
  );
}
