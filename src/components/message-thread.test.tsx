// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { MessageThread } from "./message-thread.js";
import { applyEvent, applyEvents, type TimelineItem, type ToolItem } from "../timeline.js";
import { ToolActivity } from "./tool-activity.js";
import type { WidgetEvent } from "@cadenya/widgets";

function msg(id: string, role: "user" | "assistant", content: string): TimelineItem {
  return { kind: "message", id, role, content, createdAt: "2026-08-14T00:00:00Z" };
}

function event(partial: Record<string, unknown>): WidgetEvent {
  return { conversationId: "c", createdAt: "2026-08-14T00:00:00Z", ...partial } as WidgetEvent;
}

const BUBBLE = ".cdny-bubble:not(.cdny-typing)";

describe("MessageThread empty messages", () => {
  it("renders no empty bubble but preserves a tool card when assistant content is omitted", () => {
    // An assistant turn that only calls tools: omitted content, then the tool.
    let timeline: TimelineItem[] = [msg("u1", "user", "Show me a demo resource card")];
    timeline = applyEvent(
      timeline,
      event({ id: "a1", type: "assistantMessage", assistantMessage: {} }),
    );
    timeline = applyEvent(
      timeline,
      event({
        id: "t1",
        type: "toolCalled",
        toolCalled: { toolCallId: "tc1", tool: { id: "tool_1", name: "DisplayResource" } },
      }),
    );
    const { container } = render(
      <MessageThread timeline={timeline} renderTool={() => <span data-testid="card">Resource</span>} />,
    );
    const bubbles = container.querySelectorAll(BUBBLE);
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0].classList.contains("cdny-bubble-user")).toBe(true);
    expect(container.querySelector('[data-testid="card"]')?.textContent).toBe("Resource");
  });

  it("renders no bubble for whitespace-only content", () => {
    const { container } = render(
      <MessageThread timeline={[msg("u1", "user", "hi"), msg("a1", "assistant", " \n\t ")]} />,
    );
    expect(container.querySelectorAll(".cdny-bubble-assistant:not(.cdny-typing)")).toHaveLength(0);
  });

  it("shows the bubble once a streaming message that started empty gains text", () => {
    const { container, rerender } = render(
      <MessageThread timeline={[msg("u1", "user", "hi"), msg("a1", "assistant", "")]} />,
    );
    expect(container.querySelectorAll(".cdny-bubble-assistant:not(.cdny-typing)")).toHaveLength(0);

    rerender(<MessageThread timeline={[msg("u1", "user", "hi"), msg("a1", "assistant", "Hello there")]} />);
    const bubbles = container.querySelectorAll(".cdny-bubble-assistant:not(.cdny-typing)");
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0].textContent).toBe("Hello there");
  });

  it("still renders user messages verbatim", () => {
    const { container } = render(<MessageThread timeline={[msg("u1", "user", "  padded  ")]} />);
    expect(container.querySelector(".cdny-bubble-user")?.textContent).toBe("  padded  ");
  });
});

