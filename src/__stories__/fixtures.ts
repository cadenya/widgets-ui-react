import type { WidgetConversation, WidgetElicitation, WidgetEvent } from "@cadenya/widgets";
import fakerEvents from "../__fixtures__/faker-conversation.json";
import { applyEvents, type TimelineItem } from "../timeline.js";
import { ELICITATION_SCHEMAS, RESOURCE_CARDS, TOOLS } from "./mock-client.js";

/** A real captured conversation against the Faker demo agent (31 events). */
export const FAKER_EVENTS = fakerEvents as WidgetEvent[];
export const FAKER_CONVERSATION_ID = FAKER_EVENTS[0].conversationId;

export const FAKER_CONVERSATION: WidgetConversation = {
  id: FAKER_CONVERSATION_ID,
  state: "STATE_OPEN",
  title: "Hi! What can you help me with?",
  createdAt: FAKER_EVENTS[0].createdAt,
  lastActiveAt: FAKER_EVENTS.at(-1)!.createdAt,
};

export const FAKER_TIMELINE: TimelineItem[] = applyEvents([], FAKER_EVENTS);

function conv(id: string, title: string, minutesAgo: number, state: WidgetConversation["state"] = "STATE_OPEN"): WidgetConversation {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return { id, state, title, createdAt: at, lastActiveAt: at };
}

/**
 * A finished conversation whose tool calls are resource cards, for the
 * inline-placement stories: reopening it must show the cards with their
 * arguments and results, without re-running anything.
 */
export const CARDS_CONVERSATION_ID = "obj_01STORY00000000000000CARDS";
export const CARDS_CONVERSATION: WidgetConversation = conv(CARDS_CONVERSATION_ID, "Show my agents as cards", 25);

export const CARDS_EVENTS: WidgetEvent[] = (() => {
  let t = Date.now() - 60_000 * 25;
  let n = 0;
  const ev = (partial: Record<string, unknown>): WidgetEvent => {
    t += 1_500;
    n += 1;
    return {
      id: `objevt_CARDS${String(n).padStart(4, "0")}`,
      conversationId: CARDS_CONVERSATION_ID,
      createdAt: new Date(t).toISOString(),
      ...partial,
    } as WidgetEvent;
  };
  const out: WidgetEvent[] = [
    ev({ type: "userMessage", userMessage: { content: "Show my agents as cards" } }),
    ev({ type: "assistantMessage", assistantMessage: { content: "" } }),
  ];
  RESOURCE_CARDS.forEach((card, i) => {
    const toolCallId = `toolcall_CARDS${i}`;
    out.push(
      ev({ type: "toolCalled", toolCalled: { toolCallId, tool: TOOLS.displayResource, arguments: card } }),
      ev({ type: "toolResult", toolResult: { toolCallId, tool: TOOLS.displayResource, content: { presented: true } } }),
    );
  });
  out.push(ev({ type: "assistantMessage", assistantMessage: { content: "That's both of them. Want details on either?" } }));
  return out;
})();

/**
 * A conversation a visitor comes back to, whose tool asked for input five
 * times: answered, declined, expired, cancelled, and one still waiting. The
 * events replay every request as it opened; the elicitations are how the API
 * reads them now, which is where the expired and cancelled ones show.
 */
export const ELICITATION_CONVERSATION_ID = "obj_01STORY0000000000000ELICIT";
export const ELICITATION_CONVERSATION: WidgetConversation = conv(ELICITATION_CONVERSATION_ID, "Book a table for Friday", 12);

function elicitation(
  key: string,
  toolCallId: string,
  turnSequence: number,
  message: string,
  requestedSchema: Record<string, unknown> | undefined,
  expiresInMinutes: number,
): WidgetElicitation {
  return {
    id: `elicit_STORY${key}`,
    toolCallId,
    turnSequence,
    requestKey: key,
    message,
    requestedSchema,
    state: "WIDGET_ELICITATION_STATE_PENDING",
    createdAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    expiresAt: new Date(Date.now() + expiresInMinutes * 60_000).toISOString(),
  };
}

