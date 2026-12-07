// @vitest-environment jsdom
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { WidgetConversation, WidgetElicitation, WidgetEvent } from "@cadenya/widgets";
import { WidgetClientProvider } from "../context.js";
import { approvalAgent, createMockClient, TOOLS } from "../__stories__/mock-client.js";
import type { ToolRenderProps } from "../tool-registry.js";
import { ConversationsPanel } from "./conversations-panel.js";
import { PageToolsProvider, usePageTool, useToolComponent } from "../page-tools.js";

const TOOL = { id: "tool_01DISPLAY", externalId: "display_resource", name: "DisplayResource" };
const ARGS = { name: "Faker", resource_type: "agent", labels: { env: "demo" } };

function conversation(id: string): WidgetConversation {
  const at = "2026-08-14T00:00:00Z";
  return { id, state: "STATE_OPEN", title: `Conversation ${id}`, createdAt: at, lastActiveAt: at };
}

function events(conversationId: string, toolCalled: Record<string, unknown>): WidgetEvent[] {
  const at = "2026-08-14T00:00:00Z";
  return [
    { id: "e1", conversationId, createdAt: at, type: "userMessage", userMessage: { content: "Show a card" } },
    { id: "e2", conversationId, createdAt: at, type: "assistantMessage", assistantMessage: { content: "" } },
    // Trailing tool call with no reply after it: still active, so the
    // registered renderer is mounted in the activity area.
    { id: "e3", conversationId, createdAt: at, type: "toolCalled", toolCalled: { toolCallId: "tc1", tool: TOOL, ...toolCalled } },
  ] as WidgetEvent[];
}

async function renderPanelWith(toolCalled: Record<string, unknown>) {
  const renderer = vi.fn((_props: ToolRenderProps) => <div data-testid="card">card</div>);
  const { client } = createMockClient({
    latency: 0,
    conversations: [conversation("c1")],
    events: { c1: events("c1", toolCalled) },
  });
  render(
    <WidgetClientProvider client={client}>
      <ConversationsPanel toolComponents={{ display_resource: renderer }} />
    </WidgetClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));
  await screen.findByTestId("card");
  return renderer;
}

describe("ConversationsPanel custom tool renderers", () => {
  it("forwards exposed arguments as `args`", async () => {
    const renderer = await renderPanelWith({ arguments: ARGS });
    const props = renderer.mock.calls.at(-1)![0];
    expect(props.args).toEqual(ARGS);
    expect(props.toolCall).toEqual({ toolCallId: "tc1", tool: TOOL });
    expect(props.status).toBe("running");
  });

  it("leaves `args` undefined when the runtime did not expose them", async () => {
    const renderer = await renderPanelWith({});
    const props = renderer.mock.calls.at(-1)![0];
    expect(props.args).toBeUndefined();
    expect("args" in props).toBe(true);
    expect(props.status).toBe("running");
  });
});

/** A finished conversation: an assistant turn that presented two cards, then replied. */
function historyWithCards(conversationId: string): WidgetEvent[] {
  const at = "2026-08-14T00:00:00Z";
  const base = (id: string) => ({ id, conversationId, createdAt: at });
  return [
    { ...base("e1"), type: "userMessage", userMessage: { content: "Show my agents" } },
    { ...base("e2"), type: "assistantMessage", assistantMessage: { content: "" } },
    { ...base("e3"), type: "toolCalled", toolCalled: { toolCallId: "tc1", tool: TOOL, arguments: { name: "Faker" } } },
    { ...base("e4"), type: "toolResult", toolResult: { toolCallId: "tc1", tool: TOOL, content: { presented: true } } },
    { ...base("e5"), type: "toolCalled", toolCalled: { toolCallId: "tc2", tool: { id: "tool_02", name: "ListAgents" } } },
    { ...base("e6"), type: "toolResult", toolResult: { toolCallId: "tc2", tool: { id: "tool_02", name: "ListAgents" } } },
    { ...base("e7"), type: "assistantMessage", assistantMessage: { content: "That's all of them." } },
  ] as WidgetEvent[];
}

function PageHandler({ onCall }: { onCall: () => void }) {
  usePageTool("display_resource", () => {
    onCall();
    return { ok: true };
  });
  return null;
}

