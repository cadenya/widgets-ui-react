import type {
  WidgetElicitation,
  WidgetElicitationResponse,
  WidgetElicitationState,
  WidgetEvent,
  WidgetEventOrigin,
  WidgetToolReference,
} from "@cadenya/widgets";

/**
 * Projection of the widget event log into renderable timeline items.
 *
 * Each item sits at the sequence of the event that created it, the order the
 * server commits events in, so an event folded late still lands in place.
 * Message and notice items are upserted by their event id (or sequence):
 * a turn interleaves several complete assistantMessage segments with tool
 * activity (each its own event/bubble), while a re-emitted id — a streaming
 * partial growing into its final content, or a replayed frame — replaces
 * in place. Tool events fold into one item per toolCallId tracking the
 * call's lifecycle, including the long-running work a tool may answer with
 * (its task). A tool's requests for input fold into one item per
 * elicitation, each following its own state.
 *
 * An agent can let its sub-agents' activity into the conversation. Such an
 * event names the sub-agent it came from (its origin). Only a sub-agent's
 * tool calls and requests for input become items, each carrying that origin;
 * the sub-agents themselves are tracked beside the timeline (applySubAgents).
 * A sub-agent's event has no sequence, so its item sits where it arrived.
 */

export type TimelineItem = MessageItem | ToolItem | NoticeItem | ElicitationItem;

export interface MessageItem {
  kind: "message";
  /** The producing event's id (ULID). */
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;  /** Commit-ordered position of the event that created the item. */
  sequence?: number;
  /**
   * True while the assistant's text is still arriving as deltas. The item
   * is replaced by the durable assistantMessage once it lands.
   */
  streaming?: boolean;
}

/**
 * The sub-agent an item came from. Its conversationId is the conversation to
 * pass to the widget API when acting on the item (approve, deny, respond,
 * set content); useConversation's actions do this already.
 */
export type ItemOrigin = WidgetEventOrigin;

/** Id prefix of the in-progress bubble built from a completion's deltas. */
export const STREAMING_ITEM_PREFIX = "streaming-";

export type ToolStatus =
  | "approvalRequested"
  | "approved"
  | "denied"
  | "running"
  | "done"
  | "failed";

/**
 * Where a tool's long-running work stands. "working" until the work ends;
 * every other value says how it ended.
 */
export type ToolTaskState = "working" | "completed" | "failed" | "cancelled" | "lost" | "timedOut";

/**
 * Long-running work a tool started in answer to its call. The call stays
 * open, with no result, while the work runs, which can take minutes or days.
 */
export interface ToolTask {
  state: ToolTaskState;
  /** The tool's own description of its progress, when it gave one. */
  statusMessage?: string;
}

export interface ToolItem {
  kind: "tool";
  id: string;
  toolCallId: string;
  tool?: WidgetToolReference;
  status: ToolStatus;
  /**
   * Set once the tool answered its call by starting long-running work. The
   * call's status stays "running" while the work runs; use isToolWorking to
   * tell that wait from an ordinary running call.
   */
  task?: ToolTask;
  /** Result payload, only for tools opted into sharing content. */
  content?: unknown;
  /** Call arguments, only for tools opted into sharing arguments. */
  args?: unknown;
  /** Set when the call was made by a sub-agent, not by the conversation's agent. */
  origin?: ItemOrigin;
  createdAt: string;  /** Commit-ordered position of the event that created the item. */
  sequence?: number;
}

export interface NoticeItem {
  kind: "notice";
  id: string;
  notice: "error" | "cancelled" | "timedOut";
  message?: string;
  createdAt: string;  /** Commit-ordered position of the event that created the item. */
  sequence?: number;
}

/**
 * One request for input that a running tool made. The item sits where the
 * request was made and stays there once it is answered, so the thread keeps
 * the question and its answer.
 */
export interface ElicitationItem {
  kind: "elicitation";
  /** The elicitation's id. */
  id: string;
  toolCallId: string;
  tool?: WidgetToolReference;
  /** The request: its message and the schema of the input to collect. */
  elicitation: WidgetElicitation;
  /**
   * The request's current state. Events only open and answer a request; an
   * expired or cancelled one is learned by reading it (applyElicitations).
   */
  state: WidgetElicitationState;
  /** What the responder chose and submitted, once answered. */
  response?: WidgetElicitationResponse;
  /** Set when the request was made by a sub-agent's tool. */
  origin?: ItemOrigin;
  createdAt: string;
  /** Commit-ordered position of the event that created the item. */
  sequence?: number;
}

