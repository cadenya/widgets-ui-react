"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  CadenyaWidgets,
  ConversationCreateParams,
  WidgetConfig,
  WidgetConversation,
  WidgetElicitation,
  WidgetEvent,
  WidgetQueuedMessage,
} from "@cadenya/widgets";
import { useWidgetClient } from "./context.js";
import { usePageToolsStore } from "./page-tools.js";
import {
  applyElicitations,
  applyEvent,
  applyEvents,
  applySubAgents,
  dropStreaming,
  isElicitationOpen,
  isSubAgentEvent,
  type SubAgent,
  type TimelineItem,
} from "./timeline.js";
import { applyLifecycle, emptyLifecycle, HEARTBEAT_FRESHNESS_MS, type Lifecycle, type ObjectiveState } from "./lifecycle.js";
import { subscribeToConversation } from "./conversation-stream.js";

/** Widget display metadata (name for the header). */
export function useWidgetConfig(): WidgetConfig | null {
  const client = useWidgetClient();
  const [config, setConfig] = useState<WidgetConfig | null>(null);

  useEffect(() => {
    let cancelled = false;
    client.config.retrieveWidget().then(
      (c) => {
        if (!cancelled) setConfig(c);
      },
      () => {
        // Config is cosmetic; render without it.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client]);

  return config;
}

/**
 * Options for starting a conversation: the create request's fields other
 * than the message. `clientTools` replaces the provider's registered ones.
 */
export type CreateConversationOptions = Omit<ConversationCreateParams, "message">;

export interface UseConversationsResult {
  conversations: WidgetConversation[];
  loading: boolean;
  error: string | null;
  /**
   * Start a conversation with the visitor's first message. It carries the
   * client tools registered under the surrounding PageToolsProvider, or
   * `options.clientTools` when given.
   */
  create: (message: string, options?: CreateConversationOptions) => Promise<WidgetConversation>;
  refresh: () => Promise<void>;
}

export function useConversations(): UseConversationsResult {
  const client = useWidgetClient();
  const pageTools = usePageToolsStore();
  const [conversations, setConversations] = useState<WidgetConversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const page = await client.conversations.list();
      setConversations(page.items);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch-on-mount
    refresh();
  }, [refresh]);

  const create = useCallback(
    async (message: string, options?: CreateConversationOptions) => {
      const definitions = pageTools?.clientTools() ?? [];
      const clientTools =
        options?.clientTools ?? (definitions.length > 0 ? { definitions } : undefined);
      const conversation = await client.conversations.create({
        message,
        ...(clientTools ? { clientTools } : {}),
      });
      setConversations((prev) => [conversation, ...prev]);
      return conversation;
    },
    [client, pageTools],
  );

  return { conversations, loading, error, create, refresh };
}

type ThreadState = {
  lifecycle: Lifecycle;
  client: CadenyaWidgets;
  conversationId: string | null;
  timeline: TimelineItem[];
  subAgents: SubAgent[];
  loading: boolean;
  error: string | null;
  reconnecting: boolean;
};

type ThreadAction =
  | { type: "reset"; client: CadenyaWidgets; conversationId: string | null }
  | { type: "backfilled"; events: WidgetEvent[] }
  | { type: "event"; event: WidgetEvent }
  | { type: "snapshot"; conversation: WidgetConversation }
  | { type: "elicitations"; client: CadenyaWidgets; conversationId: string; elicitations: WidgetElicitation[] }
  | { type: "expired"; at: number }
  | { type: "reconnecting"; reconnecting: boolean }
  | { type: "error"; message: string };

function threadReducer(state: ThreadState, action: ThreadAction): ThreadState {
  switch (action.type) {
    case "reset":
      if (state.client === action.client && state.conversationId === action.conversationId) {
        return {
          ...state,
          loading: action.conversationId != null && state.timeline.length === 0,
          error: null,
          reconnecting: false,
        };
      }
      return {
        client: action.client,
        conversationId: action.conversationId,
        timeline: [],
        subAgents: [],
        lifecycle: emptyLifecycle,
        loading: action.conversationId != null,
        error: null,
        reconnecting: false,
      };
    case "backfilled":
      return {
        ...state,
        timeline: applyEvents(state.timeline, action.events),
        subAgents: applySubAgents(state.subAgents, action.events),
        lifecycle: action.events.reduce((life, event) => applyLifecycle(life, event, false), state.lifecycle),
        loading: false,
      };
    case "event":
      return {
        ...state,
        timeline: applyEvent(state.timeline, action.event),
        subAgents: applySubAgents(state.subAgents, [action.event]),
        lifecycle: applyLifecycle(state.lifecycle, action.event, true),
      };
    case "snapshot":
      return state.lifecycle.stateEventId ? state : { ...state, lifecycle: { ...state.lifecycle, conversationState: action.conversation.state } };
    case "elicitations": {
      if (state.client !== action.client || state.conversationId !== action.conversationId) return state;
      const timeline = applyElicitations(state.timeline, action.elicitations);
      return timeline === state.timeline ? state : { ...state, timeline };
    }
    case "expired":
      return state.lifecycle.lastHeartbeatAt !== action.at ? state : { ...state, lifecycle: { ...state.lifecycle, lastHeartbeatAt: null } };
    case "reconnecting":
      // A reconnected stream never resends partial text, so a reply that was
      // streaming when the connection dropped arrives whole instead.
      return { ...state, reconnecting: action.reconnecting, timeline: action.reconnecting ? dropStreaming(state.timeline) : state.timeline };
    case "error":
      return { ...state, loading: false, reconnecting: false, error: action.message };
  }
}

export interface SendOptions {
  /** Queue the message when the agent is responding instead of rejecting it. */
  enqueue?: boolean;
}

type QueueState = {
  client: CadenyaWidgets;
  conversationId: string | null;
  items: WidgetQueuedMessage[];
};

export interface UseConversationOptions {
  /** Stream the assistant's reply into the timeline as it is generated. */
  includeDeltas?: boolean;
}

export interface UseConversationResult {
  /** Precise lifecycle once observed in history or the live stream. */
  objectiveState: ObjectiveState | null;
  conversationState: WidgetConversation["state"] | null;
  /** Recent execution anywhere in this objective tree; independent of lifecycle. */
  isWorkerActive: boolean;
  lastHeartbeatAt: number | null;
  /** Undefined until authoritative state is available. */
  responding: boolean | undefined;
  timeline: TimelineItem[];
  /**
   * The sub-agents the conversation's agent has started, in the order they
   * were first seen, when the agent lets their activity into the
   * conversation. Empty otherwise.
   */
  subAgents: SubAgent[];
  loading: boolean;
  error: string | null;
  /** Whether the live event stream is waiting to reconnect. */
  reconnecting: boolean;
  sending: boolean;
  /**
   * Send the next visitor message on this conversation. With `enqueue`, a
   * message sent while the agent is responding is queued for its next reply
   * instead of rejected; it shows in `queuedMessages` until the agent picks
   * it up.
   */
  send: (message: string, options?: SendOptions) => Promise<void>;
  /** Messages waiting for the agent to finish responding, oldest first. */
  queuedMessages: WidgetQueuedMessage[];
  /** Remove a queued message before the agent picks it up. */
  removeQueuedMessage: (queuedMessageId: string) => Promise<void>;
  /**
   * Approve or deny a tool call that waits for the visitor. A sub-agent's
   * call is answered on the sub-agent's conversation; the same holds for the
   * elicitation and content actions below.
   */
  approveToolCall: (toolCallId: string) => Promise<void>;
  denyToolCall: (toolCallId: string) => Promise<void>;
  /**
   * Answer a tool's request for input with the collected content. Rejects
   * with the API error when the content does not match the requested schema;
   * elicitationViolations maps it onto the form's fields.
   */
  acceptElicitation: (elicitationId: string, content: Record<string, unknown>) => Promise<void>;
  /** Decline a tool's request for input. */
  declineElicitation: (elicitationId: string) => Promise<void>;
  /** Supply a bare tool call's result; arrives back as a toolResult event. */
  setToolCallContent: (toolCallId: string, content: string) => Promise<void>;
  /** Retry after a non-recoverable subscription error. */
  retry: () => void;
}

/**
 * Loads a conversation's event history (all pages, oldest first), then keeps
 * it live over SSE, reconnecting with Last-Event-ID so nothing is missed.
 *
 * A null id is the idle "new conversation" state: an empty timeline, not
 * loading, no error. Switching from a conversation to null tears down its
 * stream and clears its timeline and error, so a composer bound to
 * `loading` is usable for the first message.
 *
 * A tool's requests for input are timeline items too. Their expiry and
 * cancellation have no event, so open ones are read again after history
 * loads, when their tool call or the run ends, and when they are due to
 * expire.
 *
 * With `includeDeltas`, the assistant's reply streams into the timeline as
 * it is generated: a message item with `streaming: true` grows until the
 * durable assistant message replaces it.
 *
 * When the agent lets its sub-agents' activity into the conversation, their
 * tool calls and requests for input are timeline items carrying an `origin`,
 * and `subAgents` lists the sub-agents themselves. The actions answer such an
 * item on the sub-agent's conversation, so callers pass the same ids as for
 * the conversation's own items.
 */
export function useConversation(conversationId: string | null, options: UseConversationOptions = {}): UseConversationResult {
  const includeDeltas = options.includeDeltas ?? false;
  const client = useWidgetClient();
  const [state, dispatch] = useReducer(threadReducer, conversationId, (id) => ({
    client,
    conversationId: id,
    timeline: [],
    subAgents: [],
    lifecycle: emptyLifecycle,
    loading: id != null,
    error: null,
    reconnecting: false,
  }));
  const [sending, setSending] = useState(false);
  const [subscriptionAttempt, setSubscriptionAttempt] = useState(0);
  const [queue, setQueue] = useState<QueueState>({ client, conversationId, items: [] });
  const queueRequest = useRef(0);

  // Only the latest fetch may land, so a slow response never overwrites a
  // newer one, and none land after the conversation changes.
  const refreshQueue = useCallback(async () => {
    if (!conversationId) return;
    const request = ++queueRequest.current;
    try {
      const page = await client.conversations.listQueuedMessages(conversationId, { state: "STATE_QUEUED", limit: 100 });
      if (request === queueRequest.current) setQueue({ client, conversationId, items: page.items });
    } catch {
      // The queue is advisory; the thread stays usable if it cannot load.
    }
  }, [client, conversationId]);
  const refreshQueueRef = useRef(refreshQueue);
  useEffect(() => {
    refreshQueueRef.current = refreshQueue;
  });

  // A queue tagged with another conversation reads as empty until this loads.
  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue]);

  // The elicitations this conversation has shown as open, kept in step with
  // the events as they are delivered (not as they render), so an event that
  // ends a tool call in the same chunk as the call's request still finds it.
  const openElicitations = useRef(new Set<string>());
  // The sub-agent conversation each sub-agent tool call and elicitation
  // belongs to, by id. The widget API acts on such an item through that
  // conversation, not through this one. Kept in step with delivery for the
  // same reason as the open elicitations.
  const owners = useRef(new Map<string, string>());
  const ownerOf = useCallback((id: string) => owners.current.get(id) ?? conversationId, [conversationId]);
  // The tool call each open elicitation belongs to.
  const elicitationCalls = useRef(new Map<string, string>());
  // Owners last as long as the conversation is shown. A retry or a change of
  // stream options reads history again but keeps the timeline on screen, and
  // its items must stay answerable meanwhile.
  useEffect(() => {
    owners.current = new Map();
    elicitationCalls.current = new Map();
  }, [client, conversationId]);
  const trackElicitation = useCallback((event: WidgetEvent) => {
    if (isSubAgentEvent(event) && event.origin) {
      const toolCallId = eventToolCallId(event);
      if (toolCallId) owners.current.set(toolCallId, event.origin.conversationId);
      if (event.type === "toolElicitationRequested") {
        owners.current.set(event.toolElicitationRequested.elicitation.id, event.origin.conversationId);
      }
    }
    if (event.type === "toolElicitationRequested") {
      openElicitations.current.add(event.toolElicitationRequested.elicitation.id);
      elicitationCalls.current.set(event.toolElicitationRequested.elicitation.id, event.toolElicitationRequested.toolCallId);
    } else if (event.type === "toolElicitationResponded") openElicitations.current.delete(event.toolElicitationResponded.elicitationId);
  }, []);

  const elicitationsRead = useCallback(
    (elicitations: WidgetElicitation[]) => {
      if (!conversationId) return;
      for (const elicitation of elicitations) {
        if (!isOpenElicitationState(elicitation.state)) openElicitations.current.delete(elicitation.id);
      }
      dispatch({ type: "elicitations", client, conversationId, elicitations });
    },
    [client, conversationId],
  );

  // History replays every request as it opened: one paged read brings all of
  // them up to date.
  const listElicitations = useCallback(
    async (signal: AbortSignal) => {
      if (!conversationId) return;
      try {
        const elicitations: WidgetElicitation[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.conversations.listElicitations(conversationId, { limit: 100, cursor }, { signal });
          for (const elicitation of page.items) elicitations.push(elicitation);
          cursor = page.nextCursor;
        } while (cursor);
        if (!signal.aborted) elicitationsRead(elicitations);
      } catch {
        // The events already show each request; only its closing is missed.
      }
    },
    [client, conversationId, elicitationsRead],
  );

  // Later reads fetch only the requests in question, each from the
  // conversation it belongs to.
  const retrieveElicitations = useCallback(
    async (elicitationIds: string[], signal?: AbortSignal) => {
      if (!conversationId || elicitationIds.length === 0) return;
      const read = await Promise.all(
        elicitationIds.map(async (elicitationId) => {
          try {
            return await client.conversations.retrieveElicitation(ownerOf(elicitationId) ?? conversationId, { elicitationId }, { signal });
          } catch {
            // The read is advisory: the request stays as the events left it.
            return null;
          }
        }),
      );
      if (signal?.aborted) return;
      elicitationsRead(read.filter((elicitation): elicitation is WidgetElicitation => elicitation != null));
    },
    [client, conversationId, elicitationsRead, ownerOf],
  );
  const elicitationReaders = useRef({ listElicitations, retrieveElicitations });
  useEffect(() => {
    elicitationReaders.current = { listElicitations, retrieveElicitations };
  });

  // An open request is read when it is due to expire. The due time is the
  // server's, measured on this clock, so the server may still report it open:
  // it is then read again after a delay that doubles up to a cap.
  const due = nextDueElicitation(state.timeline);
  const dueId = due?.id ?? null;
  const dueAt = due?.at ?? 0;
  const [recheck, setRecheck] = useState<{ id: string | null; attempt: number }>({ id: null, attempt: 0 });
  const attempt = recheck.id === dueId ? recheck.attempt : 0;
  useEffect(() => {
    if (dueId === null) return;
    const wait = dueAt - Date.now();
    const delay = wait > 0 ? Math.min(wait + EXPIRY_GRACE_MS, MAX_TIMER_MS) : expiryRecheckDelay(attempt);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void retrieveElicitations([dueId], controller.signal).then(() => {
        if (!controller.signal.aborted) setRecheck({ id: dueId, attempt: attempt + 1 });
      });
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [dueId, dueAt, attempt, retrieveElicitations]);

  useEffect(() => {
    dispatch({ type: "reset", client, conversationId });
    if (!conversationId) return;

    const controller = new AbortController();
    openElicitations.current = new Set();

    // Old conversations may predate durable state-change events. Their
    // snapshot is a fallback and cannot overwrite an observed transition.
    void (async () => {
      try {
        const conversation = await client.conversations.retrieve(conversationId, { signal: controller.signal });
        if (!controller.signal.aborted) dispatch({ type: "snapshot", conversation });
      } catch { /* History and live transitions remain usable if refresh fails. */ }
    })();

    void subscribeToConversation({
      client,
      conversationId,
      signal: controller.signal,
      includeDeltas,
      onHistory: (events) => {
        dispatch({ type: "backfilled", events });
        for (const event of events) trackElicitation(event);
        // Requests with no response in history may have expired or been
        // cancelled. The list covers this conversation's own; a sub-agent's
        // are read one by one from the sub-agent's conversation.
        if (openElicitations.current.size > 0) {
          const ofSubAgents = [...openElicitations.current].filter((id) => owners.current.has(id));
          if (ofSubAgents.length < openElicitations.current.size) void elicitationReaders.current.listElicitations(controller.signal);
          if (ofSubAgents.length > 0) void elicitationReaders.current.retrieveElicitations(ofSubAgents, controller.signal);
        }
      },
      onEvent: (event) => {
        dispatch({ type: "event", event });
        trackElicitation(event);
        // A request still open when its tool call, its sub-agent or the
        // run ends was cancelled. Nothing says so, so those are read again.
        const ended = endedElicitations(event, [...openElicitations.current], owners.current, elicitationCalls.current);
        if (ended.length > 0) void elicitationReaders.current.retrieveElicitations(ended, controller.signal);
        // A queued message leaves the queue by becoming a userMessage event,
        // or by being discarded when the conversation closes.
        if (!isSubAgentEvent(event) && (event.type === "userMessage" || event.type === "stateChanged")) void refreshQueueRef.current();
      },
      onReconnecting: (reconnecting) => dispatch({ type: "reconnecting", reconnecting }),
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      dispatch({ type: "error", message: err instanceof Error ? err.message : String(err) });
    });

    return () => controller.abort();
  }, [client, conversationId, includeDeltas, subscriptionAttempt, trackElicitation]);

  const retry = useCallback(() => setSubscriptionAttempt((attempt) => attempt + 1), []);

  useEffect(() => {
    const at = state.lifecycle.lastHeartbeatAt;
    if (at === null) return;
    const timer = setTimeout(() => dispatch({ type: "expired", at }), Math.max(0, at + HEARTBEAT_FRESHNESS_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [state.lifecycle.lastHeartbeatAt]);

  const send = useCallback(
    async (message: string, options?: SendOptions) => {
      if (!conversationId) return;
      setSending(true);
      try {
        const result = await client.conversations.continue(conversationId, { message, enqueue: options?.enqueue });
        // A sent message arrives back through the event stream; a queued one
        // is shown until the agent picks it up.
        if (result.type === "queuedMessage") {
          const queued = result.queuedMessage;
          setQueue((current) =>
            current.client !== client || current.conversationId !== conversationId || current.items.some((item) => item.id === queued.id)
              ? current
              : { ...current, items: [...current.items, queued] },
          );
        }
      } finally {
        setSending(false);
      }
    },
    [client, conversationId],
  );

  const removeQueuedMessage = useCallback(
    async (queuedMessageId: string) => {
      if (!conversationId) return;
      setQueue((current) => ({ ...current, items: current.items.filter((item) => item.id !== queuedMessageId) }));
      try {
        await client.conversations.removeQueuedMessage(conversationId, { queuedMessageId });
      } catch (err) {
        // The agent may have picked the message up first; the server's queue
        // is the truth either way.
        await refreshQueue();
        throw err;
      }
    },
    [client, conversationId, refreshQueue],
  );

  const approveToolCall = useCallback(
    async (toolCallId: string) => {
      if (!conversationId) return;
      await client.conversations.approveToolCall(ownerOf(toolCallId) ?? conversationId, { toolCallId });
    },
    [client, conversationId, ownerOf],
  );

  const denyToolCall = useCallback(
    async (toolCallId: string) => {
      if (!conversationId) return;
      await client.conversations.denyToolCall(ownerOf(toolCallId) ?? conversationId, { toolCallId });
    },
    [client, conversationId, ownerOf],
  );

  const respondToElicitation = useCallback(
    async (elicitationId: string, action: "WIDGET_ELICITATION_ACTION_ACCEPT" | "WIDGET_ELICITATION_ACTION_DECLINE", content?: Record<string, unknown>) => {
      if (!conversationId) return;
      try {
        const elicitation = await client.conversations.respondToElicitation(ownerOf(elicitationId) ?? conversationId, {
          elicitationId,
          action,
          ...(content ? { content } : {}),
        });
        // Show the answer now; the toolElicitationResponded event confirms it.
        if (elicitation) elicitationsRead([elicitation]);
      } catch (err) {
        // The request may have expired or been cancelled in the meantime.
        void retrieveElicitations([elicitationId]);
        throw err;
      }
    },
    [client, conversationId, elicitationsRead, retrieveElicitations, ownerOf],
  );

  const acceptElicitation = useCallback(
    (elicitationId: string, content: Record<string, unknown>) =>
      respondToElicitation(elicitationId, "WIDGET_ELICITATION_ACTION_ACCEPT", content),
    [respondToElicitation],
  );

  const declineElicitation = useCallback(
    (elicitationId: string) => respondToElicitation(elicitationId, "WIDGET_ELICITATION_ACTION_DECLINE"),
    [respondToElicitation],
  );

  const setToolCallContent = useCallback(
    async (toolCallId: string, content: string) => {
      if (!conversationId) return;
      await client.conversations.setToolCallContent(ownerOf(toolCallId) ?? conversationId, { toolCallId, content });
    },
    [client, conversationId, ownerOf],
  );

  // Do not expose the previous conversation during the render before effect cleanup.
  const current = state.client === client && state.conversationId === conversationId;
  return {
    objectiveState: current ? state.lifecycle.objectiveState : null,
    conversationState: current ? state.lifecycle.conversationState : null,
    lastHeartbeatAt: current ? state.lifecycle.lastHeartbeatAt : null,
    isWorkerActive: current && state.lifecycle.lastHeartbeatAt !== null,
    responding: current && state.lifecycle.conversationState && state.lifecycle.conversationState !== "STATE_UNSPECIFIED"
      ? state.lifecycle.conversationState === "STATE_RESPONDING" : undefined,
    timeline: current ? state.timeline : [],
    subAgents: current ? state.subAgents : [],
    loading: current ? state.loading : conversationId != null,
    error: current ? state.error : null,
    reconnecting: current ? state.reconnecting : false,
    sending,
    send,
    queuedMessages: queue.client === client && queue.conversationId === conversationId ? queue.items : [],
    removeQueuedMessage,
    approveToolCall,
    denyToolCall,
    acceptElicitation,
    declineElicitation,
    setToolCallContent,
    retry,
  };
}

/** The tool call an event is about, when it is about one. */
function eventToolCallId(event: WidgetEvent): string | undefined {
  const payload = (event as unknown as Record<string, unknown>)[event.type];
  const toolCallId = (payload as { toolCallId?: unknown } | undefined)?.toolCallId;
  return typeof toolCallId === "string" && toolCallId !== "" ? toolCallId : undefined;
}

/** The conversation's own events after which every request still open was cancelled. */
const ENDS_THE_RUN: ReadonlySet<WidgetEvent["type"]> = new Set(["cancelled", "timedOut", "error"]);

/**
 * The open elicitations an event may have ended, so that only those are read
 * again: the ones of a tool call that finished, the ones of a sub-agent that
 * stopped, or all of them when the conversation's own run ended.
 */
function endedElicitations(
  event: WidgetEvent,
  open: string[],
  owners: ReadonlyMap<string, string>,
  calls: ReadonlyMap<string, string>,
): string[] {
  if (open.length === 0) return [];
  if (event.type === "toolResult" || event.type === "toolError") {
    const toolCallId = eventToolCallId(event);
    return open.filter((id) => calls.get(id) === toolCallId);
  }
  if (event.type === "subAgentUpdated") {
    return open.filter((id) => owners.get(id) === event.subAgentUpdated.conversationId);
  }
  if (isSubAgentEvent(event)) {
    const stopped = event.type === "stateChanged" && event.stateChanged.toState !== "WIDGET_OBJECTIVE_STATE_RUNNING";
    return stopped ? open.filter((id) => owners.get(id) === event.origin?.conversationId) : [];
  }
  return ENDS_THE_RUN.has(event.type) ? open : [];
}

const EXPIRY_GRACE_MS = 500;
const EXPIRY_RECHECK_MS = 5_000;
const EXPIRY_RECHECK_MAX_MS = 5 * 60_000;
/** The longest delay a timer accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** How long to wait before reading an overdue elicitation again. */
function expiryRecheckDelay(attempt: number): number {
  return Math.min(EXPIRY_RECHECK_MS * 2 ** Math.max(attempt - 1, 0), EXPIRY_RECHECK_MAX_MS);
}

function isOpenElicitationState(state: WidgetElicitation["state"]): boolean {
  return state === "WIDGET_ELICITATION_STATE_CREATED" || state === "WIDGET_ELICITATION_STATE_PENDING";
}

/** The open elicitation that expires first, and when, in epoch milliseconds. */
function nextDueElicitation(timeline: TimelineItem[]): { id: string; at: number } | null {
  let next: { id: string; at: number } | null = null;
  for (const item of timeline) {
    if (item.kind !== "elicitation" || !isElicitationOpen(item) || !item.elicitation.expiresAt) continue;
    const at = Date.parse(item.elicitation.expiresAt);
    if (!Number.isNaN(at) && (next === null || at < next.at)) next = { id: item.id, at };
  }
  return next;
}