const ELICITATION_REQUESTS = {
  answered: elicitation("0001", "toolcall_ELICIT1", 1, "Who is the booking for?", ELICITATION_SCHEMAS.contact, -2),
  declined: elicitation("0002", "toolcall_ELICIT1", 1, "What kind of table would you like?", ELICITATION_SCHEMAS.booking, -2),
  expired: elicitation("0003", "toolcall_ELICIT2", 1, "Add a note for the restaurant?", {
    type: "object",
    properties: { note: { type: "string", title: "Note", maxLength: 200 } },
  }, -1),
  cancelled: elicitation("0004", "toolcall_ELICIT3", 1, "Charge the card on file for the deposit?", undefined, 10),
  pending: elicitation("0005", "toolcall_ELICIT4", 1, "When should I book it for?", {
    type: "object",
    properties: {
      date: { type: "string", title: "Date", format: "date" },
      remind: { type: "boolean", title: "Send me a reminder", default: true },
    },
    required: ["date"],
  }, 30),
};

const CONTACT_ANSWER = { name: "Ada Lovelace", email: "ada@example.com" };

export const ELICITATION_EVENTS: WidgetEvent[] = (() => {
  let t = Date.now() - 60_000 * 12;
  let n = 0;
  const ev = (partial: Record<string, unknown>): WidgetEvent => {
    t += 1_500;
    n += 1;
    return {
      id: `objevt_ELICIT${String(n).padStart(4, "0")}`,
      conversationId: ELICITATION_CONVERSATION_ID,
      createdAt: new Date(t).toISOString(),
      ...partial,
    } as WidgetEvent;
  };
  const tool = TOOLS.bookTable;
  const requested = (request: WidgetElicitation) =>
    ev({ type: "toolElicitationRequested", toolElicitationRequested: { toolCallId: request.toolCallId, elicitation: request, tool } });
  const called = (request: WidgetElicitation) => ev({ type: "toolCalled", toolCalled: { toolCallId: request.toolCallId, tool } });
  const { answered, declined, expired, cancelled, pending } = ELICITATION_REQUESTS;
  return [
    ev({ type: "userMessage", userMessage: { content: "Book a table for Friday" } }),
    ev({ type: "assistantMessage", assistantMessage: { content: "I can book that. The booking tool needs a few details from you." } }),
    called(answered),
    // The round's requests are committed out of key order on purpose.
    requested(declined),
    requested(answered),
    ev({
      type: "toolElicitationResponded",
      toolElicitationResponded: { toolCallId: answered.toolCallId, elicitationId: answered.id, action: "WIDGET_ELICITATION_ACTION_ACCEPT", content: CONTACT_ANSWER },
    }),
    ev({
      type: "toolElicitationResponded",
      toolElicitationResponded: { toolCallId: declined.toolCallId, elicitationId: declined.id, action: "WIDGET_ELICITATION_ACTION_DECLINE" },
    }),
    ev({ type: "toolResult", toolResult: { toolCallId: answered.toolCallId, tool } }),
    called(expired),
    requested(expired),
    ev({ type: "toolError", toolError: { toolCallId: expired.toolCallId, tool } }),
    called(cancelled),
    requested(cancelled),
    ev({ type: "toolError", toolError: { toolCallId: cancelled.toolCallId, tool } }),
    ev({ type: "assistantMessage", assistantMessage: { content: "Let me try that once more." } }),
    called(pending),
    requested(pending),
  ];
})();

export const ELICITATIONS: WidgetElicitation[] = [
  {
    ...ELICITATION_REQUESTS.answered,
    state: "WIDGET_ELICITATION_STATE_RESPONDED",
    response: { action: "WIDGET_ELICITATION_ACTION_ACCEPT", content: CONTACT_ANSWER },
  },
  {
    ...ELICITATION_REQUESTS.declined,
    state: "WIDGET_ELICITATION_STATE_RESPONDED",
    response: { action: "WIDGET_ELICITATION_ACTION_DECLINE" },
  },
  { ...ELICITATION_REQUESTS.expired, state: "WIDGET_ELICITATION_STATE_EXPIRED" },
  { ...ELICITATION_REQUESTS.cancelled, state: "WIDGET_ELICITATION_STATE_CANCELLED" },
  ELICITATION_REQUESTS.pending,
];