export function applyEvents(items: TimelineItem[], events: WidgetEvent[]): TimelineItem[] {
  let next = items;
  for (const event of events) {
    next = applyEvent(next, event);
  }
  return next;
}

export function applyEvent(items: TimelineItem[], event: WidgetEvent): TimelineItem[] {
  return carryEarlyResponses(items, foldEvent(items, event));
}

/**
 * Responses folded before their request, by elicitation id, for each
 * timeline. A response names its elicitation but does not carry it, so
 * there is no item to make until the request arrives; the response waits
 * here, beside the timeline it was folded into, and every timeline derived
 * from that one inherits it.
 */
const earlyResponses = new WeakMap<TimelineItem[], ReadonlyMap<string, WidgetElicitationResponse>>();

function carryEarlyResponses(from: TimelineItem[], to: TimelineItem[]): TimelineItem[] {
  const early = earlyResponses.get(from);
  if (early && to !== from && !earlyResponses.has(to)) earlyResponses.set(to, early);
  return to;
}

function holdEarlyResponse(items: TimelineItem[], elicitationId: string, response: WidgetElicitationResponse): TimelineItem[] {
  earlyResponses.set(items, new Map(earlyResponses.get(items)).set(elicitationId, response));
  return items;
}

/**
 * The events of a sub-agent that become timeline items. Anything else a
 * sub-agent reports (a state change, for one) says nothing about this
 * conversation and must not be read as its own.
 */
const SUB_AGENT_ITEM_EVENTS: ReadonlySet<string> = new Set([
  "toolApprovalRequested",
  "toolApproved",
  "toolDenied",
  "toolCalled",
  "toolResult",
  "toolError",
  "toolTaskStarted",
  "toolTaskFinished",
  "toolElicitationRequested",
  "toolElicitationResponded",
]);

/** True when the event came from a sub-agent, not from the conversation itself. */
export function isSubAgentEvent(event: WidgetEvent): boolean {
  return Boolean(event.origin?.conversationId);
}