describe("MessageThread long-running tool work", () => {
  const tool = { id: "tool_1", name: "GenerateReport" };
  const working: WidgetEvent[] = [
    event({ id: "t1", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool } }),
    event({ id: "t2", type: "toolTaskStarted", toolTaskStarted: { toolCallId: "tc1", statusMessage: "Crunching the numbers", tool } }),
  ];
  const renderTool = (item: ToolItem) => <ToolActivity item={item} />;

  it("marks the inline tool call as working and shows the tool's status message", () => {
    const { container } = render(<MessageThread timeline={applyEvents([], working)} renderTool={renderTool} />);
    const row = container.querySelector(".cdny-thread-tool")!;
    expect(row.classList.contains("cdny-thread-tool-working")).toBe(true);
    expect(row.textContent).toContain("GenerateReport is still working");
    expect(row.textContent).toContain("Crunching the numbers");
  });

  it("shows the result once the work completes", () => {
    const timeline = applyEvents([], [
      ...working,
      event({ id: "t3", type: "toolTaskFinished", toolTaskFinished: { toolCallId: "tc1", state: "WIDGET_TOOL_TASK_STATE_COMPLETED", tool } }),
      event({ id: "t4", type: "toolResult", toolResult: { toolCallId: "tc1", tool } }),
    ]);
    const { container } = render(<MessageThread timeline={timeline} renderTool={renderTool} />);
    const row = container.querySelector(".cdny-thread-tool")!;
    expect(row.classList.contains("cdny-thread-tool-working")).toBe(false);
    expect(row.classList.contains("cdny-thread-tool-done")).toBe(true);
    expect(row.textContent).toContain("GenerateReport finished");
    expect(row.textContent).not.toContain("Crunching the numbers");
  });

  it("does not look like working after the work ends badly with no error event", () => {
    const timeline = applyEvents([], [
      ...working,
      event({ id: "t3", type: "toolTaskFinished", toolTaskFinished: { toolCallId: "tc1", state: "WIDGET_TOOL_TASK_STATE_LOST", tool } }),
    ]);
    const { container } = render(<MessageThread timeline={timeline} renderTool={renderTool} />);
    const row = container.querySelector(".cdny-thread-tool")!;
    expect(row.classList.contains("cdny-thread-tool-working")).toBe(false);
    expect(row.textContent).toContain("GenerateReport failed");
  });

  it("still renders the form of a request for input raised during the work", () => {
    const timeline = applyEvents([], [
      ...working,
      event({
        id: "t3",
        type: "toolElicitationRequested",
        toolElicitationRequested: {
          toolCallId: "tc1",
          tool,
          elicitation: {
            id: "el1",
            toolCallId: "tc1",
            turnSequence: 1,
            requestKey: "0001",
            message: "Which quarter should the report cover?",
            requestedSchema: { type: "object", properties: { quarter: { type: "string", title: "Quarter" } } },
            state: "WIDGET_ELICITATION_STATE_PENDING",
            createdAt: "2026-08-14T00:00:00Z",
          },
        },
      }),
    ]);
    const { container, getByText, getByRole } = render(<MessageThread timeline={timeline} renderTool={renderTool} />);
    expect(container.querySelector(".cdny-thread-tool-working")).not.toBeNull();
    expect(getByText("Which quarter should the report cover?")).toBeTruthy();
    expect(getByRole("button", { name: "Submit" })).toBeTruthy();
  });
});

describe("MessageThread auto-scroll", () => {
  it("scrolls only the conversation viewport when a message is appended", () => {
    const renderThread = (timeline: TimelineItem[]) => (
      <div data-testid="page">
        <MessageThread timeline={timeline} />
      </div>
    );
    const { container, getByTestId, rerender } = render(
      renderThread([msg("u1", "user", "hi")]),
    );
    const page = getByTestId("page");
    const viewport = container.querySelector<HTMLElement>(".rt-ScrollAreaViewport")!;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 640 });
    page.scrollTop = 40;
    document.documentElement.scrollTop = 80;
    viewport.scrollTop = 120;

    rerender(
      renderThread([msg("u1", "user", "hi"), msg("a1", "assistant", "Hello there")]),
    );

    expect(viewport.scrollTop).toBe(640);
    expect(page.scrollTop).toBe(40);
    expect(document.documentElement.scrollTop).toBe(80);
  });

  it("scrolls after loading finishes when the timeline reference is unchanged", () => {
    const timeline = [msg("u1", "user", "Earlier message")];
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
    Object.defineProperty(Element.prototype, "scrollHeight", {
      ...scrollHeight,
      get() {
        return this instanceof HTMLElement && this.classList.contains("rt-ScrollAreaViewport")
          ? 640
          : scrollHeight.get!.call(this);
      },
    });

    try {
      const { container, rerender } = render(<MessageThread timeline={timeline} loading />);

      rerender(<MessageThread timeline={timeline} loading={false} />);

      const viewport = container.querySelector<HTMLElement>(".rt-ScrollAreaViewport")!;
      expect(viewport.scrollTop).toBe(640);
    } finally {
      Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
    }
  });
});

describe("MessageThread scroll shadows", () => {
  it("marks the edges that have messages beyond them as the reader scrolls", () => {
    const { container } = render(<MessageThread timeline={[msg("u1", "user", "hi")]} />);
    const root = container.querySelector<HTMLElement>(".cdny-thread-scroll")!;
    const viewport = container.querySelector<HTMLElement>(".rt-ScrollAreaViewport")!;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 640 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 });
    const scrollTo = (top: number) => {
      viewport.scrollTop = top;
      viewport.dispatchEvent(new Event("scroll"));
    };

    scrollTo(440);
    expect(root.hasAttribute("data-overflow-top")).toBe(true);
    expect(root.hasAttribute("data-overflow-bottom")).toBe(false);

    scrollTo(200);
    expect(root.hasAttribute("data-overflow-top")).toBe(true);
    expect(root.hasAttribute("data-overflow-bottom")).toBe(true);

    scrollTo(0);
    expect(root.hasAttribute("data-overflow-top")).toBe(false);
    expect(root.hasAttribute("data-overflow-bottom")).toBe(true);
  });

  it("shows no shadow when the thread fits", () => {
    const { container } = render(<MessageThread timeline={[msg("u1", "user", "hi")]} />);
    const root = container.querySelector<HTMLElement>(".cdny-thread-scroll")!;
    expect(root.hasAttribute("data-overflow-top")).toBe(false);
    expect(root.hasAttribute("data-overflow-bottom")).toBe(false);
  });
});

