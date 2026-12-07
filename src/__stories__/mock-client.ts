/**
 * In-memory stand-in for the `@cadenya/widgets` client, for Storybook.
 *
 * Implements exactly the surface the hooks use (config.retrieveWidget,
 * conversations.list/create/listEvents/streamEvents/continue/listQueuedMessages/
 * removeQueuedMessage/approveToolCall/
 * denyToolCall/setToolCallContent/listElicitations/retrieveElicitation/
 * respondToElicitation) on top of a per-conversation event log,
 * and runs a scripted "agent" that answers visitor messages by emitting
 * events into that log — so the real hooks, timeline reducer, and
 * components run unmodified against a live-feeling backend.
 */
import { APIError } from "@cadenya/widgets";
import type {
  CadenyaWidgets,
  WidgetConfig,
  WidgetConversation,
  WidgetElicitation,
  WidgetElicitationResponse,
  WidgetEvent,
  WidgetEventOrigin,
  WidgetQueuedMessage,
  WidgetSubAgentUpdatedEventStatus,
  WidgetToolReference,
} from "@cadenya/widgets";

// ---------------------------------------------------------------------------
// Scripting API handed to mock agents

export interface AgentContext {
  conversationId: string;
  /** The visitor message that triggered this turn. */
  message: string;
  /** All events in the conversation so far (oldest first). */
  history: () => WidgetEvent[];
  /**
   * Append an event. Omit `id` to mint one; pass an existing id to replace
   * that event in place (how streaming partials grow into their final text).
   */
  emit: (event: EventInput) => WidgetEvent;
  /**
   * Generate an assistant message word by word, as the real stream does:
   * transient deltas to streams that asked for them, then the durable
   * message with the same completion id.
   */
  stream: (content: string, opts?: { delay?: number; chunk?: number }) => Promise<WidgetEvent>;
  sleep: (ms: number) => Promise<void>;
  /** Resolves when the visitor approves or denies the given tool call. */
  waitForDecision: (toolCallId: string) => Promise<"approved" | "denied">;
  /** Resolves with the content the page/tool component submits for a bare call. */
  waitForToolContent: (toolCallId: string) => Promise<string>;
  /**
   * Ask the visitor for input on behalf of a running tool call: opens one
   * elicitation per request (one round) and resolves with them once every
   * one has a response, as the real tool waits for its whole round.
   */
  elicit: (toolCallId: string, tool: WidgetToolReference, requests: ElicitationRequest[], opts?: { turnSequence?: number }) => Promise<WidgetElicitation[]>;
  /** Fresh tool call id. */
  newToolCallId: () => string;
  /**
   * Start a sub-agent: announces it on this conversation and returns a
   * handle whose events arrive here carrying the sub-agent as their origin.
   */
  startSubAgent: (agentName: string) => MockSubAgent;
}

/** A sub-agent of a mock conversation. */
export interface MockSubAgent {
  /** The sub-agent's own conversation id: what its approvals and answers are sent to. */
  conversationId: string;
  /** Append one of the sub-agent's events to the parent conversation. */
  emit: (event: EventInput) => WidgetEvent;
  /** Ask the visitor for input on behalf of one of the sub-agent's tool calls. */
  elicit: AgentContext["elicit"];
  /** Report the sub-agent's status on the parent conversation. */
  update: (status: WidgetSubAgentUpdatedEventStatus) => WidgetEvent;
}

/** One request for input in a round. */
export interface ElicitationRequest {
  message: string;
  requestedSchema?: Record<string, unknown>;
  /** Defaults to the request's position in the round. */
  requestKey?: string;
}