function foldEvent(items: TimelineItem[], event: WidgetEvent): TimelineItem[] {
  const origin = isSubAgentEvent(event) ? event.origin : undefined;
  if (origin && !SUB_AGENT_ITEM_EVENTS.has(event.type)) return items;
  switch (event.type) {
    case "userMessage":
      return upsertById(items, {
        kind: "message",
        id: event.id,
        role: "user",
        content: event.userMessage.content,
        createdAt: event.createdAt,
        sequence: event.sequence,
      });
    case "assistantMessageDelta":
      return appendDelta(items, event.createdAt, event.assistantMessageDelta.completionId, event.assistantMessageDelta.text);
    case "assistantMessage":
      // The durable message replaces its completion's streamed text. Any
      // other streaming bubble belongs to a completion that was retried
      // under a new id and will never be finalized.
      return upsertById(dropStreaming(items), {
        kind: "message",
        id: event.id,
        role: "assistant",
        // Tool-only assistant events may omit or null content on the wire,
        // despite the generated SDK type declaring it as a string.
        content: event.assistantMessage.content ?? "",
        createdAt: event.createdAt,
        sequence: event.sequence,
      });

    case "toolApprovalRequested":
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolApprovalRequested.toolCallId, {
        status: "approvalRequested",
        tool: event.toolApprovalRequested.tool,
      });
    case "toolApproved":
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolApproved.toolCallId, {
        status: "approved",
      });
    case "toolDenied":
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolDenied.toolCallId, {
        status: "denied",
      });
    case "toolCalled":
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolCalled.toolCallId, {
        status: "running",
        tool: event.toolCalled.tool,
        args: toolCallArgs(event.toolCalled),
      });
    case "toolResult":
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolResult.toolCallId, {
        status: "done",
        tool: event.toolResult.tool,
        content: event.toolResult.content,
      });
    case "toolError":
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolError.toolCallId, {
        status: "failed",
        tool: event.toolError.tool,
      });

    case "toolTaskStarted":
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolTaskStarted.toolCallId, {
        status: "running",
        tool: event.toolTaskStarted.tool,
        task: { state: "working", statusMessage: event.toolTaskStarted.statusMessage || undefined },
      });
    case "toolTaskFinished": {
      const state = TASK_END_STATE[event.toolTaskFinished.state] ?? "failed";
      // Completed work is followed by the call's result, so the call keeps
      // running until it lands. Any other ending is followed by the call's
      // error; the call is marked failed here already, so that it stops
      // reading as working even if that error never arrives. A result or
      // error that was folded first is kept.
      return upsertTool(items, event.id, event.createdAt, event.sequence, origin, event.toolTaskFinished.toolCallId, {
        status: state === "completed" ? "running" : "failed",
        yields: true,
        tool: event.toolTaskFinished.tool,
        task: { state },
      });
    }

    case "toolElicitationRequested":
      return upsertElicitation(
        items,
        event.createdAt,
        event.sequence,
        event.toolElicitationRequested.elicitation,
        event.toolElicitationRequested.tool,
        origin,
      );
    case "toolElicitationResponded": {
      const { elicitationId, action, content } = event.toolElicitationResponded;
      const response: WidgetElicitationResponse = { action, content };
      const known = items.some((item) => item.kind === "elicitation" && item.id === elicitationId);
      if (!known) return holdEarlyResponse(items, elicitationId, response);
      return reconcileElicitation(items, elicitationId, { state: "WIDGET_ELICITATION_STATE_RESPONDED", response });
    }

    // A run that ends without an assistant message leaves its streamed text
    // unfinished, so it is dropped.
    case "error":
      return upsertById(dropStreaming(items), {
        kind: "notice",
        id: event.id,
        notice: "error",
        message: event.error.message,
        createdAt: event.createdAt,
        sequence: event.sequence,
      });
    case "cancelled":
      return upsertById(dropStreaming(items), {
        kind: "notice",
        id: event.id,
        notice: "cancelled",
        createdAt: event.createdAt,
        sequence: event.sequence,
      });
    case "timedOut":
      return upsertById(dropStreaming(items), {
        kind: "notice",
        id: event.id,
        notice: "timedOut",
        createdAt: event.createdAt,
        sequence: event.sequence,
      });

    case "stateChanged": {
      const state = event.stateChanged.toState;
      const working = state === "WIDGET_OBJECTIVE_STATE_PENDING" || state === "WIDGET_OBJECTIVE_STATE_RUNNING";
      return working ? items : dropStreaming(items);
    }

    default:
      // Forward compatibility: unknown event types render nothing.
      return items;
  }
}

/**
 * Grows the streaming bubble for a completion. Fragments arrive in order
 * and only when the stream saw the completion from its start (the server
 * enforces both), so appending is enough. The bubble has no sequence: it
 * belongs after everything delivered so far, and it is replaced by the
 * durable message before anything newer lands.
 */
function appendDelta(items: TimelineItem[], createdAt: string, completionId: string, text: string): TimelineItem[] {
  const id = STREAMING_ITEM_PREFIX + completionId;
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) {
    return [...items, { kind: "message", id, role: "assistant", content: text, createdAt, streaming: true }];
  }
  return items.map((item, i) => (i === index && item.kind === "message" ? { ...item, content: item.content + text } : item));
}

/** Removes every streaming bubble. */
export function dropStreaming(items: TimelineItem[]): TimelineItem[] {
  return items.some(isStreaming) ? carryEarlyResponses(items, items.filter((item) => !isStreaming(item))) : items;
}

function isStreaming(item: TimelineItem): boolean {
  return item.kind === "message" && item.streaming === true;
}

/**
 * True while a tool call waits on long-running work the tool started. False
 * for an ordinary running call, and once the work or the call has ended.
 */
export function isToolWorking(item: ToolItem): boolean {
  return item.status === "running" && item.task?.state === "working";
}

/** True while an elicitation still waits for the visitor's answer. */
export function isElicitationOpen(item: ElicitationItem): boolean {
  return isOpenState(item.state);
}

function isOpenState(state: WidgetElicitationState): boolean {
  return state === "WIDGET_ELICITATION_STATE_CREATED" || state === "WIDGET_ELICITATION_STATE_PENDING";
}

/**
 * Brings elicitation items up to date with elicitations read from the API
 * (list, retrieve, or the respond call's result). This is how an expired or
 * cancelled request is learned: no event reports either. Only elicitations
 * already in the timeline are updated, since an item's position comes from
 * its event. Returns the same array when nothing changed.
 */