describe("ConversationsPanel toolPlacement=\"inline\"", () => {
  it("keeps finished tool cards in the thread after the reply and on reopen, without re-running them", async () => {
    const renderer = vi.fn(({ args, status, result }: ToolRenderProps) => (
      <div data-testid="card">
        {(args as { name: string }).name} · {status} · {JSON.stringify(result)}
      </div>
    ));
    const pageHandler = vi.fn();
    const { client } = createMockClient({
      latency: 0,
      conversations: [conversation("c1")],
      events: { c1: historyWithCards("c1") },
    });
    const setToolCallContent = vi.spyOn(client.conversations, "setToolCallContent");
    const { container } = render(
      <WidgetClientProvider client={client}>
        <PageToolsProvider>
          <PageHandler onCall={pageHandler} />
          <ConversationsPanel toolPlacement="inline" toolComponents={{ display_resource: renderer }} />
        </PageToolsProvider>
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));

    const card = await screen.findByTestId("card");
    expect(card.textContent).toBe('Faker · done · {"presented":true}');
    // The reply that followed the cards is there too — the card did not retire.
    await screen.findByText("That's all of them.");
    expect(screen.getByTestId("card")).toBe(card);
    // Unregistered tools fall back to the default chip, also inline.
    expect(container.querySelector(".cdny-thread-tool .cdny-tool")?.textContent).toContain("ListAgents");
    // No activity bar in inline mode.
    expect(container.querySelector(".cdny-activity")).toBeNull();
    // History backfill never re-executes a finished bare call or resubmits its result.
    await waitFor(() => expect(renderer).toHaveBeenCalled());
    expect(pageHandler).not.toHaveBeenCalled();
    expect(setToolCallContent).not.toHaveBeenCalled();
  });

  it("still lets a running bare tool's component submit its result", async () => {
    const renderer = vi.fn(({ status, submit }: ToolRenderProps) => (
      <button data-testid="submit" disabled={status !== "running"} onClick={() => submit("picked")}>
        {status}
      </button>
    ));
    const { client } = createMockClient({
      latency: 0,
      conversations: [conversation("c1")],
      events: { c1: events("c1", { arguments: ARGS }) },
    });
    render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel toolPlacement="inline" toolComponents={{ display_resource: renderer }} />
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));
    const button = await screen.findByTestId("submit");
    expect(button.textContent).toBe("running");
    fireEvent.click(button);
    // The mock turns setToolCallContent into a toolResult event; it folds to done in place.
    await waitFor(() => expect(screen.getByTestId("submit").textContent).toBe("done"));
  });
});

describe("ConversationsPanel denied tool calls", () => {
  const APPROVAL_TOOL = { id: "tool_01APPROVAL", name: "Run approval demo" };

  it("labels a denied call as denied after history reload, despite the trailing toolResult", async () => {
    const at = "2026-08-14T00:00:00Z";
    const base = (id: string) => ({ id, conversationId: "c1", createdAt: at });
    const { client } = createMockClient({
      latency: 0,
      conversations: [conversation("c1")],
      events: {
        c1: [
          { ...base("e1"), type: "userMessage", userMessage: { content: "Run the demo" } },
          { ...base("e2"), type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc1", tool: APPROVAL_TOOL } },
          { ...base("e3"), type: "toolDenied", toolDenied: { toolCallId: "tc1" } },
          { ...base("e4"), type: "toolResult", toolResult: { toolCallId: "tc1", tool: APPROVAL_TOOL } },
        ] as WidgetEvent[],
      },
    });
    const { container } = render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel />
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));
    await waitFor(() => expect(container.querySelector(".cdny-tool")).not.toBeNull());
    expect(container.querySelector(".cdny-tool")?.textContent).toContain("denied");
    expect(container.querySelector(".cdny-tool-denied")).not.toBeNull();
  });

  it("keeps the denied label when the denial result arrives over the live stream", async () => {
    const { client } = createMockClient({ latency: 0, thinkTime: 0, agent: approvalAgent });
    // Inline placement keeps the chip on screen after the agent's reply.
    const { container } = render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel toolPlacement="inline" />
      </WidgetClientProvider>,
    );
    fireEvent.change(await screen.findByPlaceholderText(/get started/i), { target: { value: "Cancel my order" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }, { timeout: 5000 }));
    await waitFor(() => expect(container.querySelector(".cdny-tool-denied")).not.toBeNull());
    // The agent's denial result and closing reply both stream in after the deny.
    await screen.findByText(/left the order as it is/, {}, { timeout: 5000 });
    const chip = container.querySelector(".cdny-tool");
    expect(chip?.classList.contains("cdny-tool-denied")).toBe(true);
    expect(chip?.textContent).toContain(`${TOOLS.cancelOrder.name} denied`);
    expect(container.querySelector(".cdny-tool-done")).toBeNull();
  });
});