/** A google.rpc field violation, as the respond endpoint reports them. */
export interface FieldViolation {
  field: string;
  description: string;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A WidgetEvent minus the bookkeeping fields the mock fills in. */
export type EventInput = DistributiveOmit<WidgetEvent, "id" | "conversationId" | "createdAt"> & {
  id?: string;
};

export type MockAgent = (ctx: AgentContext) => Promise<void> | void;

export interface MockClientOptions {
  /** Widget display name (header). */
  displayName?: string;
  /** Preloaded conversations, newest first. */
  conversations?: WidgetConversation[];
  /** Preloaded events per conversation id, oldest first. */
  events?: Record<string, WidgetEvent[]>;
  /** Simulated round-trip latency for each request, in ms. */
  latency?: number;
  /** Make conversations.list() reject with this message. */
  listError?: string;
  /** Make conversations.listEvents() reject with this message. */
  eventsError?: string;
  /** Never resolve list()/listEvents() — the perpetual loading state. */
  hang?: boolean;
  /** How the fake agent answers visitor messages. Defaults to demoAgent. */
  agent?: MockAgent;
  /** Delay before the agent starts answering (thinking time), in ms. */
  thinkTime?: number;
  /** Make approveToolCall()/denyToolCall() reject with this message. */
  decisionError?: string;
  /** Preloaded elicitations per conversation id, as the API reads them now. */
  elicitations?: Record<string, WidgetElicitation[]>;
  /** Reject every accepted elicitation response with these field violations. */
  elicitationViolations?: FieldViolation[];
}

// ---------------------------------------------------------------------------
// Ids: monotonic, ULID-shaped enough to read naturally in the UI.

let counter = 0;
function ulidish(prefix: string): string {
  counter += 1;
  const time = Date.now().toString(36).toUpperCase().padStart(9, "0");
  const seq = counter.toString(36).toUpperCase().padStart(6, "0");
  const rand = Math.random().toString(36).slice(2, 13).toUpperCase().padEnd(11, "0");
  return `${prefix}_${time}${seq}${rand}`.slice(0, prefix.length + 27);
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Store

interface ConversationRecord {
  conversation: WidgetConversation;
  events: WidgetEvent[];
  /** Messages sent while the agent was responding, waiting for its next turn. */
  queued: WidgetQueuedMessage[];
  elicitations: WidgetElicitation[];
  subscribers: Set<Subscriber>;
  /**
   * Set on a sub-agent's record. It holds the sub-agent's elicitations, is
   * never listed, and its events are delivered on its parent conversation.
   */
  origin?: WidgetEventOrigin;
}

/** An open stream: durable events reach every one, deltas only those that asked. */
interface Subscriber {
  includeDeltas: boolean;
  push: (event: WidgetEvent) => void;
}

interface Waiters {
  decisions: Map<string, (d: "approved" | "denied") => void>;
  contents: Map<string, (content: string) => void>;
}

function createStream(
  record: ConversationRecord,
  signal: AbortSignal | undefined,
  lastEventId: string | undefined,
  includeDeltas: boolean,
): AsyncIterable<WidgetEvent> & { lastEventId: string | undefined } {
  // Replay anything emitted after the caller's checkpoint, then go live.
  const start = lastEventId ? record.events.findIndex((e) => e.id === lastEventId) + 1 : 0;
  const queue: WidgetEvent[] = record.events.slice(start);
  let wake: (() => void) | null = null;
  const subscriber: Subscriber = {
    includeDeltas,
    push: (event) => {
      queue.push(event);
      wake?.();
    },
  };
  record.subscribers.add(subscriber);

  const stream = {
    lastEventId,
    async *[Symbol.asyncIterator]() {
      try {
        while (!signal?.aborted) {
          const next = queue.shift();
          if (next) {
            // Deltas are never resume points, as on the real stream.
            if (!next.id.startsWith("dlt_")) stream.lastEventId = next.id;
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          wake = null;
        }
      } finally {
        record.subscribers.delete(subscriber);
      }
    },
  };
  return stream;
}

/**
 * Build a mock client. The returned object is cast to CadenyaWidgets so it
 * drops straight into <WidgetClientProvider client={...}>; the `mock` handle
 * lets stories drive it from outside (emit events, inspect the log).
 */
export function createMockClient(options: MockClientOptions = {}) {
  const {
    displayName = "Cadenya Assistant",
    latency = 250,
    agent = demoAgent,
    thinkTime = 600,
  } = options;

  const records = new Map<string, ConversationRecord>();
  const waiters: Waiters = { decisions: new Map(), contents: new Map() };
  const elicitationWaiters = new Map<string, () => void>();

  // An open elicitation past its expiry reads as expired, as on the server.
  const readElicitation = (elicitation: WidgetElicitation): WidgetElicitation => {
    const open = elicitation.state === "WIDGET_ELICITATION_STATE_PENDING" || elicitation.state === "WIDGET_ELICITATION_STATE_CREATED";
    if (open && elicitation.expiresAt && Date.parse(elicitation.expiresAt) <= Date.now()) {
      elicitation.state = "WIDGET_ELICITATION_STATE_EXPIRED";
    }
    return { ...elicitation };
  };

  const findElicitation = (conversationId: string, elicitationId: string): WidgetElicitation => {
    const elicitation = get(conversationId).elicitations.find((item) => item.id === elicitationId);
    if (!elicitation) throw new APIError(404, { code: 5, message: "elicitation not found" });
    return elicitation;
  };

  const setElicitationState = (conversationId: string, elicitationId: string, state: WidgetElicitation["state"]) => {
    findElicitation(conversationId, elicitationId).state = state;
  };

  for (const conversation of options.conversations ?? []) {
    records.set(conversation.id, {
      conversation: { ...conversation },
      events: [...(options.events?.[conversation.id] ?? [])],
      queued: [],
      elicitations: (options.elicitations?.[conversation.id] ?? []).map((elicitation) => ({ ...elicitation })),
      subscribers: new Set(),
    });
  }

  const net = async () => {
    if (options.hang) return new Promise<never>(() => {});
    if (latency > 0) await wait(latency);
  };

  const get = (id: string): ConversationRecord => {
    const record = records.get(id);
    if (!record) throw new Error(`Conversation not found: ${id}`);
    return record;
  };

  const emit = (conversationId: string, input: EventInput): WidgetEvent => {
    const record = get(conversationId);
    const existing = input.id ? record.events.findIndex((e) => e.id === input.id) : -1;
    const event = {
      ...input,
      id: input.id ?? ulidish("objevt"),
      conversationId,
      createdAt: existing >= 0 ? record.events[existing].createdAt : new Date().toISOString(),
    } as WidgetEvent;
    if (existing >= 0) record.events[existing] = event;
    else record.events.push(event);
    record.conversation.lastActiveAt = event.createdAt;
    for (const subscriber of record.subscribers) subscriber.push(event);
    return event;
  };

  // A delta is live-only: never stored, sent only to streams that asked.
  const emitDelta = (conversationId: string, completionId: string, text: string) => {
    const event = {
      id: ulidish("dlt"),
      conversationId,
      createdAt: new Date().toISOString(),
      type: "assistantMessageDelta",
      assistantMessageDelta: { completionId, text },
    } as WidgetEvent;
    for (const subscriber of get(conversationId).subscribers) {
      if (subscriber.includeDeltas) subscriber.push(event);
    }
  };

  const setResponding = (conversationId: string, responding: boolean) => {
    get(conversationId).conversation.state = responding ? "STATE_RESPONDING" : "STATE_OPEN";
    emit(conversationId, {
      type: "stateChanged",
      stateChanged: responding
        ? { fromState: "WIDGET_OBJECTIVE_STATE_WAITING", toState: "WIDGET_OBJECTIVE_STATE_RUNNING" }
        : { fromState: "WIDGET_OBJECTIVE_STATE_RUNNING", toState: "WIDGET_OBJECTIVE_STATE_WAITING" },
    });
  };

  // Delivers an event of ownerId where a stream would show it: a sub-agent's
  // on its parent conversation, carrying the sub-agent as its origin.
  const emitFrom = (ownerId: string, input: EventInput): WidgetEvent => {
    const origin = get(ownerId).origin;
    return origin ? emit(origin.parentConversationId!, { ...input, origin } as EventInput) : emit(ownerId, input);
  };

  // Opens one round of elicitations owned by ownerId and resolves once each
  // has a response. The requests are announced with announce, which a
  // sub-agent's round stamps with its origin.
  const elicitFor = (ownerId: string, announce: (event: EventInput) => WidgetEvent): AgentContext["elicit"] =>
    async (toolCallId, tool, requests, { turnSequence = 1 } = {}) => {
      const opened = requests.map((request, i): WidgetElicitation => ({
        id: ulidish("elicit"),
        toolCallId,
        turnSequence,
        requestKey: request.requestKey ?? String(i + 1).padStart(4, "0"),
        message: request.message,
        requestedSchema: request.requestedSchema,
        state: "WIDGET_ELICITATION_STATE_PENDING",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      }));
      get(ownerId).elicitations.push(...opened);
      const answered = Promise.all(
        opened.map((elicitation) => new Promise<void>((resolve) => elicitationWaiters.set(elicitation.id, resolve))),
      );
      for (const elicitation of opened) {
        announce({
          type: "toolElicitationRequested",
          toolElicitationRequested: { toolCallId, elicitation: { ...elicitation }, tool },
        });
      }
      await answered;
      return opened.map((elicitation) => ({ ...elicitation }));
    };

  const startSubAgent = (parentId: string, agentName: string): MockSubAgent => {
    const id = ulidish("obj");
    const now = new Date().toISOString();
    records.set(id, {
      conversation: { id, state: "STATE_RESPONDING", title: agentName, createdAt: now, lastActiveAt: now },
      events: [],
      queued: [],
      elicitations: [],
      subscribers: new Set(),
      origin: { conversationId: id, agentName, parentConversationId: parentId },
    });
    const emitAs = (input: EventInput) => emitFrom(id, input);
    emit(parentId, { type: "subAgentStarted", subAgentStarted: { conversationId: id, agentName } });
    return {
      conversationId: id,
      emit: emitAs,
      elicit: elicitFor(id, emitAs),
      update: (status) => emit(parentId, { type: "subAgentUpdated", subAgentUpdated: { conversationId: id, agentName, status } }),
    };
  };

  const runAgent = async (conversationId: string, message: string): Promise<void> => {
    const record = get(conversationId);
    if (record.conversation.state !== "STATE_RESPONDING") setResponding(conversationId, true);
    const ctx: AgentContext = {
      conversationId,
      message,
      history: () => [...record.events],
      emit: (input) => emit(conversationId, input),
      stream: async (content, { delay = 40, chunk = 2 } = {}) => {
        const completionId = ulidish("cmpl");
        const words = content.split(/(?<=\s)/);
        for (let i = 0; i < words.length; i += chunk) {
          emitDelta(conversationId, completionId, words.slice(i, i + chunk).join(""));
          await wait(delay);
        }
        return emit(conversationId, {
          type: "assistantMessage",
          assistantMessage: { content, completionId },
        });
      },
      sleep: wait,
      waitForDecision: (toolCallId) =>
        new Promise((resolve) => waiters.decisions.set(toolCallId, resolve)),
      waitForToolContent: (toolCallId) =>
        new Promise((resolve) => waiters.contents.set(toolCallId, resolve)),
      elicit: elicitFor(conversationId, (input) => emit(conversationId, input)),
      newToolCallId: () => ulidish("toolcall"),
      startSubAgent: (agentName) => startSubAgent(conversationId, agentName),
    };
    try {
      await wait(thinkTime);
      await agent(ctx);
    } catch (err) {
      emit(conversationId, {
        type: "error",
        error: { message: err instanceof Error ? err.message : String(err) },
      });
    }
    // Like the real agent loop, messages queued during the turn are
    // delivered together before the next reply.
    const queued = record.queued.splice(0);
    if (queued.length > 0) {
      for (const item of queued) emit(conversationId, { type: "userMessage", userMessage: { content: item.content } });
      return runAgent(conversationId, queued[queued.length - 1].content);
    }
    setResponding(conversationId, false);
  };

  const client = {
    config: {
      retrieveWidget: async (): Promise<WidgetConfig> => {
        await net();
        return { displayName };
      },
    },
    conversations: {
      list: async () => {
        await net();
        if (options.listError) throw new Error(options.listError);
        const items = [...records.values()]
          .filter((r) => !r.origin)
          .map((r) => ({ ...r.conversation }))
          .sort((a, b) => (b.lastActiveAt ?? b.createdAt).localeCompare(a.lastActiveAt ?? a.createdAt));
        return { items, nextCursor: undefined };
      },
      create: async ({ message }: { message: string }) => {
        await net();
        const id = ulidish("obj");
        const now = new Date().toISOString();
        records.set(id, {
          conversation: {
            id,
            state: "STATE_OPEN",
            title: message.length > 48 ? `${message.slice(0, 45)}…` : message,
            createdAt: now,
            lastActiveAt: now,
          },
          events: [],
          queued: [],
          elicitations: [],
          subscribers: new Set(),
        });
        emit(id, { type: "userMessage", userMessage: { content: message } });
        void runAgent(id, message);
        return { ...get(id).conversation };
      },
      listEvents: async (id: string, { cursor }: { cursor?: string } = {}) => {
        await net();
        if (options.eventsError) throw new Error(options.eventsError);
        const events = get(id).events;
        const start = cursor ? Number(cursor) : 0;
        const pageSize = 20;
        const items = events.slice(start, start + pageSize);
        const nextCursor = start + pageSize < events.length ? String(start + pageSize) : undefined;
        return { items, nextCursor };
      },
      streamEvents: async (
        id: string,
        { includeDeltas = false }: { includeDeltas?: boolean } = {},
        { signal, lastEventId }: { signal?: AbortSignal; lastEventId?: string } = {},
      ) => {
        await net();
        return createStream(get(id), signal, lastEventId, includeDeltas);
      },
      continue: async (id: string, { message, enqueue }: { message: string; enqueue?: boolean }) => {
        await net();
        const record = get(id);
        if (record.conversation.state === "STATE_RESPONDING") {
          if (!enqueue) throw new Error("The agent is still responding");
          const queuedMessage: WidgetQueuedMessage = {
            id: ulidish("objqa"),
            conversationId: id,
            content: message,
            state: "STATE_QUEUED",
            createdAt: new Date().toISOString(),
          };
          record.queued.push(queuedMessage);
          return { type: "queuedMessage", queuedMessage };
        }
        const event = emit(id, { type: "userMessage", userMessage: { content: message } });
        void runAgent(id, message);
        return { type: "event", event };
      },
      listQueuedMessages: async (id: string) => {
        await net();
        return { items: [...get(id).queued], nextCursor: undefined };
      },
      removeQueuedMessage: async (id: string, { queuedMessageId }: { queuedMessageId: string }) => {
        await net();
        const record = get(id);
        const index = record.queued.findIndex((item) => item.id === queuedMessageId);
        if (index < 0) throw new Error("the agent already picked it up");
        const [removed] = record.queued.splice(index, 1);
        return { ...removed, state: "STATE_REMOVED" };
      },
      approveToolCall: async (_id: string, { toolCallId }: { toolCallId: string }) => {
        await net();
        if (options.decisionError) throw new Error(options.decisionError);
        waiters.decisions.get(toolCallId)?.("approved");
        waiters.decisions.delete(toolCallId);
      },
      denyToolCall: async (_id: string, { toolCallId }: { toolCallId: string }) => {
        await net();
        if (options.decisionError) throw new Error(options.decisionError);
        waiters.decisions.get(toolCallId)?.("denied");
        waiters.decisions.delete(toolCallId);
      },
      setToolCallContent: async (
        id: string,
        { toolCallId, content }: { toolCallId: string; content: string },
      ) => {
        await net();
        const record = get(id);
        const called = record.events.find(
          (e) => e.type === "toolCalled" && e.toolCalled.toolCallId === toolCallId,
        );
        const tool: WidgetToolReference =
          called?.type === "toolCalled" ? called.toolCalled.tool : { id: "tool_unknown", name: "tool" };
        let parsed: unknown = content;
        try {
          parsed = JSON.parse(content);
        } catch {
          // plain string result
        }
        emit(id, { type: "toolResult", toolResult: { toolCallId, tool, content: parsed } });
        waiters.contents.get(toolCallId)?.(content);
        waiters.contents.delete(toolCallId);
      },
      listElicitations: async (id: string, { state, toolCallId }: { state?: string; toolCallId?: string } = {}) => {
        await net();
        const items = get(id)
          .elicitations.map(readElicitation)
          .filter((item) => (!state || item.state === state) && (!toolCallId || item.toolCallId === toolCallId));
        return { items, nextCursor: undefined };
      },
      retrieveElicitation: async (id: string, { elicitationId }: { elicitationId: string }) => {
        await net();
        return readElicitation(findElicitation(id, elicitationId));
      },
      respondToElicitation: async (
        id: string,
        { elicitationId, action, content }: { elicitationId: string; action: WidgetElicitationResponse["action"]; content?: Record<string, unknown> },
      ) => {
        await net();
        const elicitation = findElicitation(id, elicitationId);
        if (readElicitation(elicitation).state !== "WIDGET_ELICITATION_STATE_PENDING") {
          throw new APIError(400, { code: 9, message: "the elicitation is no longer open" });
        }
        const accepted = action === "WIDGET_ELICITATION_ACTION_ACCEPT";
        if (accepted && options.elicitationViolations?.length) {
          throw new APIError(400, {
            code: 3,
            message: "content does not match the requested schema",
            details: [
              { "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: options.elicitationViolations },
            ],
          });
        }
        elicitation.state = "WIDGET_ELICITATION_STATE_RESPONDED";
        elicitation.response = accepted ? { action, content: content ?? {} } : { action };
        emitFrom(id, {
          type: "toolElicitationResponded",
          toolElicitationResponded: { toolCallId: elicitation.toolCallId, elicitationId, ...elicitation.response },
        });
        elicitationWaiters.get(elicitationId)?.();
        elicitationWaiters.delete(elicitationId);
        return { ...elicitation };
      },
    },
  };

  return {
    client: client as unknown as CadenyaWidgets,
    /** Story-side controls. */
    mock: {
      emit,
      /** Close an elicitation the way the server does: no event, only its state. */
      setElicitationState,
      records,
      conversationIds: () => [...records.keys()],
    },
  };
}

// ---------------------------------------------------------------------------
// Tools the scripted agents reference

export const TOOLS = {
  lookupOrder: { id: "tool_01MOCKLOOKUPORDER0000000000", name: "LookupOrder" },
  cancelOrder: { id: "tool_01MOCKCANCELORDER0000000000", name: "CancelOrder" },
  /** A page tool: the embedding page executes it. */
  setTheme: { id: "tool_01MOCKSETTHEME000000000000", externalId: "set-theme", name: "SetTheme" },
  /** An MCP tool that asks the visitor for input while it runs. */
  bookTable: { id: "tool_01MOCKBOOKTABLE00000000000", name: "BookTable" },
  /** An MCP tool that answers its call by starting long-running work. */
  exportReport: { id: "tool_01MOCKEXPORTREPORT0000000", name: "ExportReport" },
  /** A bare tool with a custom renderer that gathers input from the visitor. */
  pickDate: { id: "tool_01MOCKPICKDATE000000000000", externalId: "pick-date", name: "PickDate" },
  /** A bare, alwaysSetResult display tool: its exposed arguments are the card. */
  displayResource: {
    id: "tool_01MOCKDISPLAYRESOURCE00000",
    externalId: "display_resource",
    name: "DisplayResource",
  },
} satisfies Record<string, WidgetToolReference>;

/** Exposed arguments for a DisplayResource call. */
export interface ResourceCardArgs {
  name: string;
  resource_type: string;
  id: string;
  description?: string;
  labels?: Record<string, string>;
}

export const RESOURCE_CARDS: ResourceCardArgs[] = [
  {
    name: "Faker",
    resource_type: "agent",
    id: "agent_01MOCKFAKER000000000000000",
    description: "Generates realistic sample data on request.",
    labels: { env: "demo", team: "growth" },
  },
  {
    name: "Cadenyaception",
    resource_type: "agent",
    id: "agent_01MOCKCADENYACEPTION000000",
    description: "Browses the workspace's own resources.",
    labels: { env: "demo" },
  },
];

// ---------------------------------------------------------------------------
// Scripted agents

/** Streams a markdown reply that reflects the visitor's message. */
export const echoAgent: MockAgent = async ({ message, stream }) => {
  await stream(
    `You said:\n\n> ${message}\n\nHere's a reply with a bit of **markdown** so bubbles get exercised:\n\n` +
      `- a list item\n- another with \`inline code\`\n\n` +
      "```json\n" +
      JSON.stringify({ echoed: message, ok: true }, null, 2) +
      "\n```\n\nAnything else?",
  );
};

/** Runs a tool without approval, then replies. */
export const toolAgent: MockAgent = async ({ message, emit, stream, sleep, newToolCallId }) => {
  await stream("Let me look that up.");
  const toolCallId = newToolCallId();
  emit({
    type: "toolCalled",
    toolCalled: { toolCallId, tool: TOOLS.lookupOrder, arguments: { query: message } } as never,
  });
  await sleep(1400);
  emit({
    type: "toolResult",
    toolResult: {
      toolCallId,
      tool: TOOLS.lookupOrder,
      content: { orderId: "ord_8891", status: "shipped", eta: "2 days" },
    },
  });
  await sleep(300);
  await stream(
    "Found it — order **ord_8891** shipped and should arrive in about **2 days**. Want the tracking link?",
  );
};

/** Asks the visitor to approve a destructive tool before running it. */
export const approvalAgent: MockAgent = async ({ emit, stream, sleep, waitForDecision, newToolCallId }) => {
  await stream("I can cancel that order for you — I just need your go-ahead first.");
  const toolCallId = newToolCallId();
  emit({
    type: "toolApprovalRequested",
    toolApprovalRequested: { toolCallId, tool: TOOLS.cancelOrder },
  });
  const decision = await waitForDecision(toolCallId);
  if (decision === "denied") {
    emit({ type: "toolDenied", toolDenied: { toolCallId } });
    // The runtime records the refusal as the call's result too.
    await sleep(200);
    emit({ type: "toolResult", toolResult: { toolCallId, tool: TOOLS.cancelOrder } });
    await sleep(300);
    await stream("No problem — I've left the order as it is. Anything else?");
    return;
  }
  emit({ type: "toolApproved", toolApproved: { toolCallId } });
  await sleep(300);
  emit({ type: "toolCalled", toolCalled: { toolCallId, tool: TOOLS.cancelOrder } });
  await sleep(1200);
  emit({ type: "toolResult", toolResult: { toolCallId, tool: TOOLS.cancelOrder } });
  await sleep(300);
  await stream("Done — the order is cancelled and a refund is on its way. 🎉");
};

/** Invokes a bare tool the page executes (usePageTool) and waits for its result. */
export const pageToolAgent: MockAgent = async ({ message, emit, stream, sleep, waitForToolContent, newToolCallId }) => {
  const wantsDark = /dark/i.test(message);
  const accent = message.match(/\b(red|blue|green|purple|orange|teal|pink|indigo|violet|crimson)\b/i)?.[1];
  await stream("Sure — updating the page now.");
  const toolCallId = newToolCallId();
  emit({
    type: "toolCalled",
    toolCalled: {
      toolCallId,
      tool: TOOLS.setTheme,
      arguments: {
        appearance: wantsDark ? "dark" : /light/i.test(message) ? "light" : undefined,
        accentColor: accent?.toLowerCase(),
      },
    } as never,
  });
  const content = await waitForToolContent(toolCallId);
  await sleep(300);
  await stream(`The page reported back: \`${content}\`. How does that look?`);
};

/** Invokes a bare tool rendered by a custom component that collects visitor input. */
export const customToolAgent: MockAgent = async ({ emit, stream, sleep, waitForToolContent, newToolCallId }) => {
  await stream("Happy to book that. Pick a date below and I'll take it from there.");
  const toolCallId = newToolCallId();
  emit({
    type: "toolCalled",
    toolCalled: {
      toolCallId,
      tool: TOOLS.pickDate,
      // Exposed arguments (the tool set's widget argument exposure rule).
      arguments: { service: "consultation", duration: "30 min" },
    } as never,
  });
  const content = await waitForToolContent(toolCallId);
  await sleep(400);
  await stream(`Booked for **${content}**. You'll get a confirmation email shortly.`);
};

/**
 * Presents resource cards through a bare display tool that acknowledges
 * itself (alwaysSetResult), then replies — the cards are meant to outlive
 * the reply, so pair with toolPlacement="inline".
 */
export const resourceCardAgent: MockAgent = async ({ emit, stream, sleep, newToolCallId }) => {
  await stream("Here are your agents.");
  for (const card of RESOURCE_CARDS) {
    const toolCallId = newToolCallId();
    emit({
      type: "toolCalled",
      toolCalled: { toolCallId, tool: TOOLS.displayResource, arguments: card } as never,
    });
    await sleep(250);
    emit({
      type: "toolResult",
      toolResult: { toolCallId, tool: TOOLS.displayResource, content: { presented: true } },
    });
  }
  await sleep(300);
  await stream("That's both of them. Want details on either?");
};

/** Schemas for the elicitation stories: between them, every control. */
export const ELICITATION_SCHEMAS = {
  contact: {
    type: "object",
    properties: {
      name: { type: "string", title: "Name", description: "The name the booking is under.", minLength: 2, maxLength: 60 },
      email: { type: "string", title: "Email", format: "email", description: "Where the confirmation goes." },
    },
    required: ["name", "email"],
  },
  booking: {
    type: "object",
    properties: {
      guests: { type: "integer", title: "Guests", minimum: 1, maximum: 12, default: 2 },
      seating: {
        type: "string",
        title: "Seating",
        enum: ["indoor", "patio", "bar"],
        enumNames: ["Indoors", "On the patio", "At the bar"],
        default: "indoor",
      },
      highChair: { type: "boolean", title: "High chair needed", default: false },
    },
    required: ["guests", "seating"],
  },
} satisfies Record<string, Record<string, unknown>>;

/** A tool that asks two questions in one round, then finishes with the answers. */
export const elicitationAgent: MockAgent = async ({ emit, stream, sleep, elicit, newToolCallId }) => {
  await stream("I can book that. The booking tool needs a few details from you.");
  const toolCallId = newToolCallId();
  emit({ type: "toolCalled", toolCalled: { toolCallId, tool: TOOLS.bookTable } });
  await sleep(600);
  const answers = await elicit(toolCallId, TOOLS.bookTable, [
    { message: "Who is the booking for?", requestedSchema: ELICITATION_SCHEMAS.contact },
    { message: "What kind of table would you like?", requestedSchema: ELICITATION_SCHEMAS.booking },
  ]);
  await sleep(600);
  emit({ type: "toolResult", toolResult: { toolCallId, tool: TOOLS.bookTable } });
  await sleep(300);
  const declined = answers.some((answer) => answer.response?.action !== "WIDGET_ELICITATION_ACTION_ACCEPT");
  await stream(
    declined
      ? "No problem, I haven't booked anything. Tell me if you change your mind."
      : "Booked. You'll get a confirmation email shortly.",
  );
};

/**
 * Hands the work to two sub-agents whose activity shows on this
 * conversation. The first needs an approval and then asks a question; the
 * second runs a tool on its own. Each reports back when it is done.
 */
export const subAgentsAgent: MockAgent = async ({ stream, sleep, waitForDecision, newToolCallId, startSubAgent }) => {
  await stream("I'll have two specialists work on this: one to sort out the refund, one to check the shipment.");

  const refunds = startSubAgent("Refund specialist");
  const shipping = startSubAgent("Shipping specialist");
  // The agent does not wait for its sub-agents: it speaks again while the
  // refund specialist's approval is still open.
  const aside = sleep(1200).then(() => stream("They're on it. The refund needs your go-ahead below."));

  const track = async () => {
    const toolCallId = newToolCallId();
    await sleep(500);
    shipping.emit({ type: "toolCalled", toolCalled: { toolCallId, tool: TOOLS.lookupOrder } });
    await sleep(2500);
    shipping.emit({ type: "toolResult", toolResult: { toolCallId, tool: TOOLS.lookupOrder } });
    await sleep(400);
    shipping.update("WIDGET_SUB_AGENT_STATUS_COMPLETED");
  };

  const refund = async () => {
    const toolCallId = newToolCallId();
    refunds.emit({ type: "toolApprovalRequested", toolApprovalRequested: { toolCallId, tool: TOOLS.cancelOrder } });
    const decision = await waitForDecision(toolCallId);
    if (decision === "denied") {
      refunds.emit({ type: "toolDenied", toolDenied: { toolCallId } });
      await sleep(300);
      refunds.update("WIDGET_SUB_AGENT_STATUS_COMPLETED");
      return false;
    }
    refunds.emit({ type: "toolApproved", toolApproved: { toolCallId } });
    await sleep(300);
    refunds.emit({ type: "toolCalled", toolCalled: { toolCallId, tool: TOOLS.cancelOrder } });
    await sleep(600);
    await refunds.elicit(toolCallId, TOOLS.cancelOrder, [
      { message: "Where should the refund go?", requestedSchema: ELICITATION_SCHEMAS.contact },
    ]);
    await sleep(600);
    refunds.emit({ type: "toolResult", toolResult: { toolCallId, tool: TOOLS.cancelOrder } });
    await sleep(400);
    refunds.update("WIDGET_SUB_AGENT_STATUS_COMPLETED");
    return true;
  };

  const [refunded] = await Promise.all([refund(), track(), aside]);
  await sleep(600);
  await stream(
    refunded
      ? "Both are done: the order is cancelled and refunded, and the replacement ships tomorrow."
      : "The shipment is on its way. I left the order as it is.",
  );
};

/** How long the task stories' tool keeps working before it finishes. */
const TASK_WORK_MS = 45_000;

/**
 * A tool that answers its call by starting long-running work: the call stays
 * open, reading as still working with the tool's status message, until the
 * work completes and the result follows.
 */
export const taskAgent: MockAgent = async ({ emit, stream, sleep, newToolCallId }) => {
  await stream("I'll export that report. It can take a while, so feel free to carry on.");
  const toolCallId = newToolCallId();
  const tool = TOOLS.exportReport;
  emit({ type: "toolCalled", toolCalled: { toolCallId, tool } });
  await sleep(800);
  emit({ type: "toolTaskStarted", toolTaskStarted: { toolCallId, statusMessage: "Gathering 12 months of orders", tool } });
  await sleep(TASK_WORK_MS);
  emit({ type: "toolTaskFinished", toolTaskFinished: { toolCallId, state: "WIDGET_TOOL_TASK_STATE_COMPLETED", tool } });
  emit({ type: "toolResult", toolResult: { toolCallId, tool } });
  await sleep(300);
  await stream("The report is ready. I've sent it to your inbox.");
};

/**
 * Long-running work that asks for input part-way: the form shows in the
 * thread while the call keeps reading as still working, and the work carries
 * on once the request is answered or declined.
 */
export const taskElicitationAgent: MockAgent = async ({ emit, stream, sleep, elicit, newToolCallId }) => {
  await stream("I'll export that report. It can take a while, and the export tool may need a detail or two.");
  const toolCallId = newToolCallId();
  const tool = TOOLS.exportReport;
  emit({ type: "toolCalled", toolCalled: { toolCallId, tool } });
  await sleep(800);
  emit({ type: "toolTaskStarted", toolTaskStarted: { toolCallId, statusMessage: "Gathering 12 months of orders", tool } });
  await sleep(1500);
  const [answer] = await elicit(toolCallId, tool, [
    {
      message: "Which format should the report be in?",
      requestedSchema: {
        type: "object",
        properties: {
          format: { type: "string", title: "Format", enum: ["csv", "xlsx", "pdf"], enumNames: ["CSV", "Excel", "PDF"], default: "csv" },
          includeRefunds: { type: "boolean", title: "Include refunds", default: true },
        },
        required: ["format"],
      },
    },
  ]);
  const accepted = answer.response?.action === "WIDGET_ELICITATION_ACTION_ACCEPT";
  await sleep(TASK_WORK_MS);
  emit({
    type: "toolTaskFinished",
    toolTaskFinished: { toolCallId, state: accepted ? "WIDGET_TOOL_TASK_STATE_COMPLETED" : "WIDGET_TOOL_TASK_STATE_CANCELLED", tool },
  });
  emit(accepted ? { type: "toolResult", toolResult: { toolCallId, tool } } : { type: "toolError", toolError: { toolCallId, tool } });
  await sleep(300);
  await stream(accepted ? "The report is ready. I've sent it to your inbox." : "I've stopped the export. Tell me if you want to try again.");
};

/** Fails mid-run. */
export const errorAgent: MockAgent = async ({ emit, stream, sleep, newToolCallId }) => {
  await stream("Let me check on that.");
  const toolCallId = newToolCallId();
  emit({ type: "toolCalled", toolCalled: { toolCallId, tool: TOOLS.lookupOrder } });
  await sleep(1000);
  emit({ type: "toolError", toolError: { toolCallId, tool: TOOLS.lookupOrder } });
  await sleep(300);
  emit({ type: "error", error: { message: "The order service is unavailable right now." } });
};

/**
 * Keyword-routed demo agent so one story can show every flow:
 *   "cancel"  → approval flow      "look up" / "order" → tool run
 *   "theme"/"dark"/"light" → page tool   "book"/"date" → custom tool component
 *   "card"/"resource" → resource cards    "error"/"fail" → error notice
 *   "table"/"reserve" → a tool that asks for input (elicitation)
 *   "export"/"report" → a tool working on a long task
 *   anything else → markdown echo
 */
export const demoAgent: MockAgent = async (ctx) => {
  const m = ctx.message.toLowerCase();
  if (/cancel/.test(m)) return approvalAgent(ctx);
  if (/error|fail|break/.test(m)) return errorAgent(ctx);
  if (/theme|dark|light|accent/.test(m)) return pageToolAgent(ctx);
  if (/table|reserve|elicit/.test(m)) return elicitationAgent(ctx);
  if (/export|report/.test(m)) return taskAgent(ctx);
  if (/book|date|schedule/.test(m)) return customToolAgent(ctx);
  if (/card|resource|agents/.test(m)) return resourceCardAgent(ctx);
  if (/look ?up|order|track|status/.test(m)) return toolAgent(ctx);
  return echoAgent(ctx);
};