export function applyElicitations(items: TimelineItem[], elicitations: WidgetElicitation[]): TimelineItem[] {
  let next = items;
  for (const elicitation of elicitations) {
    next = reconcileElicitation(next, elicitation.id, {
      state: elicitation.state,
      response: elicitation.response,
      elicitation,
    });
  }
  return carryEarlyResponses(items, next);
}

function upsertElicitation(
  items: TimelineItem[],
  createdAt: string,
  sequence: number | undefined,
  elicitation: WidgetElicitation,
  tool: WidgetToolReference | undefined,
  origin: ItemOrigin | undefined,
): TimelineItem[] {
  const exists = items.some((item) => item.kind === "elicitation" && item.id === elicitation.id);
  if (exists) {
    // A replayed request: it carries the state the request opened with, which
    // must not reopen one that has since been answered or closed.
    return reconcileElicitation(items, elicitation.id, { state: elicitation.state, response: elicitation.response });
  }
  // A response that was folded before this request answers it now.
  const early = earlyResponses.get(items)?.get(elicitation.id);
  const inserted = insertBySequence(items, {
    kind: "elicitation",
    id: elicitation.id,
    toolCallId: elicitation.toolCallId,
    tool,
    elicitation,
    state: early ? "WIDGET_ELICITATION_STATE_RESPONDED" : elicitation.state,
    response: early ?? elicitation.response,
    ...(origin ? { origin } : {}),
    createdAt,
    sequence,
  });
  return orderElicitationRound(inserted, elicitation.toolCallId, elicitation.turnSequence);
}

/**
 * An elicitation's state only moves forward: an open state never replaces
 * an answered, expired or cancelled one, whichever order events and reads
 * arrive in.
 */
function reconcileElicitation(
  items: TimelineItem[],
  elicitationId: string,
  update: { state: WidgetElicitationState; response?: WidgetElicitationResponse; elicitation?: WidgetElicitation },
): TimelineItem[] {
  const index = items.findIndex((item) => item.kind === "elicitation" && item.id === elicitationId);
  const current = items[index];
  if (!current || current.kind !== "elicitation") return items;
  const reopens = isOpenState(update.state) && !isOpenState(current.state);
  const state = reopens ? current.state : update.state;
  const response = reopens ? current.response : (update.response ?? current.response);
  if (state === current.state && sameResponse(response, current.response)) return items;
  const elicitation = update.elicitation && !reopens ? update.elicitation : current.elicitation;
  return items.map((item, i) => (i === index ? { ...current, state, response, elicitation } : item));
}

function sameResponse(a: WidgetElicitationResponse | undefined, b: WidgetElicitationResponse | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.action === b.action && JSON.stringify(a.content ?? null) === JSON.stringify(b.content ?? null);
}

/**
 * The requests of one round of a tool call can arrive in any order. They
 * keep the positions they hold in the timeline and are placed into them by
 * request key, so a round always reads in the same order.
 */
function orderElicitationRound(items: TimelineItem[], toolCallId: string, turnSequence: number): TimelineItem[] {
  const slots: number[] = [];
  const round: ElicitationItem[] = [];
  items.forEach((item, i) => {
    if (item.kind !== "elicitation" || item.toolCallId !== toolCallId || item.elicitation.turnSequence !== turnSequence) return;
    slots.push(i);
    round.push(item);
  });
  const ordered = [...round].sort(compareRequestKeys);
  if (ordered.every((item, i) => item === round[i])) return items;
  const next = [...items];
  slots.forEach((slot, i) => {
    next[slot] = ordered[i];
  });
  return next;
}