describe("ConversationsPanel paginated history", () => {
  it("does not execute a historical call whose result arrives on the next page", async () => {
    const { client } = createMockClient({ latency: 0, conversations: [conversation("c1")] });
    const history = historyWithCards("c1");
    let resolve!: (page: { items: WidgetEvent[] }) => void;
    vi.spyOn(client.conversations, "listEvents")
      .mockResolvedValueOnce({ items: history.slice(0, 3), nextCursor: "page2" } as Awaited<ReturnType<typeof client.conversations.listEvents>>)
      .mockImplementationOnce(() => new Promise<{ items: WidgetEvent[] }>((done) => { resolve = done; }) as ReturnType<typeof client.conversations.listEvents>);
    const handler = vi.fn();
    render(
      <WidgetClientProvider client={client}>
        <PageToolsProvider>
          <PageHandler onCall={handler} />
          <ConversationsPanel />
        </PageToolsProvider>
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));
    await waitFor(() => expect(client.conversations.listEvents).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading conversation…")).toBeTruthy();
    expect(handler).not.toHaveBeenCalled();
    await act(async () => resolve({ items: history.slice(3) }));
    await screen.findByText("That's all of them.");
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("ConversationsPanel connection recovery", () => {
  it("offers a retry for a non-recoverable stream error and preserves the thread", async () => {
    const { client } = createMockClient({
      latency: 0,
      conversations: [conversation("c1")],
      events: {
        c1: [
          {
            id: "e1",
            conversationId: "c1",
            createdAt: "2026-08-14T00:00:00Z",
            type: "userMessage",
            userMessage: { content: "Keep this message" },
          },
        ] as WidgetEvent[],
      },
    });
    vi.spyOn(client.conversations, "streamEvents").mockRejectedValueOnce(
      Object.assign(new Error("Conversation access expired"), { status: 403 }),
    );
    render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel />
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));

    await screen.findByText("Keep this message");
    fireEvent.click(await screen.findByRole("button", { name: "Retry connection" }));

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull(),
    );
    expect(screen.getByText("Keep this message")).toBeTruthy();
    expect(client.conversations.streamEvents).toHaveBeenCalledTimes(2);
  });
});

describe("ConversationsPanel while the agent is responding", () => {
  /** An agent that keeps responding until the test lets it finish. */
  function heldAgent() {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    return { agent: () => done, finish: () => act(async () => finish()) };
  }

  async function startConversation() {
    const input = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(input.getAttribute("placeholder")).toMatch(/^(Queue a follow-up|Waiting for the reply)/));
    return input;
  }

  it("queues messages sent meanwhile above the composer, removable until delivered", async () => {
    const held = heldAgent();
    const { client } = createMockClient({ latency: 0, thinkTime: 0, agent: held.agent });
    render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel composer="floating" />
      </WidgetClientProvider>,
    );
    const input = await startConversation();
    expect(input.getAttribute("placeholder")).toBe("Queue a follow-up…");
    expect(input.hasAttribute("aria-disabled")).toBe(false);

    for (const message of ["first follow-up", "second follow-up"]) {
      fireEvent.change(input, { target: { value: message } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await screen.findByText(message);
    }
    const list = screen.getByRole("list", { name: "Queued messages" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(input.closest("form")?.classList.contains("cdny-composer-attached")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Remove queued: first follow-up" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));

    await held.finish();
    await waitFor(() => expect(screen.queryByRole("list", { name: "Queued messages" })).toBeNull());
    expect(input.closest("form")?.classList.contains("cdny-composer-attached")).toBe(false);
  });

  it("waits for the reply when queueing is off", async () => {
    const held = heldAgent();
    const { client } = createMockClient({ latency: 0, thinkTime: 0, agent: held.agent });
    render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel queueWhileResponding={false} />
      </WidgetClientProvider>,
    );
    const input = await startConversation();
    expect(input.getAttribute("placeholder")).toBe("Waiting for the reply…");
    expect(input.getAttribute("aria-disabled")).toBe("true");

    await held.finish();
    await waitFor(() => expect(input.hasAttribute("aria-disabled")).toBe(false));
    expect(input.getAttribute("placeholder")).toBe("Send a message…");
  });
});

function RegisteredCard({ component }: { component: (props: ToolRenderProps) => ReactElement }) {
  useToolComponent("display_resource", component);
  return null;
}

describe("ConversationsPanel with components registered in the provider", () => {
  async function renderWithProvider(toolComponents?: Record<string, (props: ToolRenderProps) => ReactElement>) {
    const registered = vi.fn((_props: ToolRenderProps) => <div data-testid="registered">registered</div>);
    const { client } = createMockClient({
      latency: 0,
      conversations: [conversation("c1")],
      events: { c1: events("c1", { arguments: ARGS }) },
    });
    render(
      <WidgetClientProvider client={client}>
        <PageToolsProvider>
          <RegisteredCard component={registered} />
          <ConversationsPanel toolComponents={toolComponents} />
        </PageToolsProvider>
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));
    return registered;
  }

  it("renders a tool call with the registered component", async () => {
    const registered = await renderWithProvider();
    await screen.findByTestId("registered");
    const props = registered.mock.calls.at(-1)![0];
    expect(props.args).toEqual(ARGS);
    expect(props.status).toBe("running");
  });

  it("prefers the toolComponents prop for the same tool", async () => {
    const fromProp = () => <div data-testid="prop">prop</div>;
    const registered = await renderWithProvider({ display_resource: fromProp });
    await screen.findByTestId("prop");
    expect(screen.queryByTestId("registered")).toBeNull();
    expect(registered).not.toHaveBeenCalled();
  });
});

describe("ConversationsPanel elicitations", () => {
  const BOOK = { id: "tool_01BOOK", name: "BookTable" };
  const at = "2026-08-14T00:00:00Z";

  function elicitation(id: string, requestKey: string, overrides: Partial<WidgetElicitation> = {}): WidgetElicitation {
    return {
      id,
      toolCallId: "tc1",
      turnSequence: 1,
      requestKey,
      message: `Question ${requestKey}`,
      requestedSchema: { type: "object", properties: { answer: { type: "string", title: `Answer ${requestKey}` } }, required: ["answer"] },
      state: "WIDGET_ELICITATION_STATE_PENDING",
      createdAt: at,
      ...overrides,
    };
  }

  function history(requests: WidgetElicitation[]): WidgetEvent[] {
    return [
      { id: "e1", conversationId: "c1", createdAt: at, type: "userMessage", userMessage: { content: "Book a table" } },
      { id: "e2", conversationId: "c1", createdAt: at, type: "toolCalled", toolCalled: { toolCallId: "tc1", tool: BOOK } },
      ...requests.map((request, i) => ({
        id: `r${i}`,
        conversationId: "c1",
        createdAt: at,
        type: "toolElicitationRequested",
        toolElicitationRequested: { toolCallId: "tc1", elicitation: request, tool: BOOK },
      })),
    ] as WidgetEvent[];
  }

  async function openPanel(options: Parameters<typeof createMockClient>[0]) {
    const { client, mock } = createMockClient({ latency: 0, conversations: [conversation("c1")], ...options });
    render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel />
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));
    return { client, mock };
  }

  it("shows a returning visitor the form of a request that is still pending", async () => {
    const pending = elicitation("el1", "0001");
    const { client } = await openPanel({ events: { c1: history([pending]) }, elicitations: { c1: [pending] } });
    const respond = vi.spyOn(client.conversations, "respondToElicitation");

    expect(await screen.findByText("Question 0001")).toBeTruthy();
    fireEvent.change(await screen.findByLabelText(/Answer 0001/), { target: { value: "Friday" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Submit" })).toBeNull());
    expect(respond).toHaveBeenCalledWith("c1", {
      elicitationId: "el1",
      action: "WIDGET_ELICITATION_ACTION_ACCEPT",
      content: { answer: "Friday" },
    });
    expect(screen.getByText("Friday")).toBeTruthy();
  });

  it("renders two requests of one turn in request-key order and keeps the second open after the first is answered", async () => {
    const first = elicitation("el1", "0001");
    const second = elicitation("el2", "0002");
    // History lists the round out of key order.
    await openPanel({ events: { c1: history([second, first]) }, elicitations: { c1: [first, second] } });

    await screen.findByText("Question 0002");
    const forms = () => [...document.querySelectorAll("[data-elicitation-id]")].map((el) => el.getAttribute("data-elicitation-id"));
    expect(forms()).toEqual(["el1", "el2"]);
    expect(screen.getAllByRole("button", { name: "Submit" })).toHaveLength(2);

    fireEvent.change(screen.getByLabelText(/Answer 0001/), { target: { value: "Ada" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Submit" })[0]);

    await waitFor(() => expect(screen.getAllByRole("button", { name: "Submit" })).toHaveLength(1));
    expect(screen.getByText("Ada")).toBeTruthy();
    expect(screen.queryByLabelText(/Answer 0001/)).toBeNull();
    expect((screen.getByLabelText(/Answer 0002/) as HTMLInputElement).disabled).toBe(false);
    expect(forms()).toEqual(["el1", "el2"]);
  });

  it("declines with no content and says so", async () => {
    const pending = elicitation("el1", "0001");
    const { client } = await openPanel({ events: { c1: history([pending]) }, elicitations: { c1: [pending] } });
    const respond = vi.spyOn(client.conversations, "respondToElicitation");
    fireEvent.click(await screen.findByRole("button", { name: "Decline" }));
    await screen.findByText("You declined this request.");
    expect(respond).toHaveBeenCalledWith("c1", { elicitationId: "el1", action: "WIDGET_ELICITATION_ACTION_DECLINE" });
  });

  it("renders the form of a request raised while the tool's long-running work is under way", async () => {
    const pending = elicitation("el1", "0001");
    const [user, called, ...requests] = history([pending]);
    const started = {
      id: "e3",
      conversationId: "c1",
      createdAt: at,
      type: "toolTaskStarted",
      toolTaskStarted: { toolCallId: "tc1", statusMessage: "Holding a table while you decide", tool: BOOK },
    } as WidgetEvent;
    const { client } = await openPanel({
      events: { c1: [user, called, started, ...requests] },
      elicitations: { c1: [pending] },
    });
    const respond = vi.spyOn(client.conversations, "respondToElicitation");

    expect(await screen.findByText("Question 0001")).toBeTruthy();
    const activity = screen.getByLabelText("Tool activity");
    expect(within(activity).getByText(/is still working/)).toBeTruthy();
    expect(within(activity).getByText("Holding a table while you decide")).toBeTruthy();

    fireEvent.change(await screen.findByLabelText(/Answer 0001/), { target: { value: "Friday" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Submit" })).toBeNull());
    expect(respond).toHaveBeenCalledWith("c1", {
      elicitationId: "el1",
      action: "WIDGET_ELICITATION_ACTION_ACCEPT",
      content: { answer: "Friday" },
    });
    // Answering the request does not end the work: the call keeps waiting on it.
    expect(within(screen.getByLabelText("Tool activity")).getByText(/is still working/)).toBeTruthy();
  });

  it("shows server-side field violations on the form and keeps it open", async () => {
    const pending = elicitation("el1", "0001");
    await openPanel({
      events: { c1: history([pending]) },
      elicitations: { c1: [pending] },
      elicitationViolations: [{ field: "content.answer", description: "must be a weekday" }],
    });
    fireEvent.change(await screen.findByLabelText(/Answer 0001/), { target: { value: "Sunday" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    const error = await screen.findByText("Answer 0001 must be a weekday.");
    expect(error.closest("[data-field]")!.getAttribute("data-field")).toBe("answer");
    expect((screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("reads expired and cancelled requests from the API, since history replays them as pending", async () => {
    const expired = elicitation("el1", "0001");
    const cancelled = elicitation("el2", "0002");
    await openPanel({
      events: { c1: history([expired, cancelled]) },
      elicitations: {
        c1: [
          { ...expired, state: "WIDGET_ELICITATION_STATE_EXPIRED" },
          { ...cancelled, state: "WIDGET_ELICITATION_STATE_CANCELLED" },
        ],
      },
    });
    await screen.findByText("This request expired.");
    await screen.findByText("This request is no longer needed.");
    for (const button of screen.getAllByRole("button", { name: "Submit" })) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    expect((screen.getByLabelText(/Answer 0001/) as HTMLInputElement).disabled).toBe(true);
  });

  it("closes an open form when its tool call ends and the request was cancelled", async () => {
    const pending = elicitation("el1", "0001");
    const { mock } = await openPanel({ events: { c1: history([pending]) }, elicitations: { c1: [pending] } });
    const submit = (await screen.findByRole("button", { name: "Submit" })) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);

    mock.setElicitationState("c1", "el1", "WIDGET_ELICITATION_STATE_CANCELLED");
    act(() => {
      mock.emit("c1", { type: "toolError", toolError: { toolCallId: "tc1", tool: BOOK } });
    });
    await screen.findByText("This request is no longer needed.");
    expect((screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("ConversationsPanel sub-agents", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 7, 14, 0, 0, seconds)).toISOString();
  const LOOKUP = { id: "tool_01LOOKUP", name: "Lookup" };
  const REFUND = { id: "tool_01REFUND", name: "Refund" };
  const RESEARCHER = { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c1" };
  const WRITER = { conversationId: "sub2", agentName: "Writer", parentConversationId: "c1" };

  const base = (id: string, seconds: number) => ({ id, conversationId: "c1", createdAt: at(seconds) });
  const history = [
    { ...base("e1", 1), type: "userMessage", userMessage: { content: "Go" } },
    { ...base("e2", 2), type: "subAgentStarted", subAgentStarted: { conversationId: "sub1", agentName: "Researcher" } },
    { ...base("e3", 3), type: "subAgentStarted", subAgentStarted: { conversationId: "sub2", agentName: "Writer" } },
    { ...base("e4", 4), type: "toolApprovalRequested", origin: RESEARCHER, toolApprovalRequested: { toolCallId: "tc1", tool: REFUND } },
    { ...base("e5", 5), type: "toolCalled", origin: WRITER, toolCalled: { toolCallId: "tc2", tool: LOOKUP } },
  ] as WidgetEvent[];

  async function openPanel(events: WidgetEvent[]) {
    const { client, mock } = createMockClient({ latency: 0, conversations: [conversation("c1")], events: { c1: events } });
    const view = render(
      <WidgetClientProvider client={client}>
        <ConversationsPanel />
      </WidgetClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Conversation c1" }));
    return { client, mock, ...view };
  }

  it("groups each sub-agent's activity under its name", async () => {
    await openPanel(history);

    const researcher = await screen.findByRole("group", { name: "Researcher" });
    const writer = screen.getByRole("group", { name: "Writer" });
    expect(within(researcher).getByText(/is working/)).toBeTruthy();
    expect(within(researcher).getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(within(researcher).queryByText(/Lookup/)).toBeNull();
    expect(within(writer).getByText(/Lookup/)).toBeTruthy();
    expect(within(writer).queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("tells two sub-agents of the same agent apart", async () => {
    await openPanel([
      ...history,
      { ...base("e6", 6), type: "subAgentStarted", subAgentStarted: { conversationId: "sub3", agentName: "Researcher" } },
    ] as WidgetEvent[]);

    expect(await screen.findByRole("group", { name: "Researcher" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Researcher 2" })).toBeTruthy();
  });

  it("approves a sub-agent's tool call on the sub-agent's conversation", async () => {
    const { client } = await openPanel(history);
    const approve = vi.spyOn(client.conversations, "approveToolCall");

    const researcher = await screen.findByRole("group", { name: "Researcher" });
    fireEvent.click(within(researcher).getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(approve).toHaveBeenCalledWith("sub1", { toolCallId: "tc1" }));
  });

  it("shows a sub-agent finishing, live, without closing the conversation", async () => {
    const { mock, container } = await openPanel(history);
    await screen.findByRole("group", { name: "Writer" });

    act(() => {
      mock.emit("c1", { type: "toolResult", origin: WRITER, toolResult: { toolCallId: "tc2", tool: LOOKUP } } as never);
      mock.emit("c1", {
        type: "stateChanged",
        origin: WRITER,
        stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_FINALIZED" },
      } as never);
      mock.emit("c1", {
        type: "subAgentUpdated",
        subAgentUpdated: { conversationId: "sub2", agentName: "Writer", status: "WIDGET_SUB_AGENT_STATUS_COMPLETED" },
      } as never);
    });

    await waitFor(() => expect(container.querySelector(".cdny-sub-agent-completed")?.textContent).toContain("Writer finished"));
    expect(within(screen.getByRole("group", { name: "Researcher" })).getByText(/is working/)).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("drops a finished sub-agent from the activity once the agent has replied", async () => {
    await openPanel([
      ...history.slice(0, 3),
      { ...base("e6", 6), type: "subAgentUpdated", subAgentUpdated: { conversationId: "sub1", agentName: "Researcher", status: "WIDGET_SUB_AGENT_STATUS_COMPLETED" } },
      { ...base("e7", 7), type: "subAgentUpdated", subAgentUpdated: { conversationId: "sub2", agentName: "Writer", status: "WIDGET_SUB_AGENT_STATUS_FAILED" } },
      { ...base("e8", 8), type: "assistantMessage", assistantMessage: { content: "All done." } },
    ] as WidgetEvent[]);

    expect(await screen.findByText("All done.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Researcher" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Writer" })).toBeNull();
  });

  it("shows a sub-agent's request for input with the sub-agent's name and answers it there", async () => {
    const pending: WidgetElicitation = {
      id: "el1", toolCallId: "tc1", turnSequence: 1, requestKey: "0001", message: "Which account?",
      requestedSchema: { type: "object", properties: { account: { type: "string", title: "Account" } }, required: ["account"] },
      state: "WIDGET_ELICITATION_STATE_PENDING", createdAt: at(4),
    };
    const { client } = await openPanel([
      ...history.slice(0, 2),
      { ...base("e4", 4), type: "toolCalled", origin: RESEARCHER, toolCalled: { toolCallId: "tc1", tool: REFUND } },
      { ...base("e5", 5), type: "toolElicitationRequested", origin: RESEARCHER, toolElicitationRequested: { toolCallId: "tc1", elicitation: pending, tool: REFUND } },
    ] as WidgetEvent[]);
    const retrieve = vi.spyOn(client.conversations, "retrieveElicitation").mockResolvedValue(pending);
    const respond = vi
      .spyOn(client.conversations, "respondToElicitation")
      .mockResolvedValue({ ...pending, state: "WIDGET_ELICITATION_STATE_RESPONDED", response: { action: "WIDGET_ELICITATION_ACTION_ACCEPT", content: { account: "main" } } });

    expect(await screen.findByText("Which account?")).toBeTruthy();
    expect(document.querySelector(".cdny-elicitation-origin")?.textContent).toContain("Researcher");
    fireEvent.change(await screen.findByLabelText(/Account/), { target: { value: "main" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith("sub1", {
        elicitationId: "el1",
        action: "WIDGET_ELICITATION_ACTION_ACCEPT",
        content: { account: "main" },
      }),
    );
    expect(retrieve).not.toHaveBeenCalledWith("c1", expect.anything(), expect.anything());
  });

  it("keeps a sub-agent's approval answerable after the agent has spoken again", async () => {
    const { client } = await openPanel([
      ...history.slice(0, 4),
      { ...base("e9", 9), type: "assistantMessage", assistantMessage: { content: "I've asked the Researcher." } },
    ] as WidgetEvent[]);
    const approve = vi.spyOn(client.conversations, "approveToolCall");

    expect(await screen.findByText("I've asked the Researcher.")).toBeTruthy();
    const researcher = await screen.findByRole("group", { name: "Researcher" });
    fireEvent.click(within(researcher).getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(approve).toHaveBeenCalledWith("sub1", { toolCallId: "tc1" }));
  });

  it("stops showing a sub-agent as working once the conversation has closed", async () => {
    await openPanel([
      ...history.slice(0, 2),
      { ...base("objevt_9", 9), sequence: 9, type: "stateChanged", stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_CANCELLED" } },
    ] as WidgetEvent[]);

    expect(await screen.findByText("Go")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("group", { name: "Researcher" })).toBeNull());
  });
});