export const CONVERSATION_ELICITATIONS: Record<string, WidgetElicitation[]> = {
  [ELICITATION_CONVERSATION_ID]: ELICITATIONS,
};

/** A sidebar's worth of past conversations, one of them still responding. */
export const CONVERSATIONS: WidgetConversation[] = [
  conv("obj_01STORY000000000000000001", "Where is my order?", 3, "STATE_RESPONDING"),
  FAKER_CONVERSATION,
  CARDS_CONVERSATION,
  ELICITATION_CONVERSATION,
  conv("obj_01STORY000000000000000002", "Change my shipping address to 42 Wallaby Way, Sydney", 90),
  conv("obj_01STORY000000000000000003", "Refund request", 60 * 5),
  conv("obj_01STORY000000000000000004", "", 60 * 26),
  conv("obj_01STORY000000000000000005", "How do I connect the Faker MCP server to my workspace?", 60 * 50, "STATE_CLOSED"),
];

/** Short scripted history for the non-fixture conversations above. */
function history(conversationId: string, turns: Array<["user" | "assistant", string]>): WidgetEvent[] {
  let t = Date.now() - 60_000 * 10;
  return turns.map(([role, content], i) => {
    t += 4_000;
    const base = { id: `objevt_${conversationId.slice(-8)}${String(i).padStart(4, "0")}`, conversationId, createdAt: new Date(t).toISOString() };
    return role === "user"
      ? ({ ...base, type: "userMessage", userMessage: { content } } as WidgetEvent)
      : ({ ...base, type: "assistantMessage", assistantMessage: { content } } as WidgetEvent);
  });
}

export const CONVERSATION_EVENTS: Record<string, WidgetEvent[]> = {
  [CARDS_CONVERSATION_ID]: CARDS_EVENTS,
  [ELICITATION_CONVERSATION_ID]: ELICITATION_EVENTS,
  [FAKER_CONVERSATION_ID]: FAKER_EVENTS,
  obj_01STORY000000000000000001: history("obj_01STORY000000000000000001", [
    ["user", "Where is my order? It's been a week."],
    ["assistant", "Sorry about the wait! Let me look up your most recent order."],
    ["user", "It's ord_8891."],
  ]),
  obj_01STORY000000000000000002: history("obj_01STORY000000000000000002", [
    ["user", "Change my shipping address to 42 Wallaby Way, Sydney"],
    ["assistant", "Done — future orders will ship to **42 Wallaby Way, Sydney**. Anything else?"],
  ]),
  obj_01STORY000000000000000003: history("obj_01STORY000000000000000003", [
    ["user", "Refund request"],
    ["assistant", "I can help with that. Which order would you like refunded?"],
  ]),
  obj_01STORY000000000000000004: history("obj_01STORY000000000000000004", [["user", "hi"]]),
  obj_01STORY000000000000000005: history("obj_01STORY000000000000000005", [
    ["user", "How do I connect the Faker MCP server to my workspace?"],
    [
      "assistant",
      "Head to **Settings → Integrations → MCP servers** and add `https://faker.example.com/mcp`. " +
        "Once it's connected, its tools show up under *Tools* and you can attach them to any agent.\n\n" +
        "| Step | Where |\n|---|---|\n| Add server | Settings → Integrations |\n| Attach tools | Agent → Tools |",
    ],
  ]),
};

/** Markdown that stresses every element the assistant bubble styles. */
export const MARKDOWN_KITCHEN_SINK = `# Heading one
## Heading two

A paragraph with **bold**, *italic*, ~~strike~~, \`inline code\`, and a [link](https://cadenya.com).

> A blockquote that goes on for a little while so it wraps onto a second line inside the bubble.

- Unordered item
- Another item
  - Nested item
1. Ordered one
2. Ordered two

\`\`\`ts
export function greet(name: string) {
  return \`Hello, \${name}!\`;
}
\`\`\`

| Column | Value |
|---|---|
| Alpha | 1 |
| Beta | 22 |
| Gamma | 333 |

---

- [x] Task done
- [ ] Task pending
`;