function tool(toolCallId: string, status: ToolItem["status"], args?: unknown): ToolItem {
  return {
    kind: "tool",
    id: `evt_${toolCallId}`,
    toolCallId,
    tool: { id: "tool_1", externalId: "display_resource", name: "DisplayResource" },
    status,
    args,
    createdAt: "2026-08-14T00:00:00Z",
  };
}

describe("MessageThread renderTool", () => {
  const timeline: TimelineItem[] = [
    msg("u1", "user", "Show my agents"),
    msg("a1", "assistant", ""),
    tool("tc1", "done", { name: "Faker" }),
    tool("tc2", "done", { name: "Cadenyaception" }),
    msg("a2", "assistant", "That's both."),
  ];

  it("skips tool items by default", () => {
    const { container } = render(<MessageThread timeline={timeline} />);
    expect(container.querySelectorAll(".cdny-thread-tool")).toHaveLength(0);
  });

  it("renders tool items inline, in timeline order, from their folded state", () => {
    const { container } = render(
      <MessageThread
        timeline={timeline}
        renderTool={(item) => <span data-testid="card">{(item.args as { name: string }).name}</span>}
      />,
    );
    const thread = container.querySelector(".cdny-thread")!;
    const order = [...thread.children]
      .map((el) => el.className.split(" ")[0])
      .filter((c) => c === "cdny-bubble" || c === "cdny-thread-tool");
    expect(order).toEqual(["cdny-bubble", "cdny-thread-tool", "cdny-thread-tool", "cdny-bubble"]);
    expect([...container.querySelectorAll('[data-testid="card"]')].map((el) => el.textContent)).toEqual([
      "Faker",
      "Cadenyaception",
    ]);
    expect(container.querySelector(".cdny-thread-tool-done")).not.toBeNull();
  });

  it("omits items the callback declines", () => {
    const { container } = render(
      <MessageThread
        timeline={timeline}
        renderTool={(item) => (item.toolCallId === "tc2" ? <span>kept</span> : null)}
      />,
    );
    expect(container.querySelectorAll(".cdny-thread-tool")).toHaveLength(1);
  });
});

it("uses lifecycle state for long completions and keeps heartbeat updates from scrolling", () => {
  const timeline = [msg("a1", "assistant", "Checking sources.")];
  const { container, rerender, getByRole } = render(<MessageThread timeline={timeline} responding />);
  expect(getByRole("status").getAttribute("aria-label")).toBe("Agent is responding");
  const viewport = container.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]");
  if (viewport) viewport.scrollTop = 12;
  rerender(<MessageThread timeline={timeline} responding isWorkerActive />);
  expect(getByRole("status").getAttribute("aria-label")).toContain("worker active");
  if (viewport) expect(viewport.scrollTop).toBe(12);
  rerender(<MessageThread timeline={timeline} responding={false} isWorkerActive />);
  expect(container.querySelector(".cdny-typing")).toBeNull();
});

describe("MessageThread streamed replies", () => {
  const streamed = (text: string) =>
    applyEvent([msg("u1", "user", "Hi")], event({
      id: "dlt_1",
      type: "assistantMessageDelta",
      assistantMessageDelta: { completionId: "cmpl_a", text },
    }));

  it("renders the growing reply in place of the typing indicator", () => {
    const { container } = render(<MessageThread timeline={streamed("Hel")} responding />);

    const bubble = container.querySelector(".cdny-bubble-streaming");
    expect(bubble?.textContent).toBe("Hel");
    expect(bubble?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(".cdny-typing")).toBeNull();
  });

  it("keeps the typing indicator until the reply has visible text", () => {
    const { container } = render(<MessageThread timeline={streamed(" ")} responding />);

    expect(container.querySelector(".cdny-typing")).not.toBeNull();
  });
});