function compareRequestKeys(a: ElicitationItem, b: ElicitationItem): number {
  const left = a.elicitation.requestKey;
  const right = b.elicitation.requestKey;
  if (left !== right) return left < right ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function upsertById(items: TimelineItem[], item: MessageItem | NoticeItem): TimelineItem[] {
  const index = items.findIndex((existing) => existing.id === item.id || sameSequence(existing, item));
  if (index === -1) return insertBySequence(items, item);
  return items.map((existing, i) => (i === index ? item : existing));
}

function sameSequence(a: TimelineItem, b: TimelineItem): boolean {
  return (a.sequence ?? 0) > 0 && a.kind === b.kind && a.sequence === b.sequence;
}

/** Inserts an item before the first item created by a later event. */
function insertBySequence(items: TimelineItem[], item: TimelineItem): TimelineItem[] {
  const sequence = item.sequence ?? 0;
  const index = sequence > 0 ? items.findIndex((existing) => (existing.sequence ?? 0) > sequence) : -1;
  if (index === -1) return [...items, item];
  return [...items.slice(0, index), item, ...items.slice(index)];
}

/**
 * A call's lifecycle only moves forward. Events can arrive out of order or
 * more than once — a bare tool with alwaysSetResult emits toolResult before
 * toolCalled, and history replay re-delivers frames — so folding is ranked:
 * a lower-ranked status never overwrites a higher one, while the event's
 * tool reference, arguments, and content still enrich the item. done and
 * failed share a rank, so between them the latest event wins. denied ranks
 * above both: the runtime records the visitor's refusal as a toolResult
 * too (toolDenied, then toolResult for the same call), and that result
 * must not relabel the call as finished.
 *
 * A tool's long-running work folds the same way. Its start is a running
 * call, so it never reopens one that has a result or an error; its end
 * never returns the work to "working", whichever order the two arrive in.
 */
const STATUS_RANK: Record<ToolStatus, number> = {
  approvalRequested: 0,
  approved: 1,
  running: 2,
  done: 3,
  failed: 3,
  denied: 4,
};

function upsertTool(
  items: TimelineItem[],
  eventId: string,
  createdAt: string,
  sequence: number | undefined,
  origin: ItemOrigin | undefined,
  toolCallId: string,
  update: {
    status: ToolStatus;
    /** The status also gives way to one of its own rank that is already there. */
    yields?: boolean;
    tool?: WidgetToolReference;
    content?: unknown;
    args?: unknown;
    task?: ToolTask;
  },
): TimelineItem[] {
  const { yields, ...fields } = update;
  const index = items.findIndex((item) => item.kind === "tool" && item.toolCallId === toolCallId);
  if (index === -1) {
    return insertBySequence(items, { kind: "tool", id: eventId, toolCallId, createdAt, sequence, ...(origin ? { origin } : {}), ...fields });
  }
  return items.map((item, i) => {
    if (i !== index || item.kind !== "tool") return item;
    const rank = STATUS_RANK[update.status] - STATUS_RANK[item.status];
    const regresses = rank < 0 || (rank === 0 && yields === true);
    return {
      ...item,
      id: eventId,
      status: regresses ? item.status : update.status,
      tool: update.tool ?? item.tool,
      args: update.args ?? item.args,
      content: update.content ?? item.content,
      task: mergeTask(item.task, update.task),
      ...(item.origin ?? origin ? { origin: item.origin ?? origin } : {}),
    };
  });
}

/**
 * How a toolTaskFinished state reads on the item. A state missing here is
 * one this version does not know; the work has still ended, so it reads as
 * failed.
 */
const TASK_END_STATE: Partial<Record<string, ToolTaskState>> = {
  WIDGET_TOOL_TASK_STATE_COMPLETED: "completed",
  WIDGET_TOOL_TASK_STATE_FAILED: "failed",
  WIDGET_TOOL_TASK_STATE_CANCELLED: "cancelled",
  WIDGET_TOOL_TASK_STATE_LOST: "lost",
  WIDGET_TOOL_TASK_STATE_TIMED_OUT: "timedOut",
};

/**
 * Work that has ended is never put back to "working" by a replayed start,
 * and the status message survives the events that do not carry one.
 */
function mergeTask(current: ToolTask | undefined, update: ToolTask | undefined): ToolTask | undefined {
  if (!update || !current) return update ?? current;
  const reopens = update.state === "working" && current.state !== "working";
  return {
    state: reopens ? current.state : update.state,
    statusMessage: update.statusMessage ?? current.statusMessage,
  };
}

/**
 * Arguments for tools opted into sharing them with widget sessions. Tolerant
 * to the wire field name until the SDK regenerates with the new event shape.
 */
function toolCallArgs(payload: object): unknown {
  const record = payload as Record<string, unknown>;
  return record.arguments ?? record.args;
}

/** Where a sub-agent stands. "working" until it stops; "waiting" once it has answered and may be asked again. */
export type SubAgentState = "working" | "waiting" | "completed" | "failed" | "cancelled" | "timedOut";

/** A sub-agent the conversation's agent started, as far as its events have shown. */
export interface SubAgent {
  /** The sub-agent's own conversation: the origin.conversationId of its items. */
  conversationId: string;
  agentName: string;
  /** The conversation that started it, when known: this one, or another sub-agent. */
  parentConversationId?: string;
  state: SubAgentState;
  /** When the sub-agent was first seen or its state last changed. */
  updatedAt: string;
}

const SUB_AGENT_STATE: Partial<Record<string, SubAgentState>> = {
  WIDGET_SUB_AGENT_STATUS_PENDING: "working",
  WIDGET_SUB_AGENT_STATUS_RUNNING: "working",
  WIDGET_SUB_AGENT_STATUS_WAITING: "waiting",
  WIDGET_SUB_AGENT_STATUS_COMPLETED: "completed",
  WIDGET_SUB_AGENT_STATUS_FAILED: "failed",
  WIDGET_SUB_AGENT_STATUS_CANCELLED: "cancelled",
  WIDGET_SUB_AGENT_STATUS_TIMED_OUT: "timedOut",
};

/**
 * How a sub-agent's own state change reads. All of them are sent when all of
 * its activity is shown; otherwise only its cancellation is, which nothing
 * else reports.
 */
const SUB_AGENT_STATE_CHANGED: Partial<Record<string, SubAgentState>> = {
  WIDGET_OBJECTIVE_STATE_PENDING: "working",
  WIDGET_OBJECTIVE_STATE_RUNNING: "working",
  WIDGET_OBJECTIVE_STATE_WAITING: "waiting",
  WIDGET_OBJECTIVE_STATE_FINALIZED: "completed",
  WIDGET_OBJECTIVE_STATE_FAILED: "failed",
  WIDGET_OBJECTIVE_STATE_CANCELLED: "cancelled",
  WIDGET_OBJECTIVE_STATE_TIMED_OUT: "timedOut",
};

/** A sub-agent's events that only a sub-agent at work sends. */
const SUB_AGENT_WORKS: ReadonlySet<WidgetEvent["type"]> = new Set(["toolCalled", "toolApprovalRequested", "toolElicitationRequested"]);

/** True while a sub-agent is still doing its work. */
export function isSubAgentWorking(subAgent: SubAgent): boolean {
  return subAgent.state === "working";
}

/**
 * Folds events into the list of sub-agents, in the order they were first
 * seen. A sub-agent is learned from the event that announces it, from a
 * change in its status, or from any event that names it as its origin.
 * Returns the same array when nothing changed.
 */
export function applySubAgents(subAgents: SubAgent[], events: WidgetEvent[]): SubAgent[] {
  let next = subAgents;
  for (const event of events) next = applySubAgent(next, event);
  return next;
}

function applySubAgent(subAgents: SubAgent[], event: WidgetEvent): SubAgent[] {
  // The event's own origin is the sub-agent that reported it: the parent of
  // any sub-agent the event is about.
  const reportedBy = isSubAgentEvent(event) ? event.origin : undefined;
  const at = event.createdAt;
  // What the event says about the sub-agent that reported it. Its own state
  // change says where it stands. A new tool call or request says it is at
  // work, which matters for a sub-agent that stopped and was asked again:
  // no update announces that it is running.
  const reported = !reportedBy
    ? undefined
    : event.type === "stateChanged"
      ? SUB_AGENT_STATE_CHANGED[event.stateChanged.toState]
      : SUB_AGENT_WORKS.has(event.type)
        ? "working"
        : undefined;
  let next = reportedBy ? noteSubAgent(subAgents, at, { ...reportedBy }, reported) : subAgents;
  switch (event.type) {
    case "subAgentStarted":
      next = noteSubAgent(next, at, {
        conversationId: event.subAgentStarted.conversationId,
        agentName: event.subAgentStarted.agentName,
        parentConversationId: reportedBy?.conversationId ?? event.conversationId,
      });
      break;
    case "subAgentUpdated": {
      // A status this version does not know leaves the state as it was.
      const state = SUB_AGENT_STATE[event.subAgentUpdated.status];
      next = noteSubAgent(
        next,
        at,
        {
          conversationId: event.subAgentUpdated.conversationId,
          agentName: event.subAgentUpdated.agentName,
          parentConversationId: reportedBy?.conversationId ?? event.conversationId,
        },
        state,
      );
      break;
    }
  }
  return next;
}

/** Adds a sub-agent as working, or fills in what an earlier event left out and moves its state. */
function noteSubAgent(
  subAgents: SubAgent[],
  at: string,
  seen: { conversationId: string; agentName?: string; parentConversationId?: string },
  state?: SubAgentState,
): SubAgent[] {
  if (!seen.conversationId) return subAgents;
  const index = subAgents.findIndex((subAgent) => subAgent.conversationId === seen.conversationId);
  if (index === -1) {
    return [
      ...subAgents,
      {
        conversationId: seen.conversationId,
        agentName: seen.agentName ?? "",
        ...(seen.parentConversationId ? { parentConversationId: seen.parentConversationId } : {}),
        state: state ?? "working",
        updatedAt: at,
      },
    ];
  }
  const current = subAgents[index];
  const agentName = current.agentName || seen.agentName || "";
  const parentConversationId = current.parentConversationId ?? (seen.parentConversationId || undefined);
  const nextState = state ?? current.state;
  if (agentName === current.agentName && parentConversationId === current.parentConversationId && nextState === current.state) {
    return subAgents;
  }
  return subAgents.map((subAgent, i) =>
    i === index
      ? {
          ...current,
          agentName,
          ...(parentConversationId ? { parentConversationId } : {}),
          state: nextState,
          updatedAt: nextState === current.state ? current.updatedAt : at,
        }
      : subAgent,
  );
}

/**
 * The sub-agents that belong to the run in progress: every one still
 * working, and every one that stopped since the last message or notice of
 * the conversation. Like activeTools, the list empties once the agent's
 * reply arrives and its sub-agents are done.
 *
 * Pass `ended` once the conversation itself has closed. Nothing reports a
 * sub-agent that was still working at that point, so none is shown as
 * working after it.
 */
export function activeSubAgents(subAgents: SubAgent[], items: TimelineItem[], options: { ended?: boolean } = {}): SubAgent[] {
  const boundary = items.findLast((item) => (item.kind === "message" && !item.streaming) || item.kind === "notice");
  const since = boundary ? Date.parse(boundary.createdAt) : Number.NEGATIVE_INFINITY;
  return subAgents.filter((subAgent) =>
    isSubAgentWorking(subAgent) ? !options.ended : !(Date.parse(subAgent.updatedAt) < since),
  );
}

/**
 * The tool calls to show as in flight when the conversation has sub-agents:
 * activeTools, plus every call of a sub-agent that is still open while that
 * sub-agent works, wherever it sits in the timeline.
 *
 * The conversation's agent keeps talking while its sub-agents work, so a
 * sub-agent's approval request can be followed by a message. It still waits
 * for the visitor, and must not leave with the run that the message ended.
 * A call that is still open when its sub-agent stops is dropped: not every
 * outcome of a sub-agent's call is sent.
 */
export function activeToolsWithSubAgents(items: TimelineItem[], subAgents: SubAgent[]): ToolItem[] {
  const trailing = new Set(activeTools(items));
  const working = new Set(subAgents.filter(isSubAgentWorking).map((subAgent) => subAgent.conversationId));
  return items.filter((item): item is ToolItem => {
    if (item.kind !== "tool") return false;
    if (!item.origin) return trailing.has(item);
    const open = item.status === "approvalRequested" || item.status === "approved" || item.status === "running";
    return open ? working.has(item.origin.conversationId) : trailing.has(item);
  });
}

/**
 * The tool calls currently in flight: the contiguous run of tool items after
 * the last message or notice. When the next assistant message (or a terminal
 * notice) folds in, it lands after them and the run empties — so a bottom
 * activity bar naturally clears when the agent's reply arrives. Elicitations
 * belong to a call that is still running, so they do not end the run.
 */
export function activeTools(items: TimelineItem[]): ToolItem[] {
  const out: ToolItem[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "elicitation") continue;
    if (item.kind !== "tool") break;
    out.unshift(item);
  }
  return out;
}

/**
 * True while the agent still owes the visitor a response: the visitor spoke
 * last, or tools are churning between assistant segments. False once the
 * trailing item is an assistant message, a terminal notice, a tool call
 * waiting on the visitor's approval, or a tool's request for input that the
 * visitor has not answered.
 */
export function awaitingReply(items: TimelineItem[]): boolean {
  let index = items.length - 1;
  for (; index >= 0; index--) {
    const item = items[index];
    if (item.kind !== "elicitation") break;
    if (isElicitationOpen(item)) return false;
  }
  const last = items[index];
  if (!last || last.kind === "elicitation") return false;
  if (last.kind === "notice") return false;
  if (last.kind === "message") return last.role === "user";
  return last.status !== "approvalRequested" && last.status !== "denied";
}
