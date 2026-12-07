import { describe, expect, it } from "vitest";
import type { WidgetElicitation, WidgetEvent } from "@cadenya/widgets";
import fixtureJson from "./__fixtures__/faker-conversation.json";
import {
  activeSubAgents,
  activeTools,
  activeToolsWithSubAgents,
  applyElicitations,
  applyEvent,
  applyEvents,
  applySubAgents,
  awaitingReply,
  isElicitationOpen,
  isSubAgentWorking,
  isToolWorking,
  type ElicitationItem,
  type MessageItem,
  type TimelineItem,
  type ToolItem,
} from "./timeline.js";

// A real conversation captured from the widget host: two visitor turns, five
// assistant segments interleaved with twelve tool calls (3 GenerateFake, 3
// GetFakerOptions, 6 GenerateFake), all completed.
const FIXTURE = fixtureJson as unknown as WidgetEvent[];

function event(partial: Record<string, unknown>): WidgetEvent {
  return { conversationId: "c", createdAt: "2026-08-14T00:00:00Z", ...partial } as WidgetEvent;
}

describe("applyEvents over a real conversation log", () => {
  const items = applyEvents([], FIXTURE);

  it("folds 31 events into 19 items: 2 user, 5 assistant, 12 tools", () => {
    expect(items).toHaveLength(19);
    const messages = items.filter((i): i is MessageItem => i.kind === "message");
    expect(messages.filter((m) => m.role === "user")).toHaveLength(2);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(5);
    expect(items.filter((i) => i.kind === "tool")).toHaveLength(12);
  });

  it("keeps assistant segments distinct and in event order", () => {
    const contents = items
      .filter((i): i is MessageItem => i.kind === "message" && i.role === "assistant")
      .map((m) => m.content.slice(0, 12));
    expect(contents).toEqual([
      "Hi there! 👋", // the emoji is two UTF-16 units, so slice(0, 12) ends here
      "I'll generat",
      "Looks like t",
      "Got the corr",
      "Here's your ",
    ]);
  });

  it("folds each tool call to one item ending done", () => {
    const tools = items.filter((i): i is ToolItem => i.kind === "tool");
    expect(new Set(tools.map((t) => t.toolCallId)).size).toBe(12);
    expect(tools.every((t) => t.status === "done")).toBe(true);
  });

  it("is idempotent under replay of the same events", () => {
    expect(applyEvents(items, FIXTURE)).toEqual(items);
  });

  it("has no active tools and owes no reply once the final message lands", () => {
    expect(activeTools(items)).toHaveLength(0);
    expect(awaitingReply(items)).toBe(false);
  });

  it("reports the in-flight run mid-conversation", () => {
    // Fold up to (not including) the final assistant message: the trailing
    // six GenerateFake results are then the active run.
    const mid = applyEvents([], FIXTURE.slice(0, -1));
    const active = activeTools(mid);
    expect(active).toHaveLength(6);
    expect(active.every((t) => t.status === "done")).toBe(true);
    // Tools churning between segments still count as "agent working".
    expect(awaitingReply(mid)).toBe(true);
  });
});

describe("assistant streaming snapshots", () => {
  it.each([
    ["omitted", {}],
    ["null", { content: null }],
    ["empty", { content: "" }],
    ["whitespace", { content: " \n\t " }],
  ])("keeps %s content as a string", (_label, assistantMessage) => {
    const items = applyEvents(
      [],
      [event({ id: "e1", type: "assistantMessage", assistantMessage })],
    );
    expect((items[0] as MessageItem).content).toBe(
      "content" in assistantMessage ? (assistantMessage.content ?? "") : "",
    );
  });

  it("replaces content when the same event id is re-emitted", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(
      items,
      event({ id: "e1", type: "assistantMessage", assistantMessage: {} }),
    );
    items = applyEvent(
      items,
      event({ id: "e1", type: "assistantMessage", assistantMessage: { content: "Hello there" } }),
    );
    expect(items).toHaveLength(1);
    expect((items[0] as MessageItem).content).toBe("Hello there");
  });

  it("appends when a new segment arrives under a new id", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(
      items,
      event({ id: "e1", type: "assistantMessage", assistantMessage: { content: "First" } }),
    );
    items = applyEvent(
      items,
      event({ id: "e2", type: "assistantMessage", assistantMessage: { content: "Second" } }),
    );
    expect(items.map((i) => (i as MessageItem).content)).toEqual(["First", "Second"]);
  });
});

describe("assistant text deltas", () => {
  function delta(id: string, completionId: string, text: string): WidgetEvent {
    return event({ id, type: "assistantMessageDelta", assistantMessageDelta: { completionId, text } });
  }
  const start = applyEvents([], [event({ id: "u1", sequence: 1, type: "userMessage", userMessage: { content: "Hi" } })]);

  it("grows one streaming bubble per completion, after what came before it", () => {
    const items = applyEvents(start, [delta("dlt_1", "cmpl_a", "Hel"), delta("dlt_2", "cmpl_a", "lo")]);

    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ kind: "message", role: "assistant", content: "Hello", streaming: true });
    expect(awaitingReply(items)).toBe(false);
  });

  it("replaces the streaming bubble with the durable message", () => {
    const items = applyEvents(start, [
      delta("dlt_1", "cmpl_a", "Hel"),
      event({ id: "e2", sequence: 2, type: "assistantMessage", assistantMessage: { content: "Hello", completionId: "cmpl_a" } }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ id: "e2", content: "Hello" });
    expect((items[1] as MessageItem).streaming).toBeUndefined();
  });

  it("drops a retried completion's text when the retry's message lands", () => {
    const items = applyEvents(start, [
      delta("dlt_1", "cmpl_a", "Half a rep"),
      delta("dlt_2", "cmpl_b", "Hello"),
      event({ id: "e2", sequence: 2, type: "assistantMessage", assistantMessage: { content: "Hello", completionId: "cmpl_b" } }),
    ]);

    expect(items.map((i) => i.id)).toEqual(["u1", "e2"]);
  });

  it.each([
    ["an error", event({ id: "e2", sequence: 2, type: "error", error: { message: "boom" } })],
    ["a cancellation", event({ id: "e2", sequence: 2, type: "cancelled", cancelled: {} })],
    ["a timeout", event({ id: "e2", sequence: 2, type: "timedOut", timedOut: {} })],
    ["the conversation settling", event({ id: "e2", sequence: 2, type: "stateChanged", stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_WAITING" } })],
  ])("drops unfinished text on %s", (_label, ending) => {
    const items = applyEvents(start, [delta("dlt_1", "cmpl_a", "Hel"), ending]);

    expect(items.some((i) => i.kind === "message" && i.streaming)).toBe(false);
  });

  it("keeps streaming while the conversation is still running", () => {
    const items = applyEvents(start, [
      delta("dlt_1", "cmpl_a", "Hel"),
      event({ id: "e2", sequence: 2, type: "stateChanged", stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_RUNNING" } }),
    ]);

    expect(items.at(-1)).toMatchObject({ content: "Hel", streaming: true });
  });
});

describe("tool call lifecycle folding", () => {
  const tool = { id: "tool_1", name: "LookupOrder" };

  it("walks approvalRequested → approved → running → done on one item", () => {
    let items: TimelineItem[] = [];
    const statuses: string[] = [];
    const steps: WidgetEvent[] = [
      event({ id: "e1", type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc1", tool } }),
      event({ id: "e2", type: "toolApproved", toolApproved: { toolCallId: "tc1" } }),
      event({ id: "e3", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool } }),
      event({ id: "e4", type: "toolResult", toolResult: { toolCallId: "tc1", tool, content: { orderId: 7 } } }),
    ];
    for (const step of steps) {
      items = applyEvent(items, step);
      expect(items).toHaveLength(1);
      statuses.push((items[0] as ToolItem).status);
    }
    expect(statuses).toEqual(["approvalRequested", "approved", "running", "done"]);
    expect((items[0] as ToolItem).content).toEqual({ orderId: 7 });
    expect((items[0] as ToolItem).tool).toEqual(tool);
  });

  it("does not owe a reply while a tool waits on approval or after denial", () => {
    let items: TimelineItem[] = [
      { kind: "message", id: "m1", role: "user", content: "hi", createdAt: "t" },
    ];
    items = applyEvent(
      items,
      event({ id: "e1", type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc1", tool } }),
    );
    expect(awaitingReply(items)).toBe(false);
    items = applyEvent(items, event({ id: "e2", type: "toolDenied", toolDenied: { toolCallId: "tc1" } }));
    expect(awaitingReply(items)).toBe(false);
  });
});

describe("out-of-order and duplicate tool events", () => {
  const tool = { id: "tool_1", name: "DisplayResource", externalId: "display_resource" };
  const args = { name: "Faker", resource_type: "agent" };

  it("keeps a finished call done when toolCalled arrives after toolResult", () => {
    // alwaysSetResult bare tools acknowledge before the call event lands.
    let items: TimelineItem[] = [];
    items = applyEvent(
      items,
      event({ id: "e1", type: "toolResult", toolResult: { toolCallId: "tc1", tool, content: "ok" } }),
    );
    expect((items[0] as ToolItem).status).toBe("done");
    items = applyEvent(
      items,
      event({ id: "e2", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool, arguments: args } }),
    );
    expect(items).toHaveLength(1);
    const item = items[0] as ToolItem;
    expect(item.status).toBe("done");
    // The late start event still enriches the item.
    expect(item.args).toEqual(args);
    expect(item.content).toBe("ok");
    expect(item.tool).toEqual(tool);
  });

  it("keeps a failed call failed when toolCalled arrives after toolError", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(items, event({ id: "e1", type: "toolError", toolError: { toolCallId: "tc1", tool } }));
    items = applyEvent(
      items,
      event({ id: "e2", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool, arguments: args } }),
    );
    expect((items[0] as ToolItem).status).toBe("failed");
    expect((items[0] as ToolItem).args).toEqual(args);
  });

  it("does not regress approved or running calls on replayed earlier events", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(
      items,
      event({ id: "e1", type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc1", tool } }),
    );
    items = applyEvent(items, event({ id: "e2", type: "toolApproved", toolApproved: { toolCallId: "tc1" } }));
    items = applyEvent(
      items,
      event({ id: "e1", type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc1", tool } }),
    );
    expect((items[0] as ToolItem).status).toBe("approved");
    items = applyEvent(items, event({ id: "e3", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool } }));
    items = applyEvent(items, event({ id: "e2", type: "toolApproved", toolApproved: { toolCallId: "tc1" } }));
    expect((items[0] as ToolItem).status).toBe("running");
  });

  it("is idempotent under duplicate events and keeps content across them", () => {
    const steps: WidgetEvent[] = [
      event({ id: "e1", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool, arguments: args } }),
      event({ id: "e2", type: "toolResult", toolResult: { toolCallId: "tc1", tool, content: { ok: true } } }),
    ];
    const once = applyEvents([], steps);
    const twice = applyEvents(once, steps);
    expect(twice).toEqual(once);
    expect((twice[0] as ToolItem).status).toBe("done");
    expect((twice[0] as ToolItem).args).toEqual(args);
    expect((twice[0] as ToolItem).content).toEqual({ ok: true });
  });

  it("keeps a denied call denied when the runtime's denial result follows", () => {
    // Real widget payloads (REST history and SSE agree): toolApprovalRequested,
    // toolDenied, then a content-less toolResult for the same call.
    const steps: WidgetEvent[] = [
      event({ id: "e1", type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc1", tool } }),
      event({ id: "e2", type: "toolDenied", toolDenied: { toolCallId: "tc1" } }),
      event({ id: "e3", type: "toolResult", toolResult: { toolCallId: "tc1", tool } }),
    ];
    const items = applyEvents([], steps);
    expect(items).toHaveLength(1);
    expect((items[0] as ToolItem).status).toBe("denied");
    expect((items[0] as ToolItem).tool).toEqual(tool);
    // Replaying the same history changes nothing.
    expect(applyEvents(items, steps)).toEqual(items);
  });

  it("retains result content and stays denied when the denial result carries content", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(items, event({ id: "e1", type: "toolDenied", toolDenied: { toolCallId: "tc1" } }));
    items = applyEvent(
      items,
      event({ id: "e2", type: "toolResult", toolResult: { toolCallId: "tc1", tool, content: "denied" } }),
    );
    expect((items[0] as ToolItem).status).toBe("denied");
    expect((items[0] as ToolItem).content).toBe("denied");
    // A late toolError does not relabel the refusal either.
    items = applyEvent(items, event({ id: "e3", type: "toolError", toolError: { toolCallId: "tc1", tool } }));
    expect((items[0] as ToolItem).status).toBe("denied");
  });

  it("marks a call denied even when the denial event arrives after its result", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(items, event({ id: "e1", type: "toolResult", toolResult: { toolCallId: "tc1", tool } }));
    items = applyEvent(items, event({ id: "e2", type: "toolDenied", toolDenied: { toolCallId: "tc1" } }));
    expect((items[0] as ToolItem).status).toBe("denied");
  });

  it("still finishes an approved call normally", () => {
    const steps: WidgetEvent[] = [
      event({ id: "e1", type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc1", tool } }),
      event({ id: "e2", type: "toolApproved", toolApproved: { toolCallId: "tc1" } }),
      event({ id: "e3", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool } }),
      event({ id: "e4", type: "toolResult", toolResult: { toolCallId: "tc1", tool, content: "ok" } }),
    ];
    const items = applyEvents([], steps);
    expect((items[0] as ToolItem).status).toBe("done");
    expect((items[0] as ToolItem).content).toBe("ok");
  });

  it("lets a later terminal event replace an earlier one", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(items, event({ id: "e1", type: "toolResult", toolResult: { toolCallId: "tc1", tool } }));
    items = applyEvent(items, event({ id: "e2", type: "toolError", toolError: { toolCallId: "tc1", tool } }));
    expect((items[0] as ToolItem).status).toBe("failed");
  });

  it("still walks the normal call-before-result order", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(
      items,
      event({ id: "e1", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool, arguments: args } }),
    );
    expect((items[0] as ToolItem).status).toBe("running");
    items = applyEvent(
      items,
      event({ id: "e2", type: "toolResult", toolResult: { toolCallId: "tc1", tool, content: "ok" } }),
    );
    expect((items[0] as ToolItem).status).toBe("done");
    expect((items[0] as ToolItem).args).toEqual(args);
    expect((items[0] as ToolItem).content).toBe("ok");
  });
});

describe("a tool's long-running work", () => {
  const tool = { id: "tool_1", name: "GenerateReport" };
  const called = event({ id: "e1", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool } });
  const started = event({
    id: "e2",
    type: "toolTaskStarted",
    toolTaskStarted: { toolCallId: "tc1", statusMessage: "Crunching the numbers", tool },
  });
  const finished = (id: string, state: string) =>
    event({ id, type: "toolTaskFinished", toolTaskFinished: { toolCallId: "tc1", state, tool } });
  const result = event({ id: "e4", type: "toolResult", toolResult: { toolCallId: "tc1", tool, content: "report" } });
  const error = event({ id: "e4", type: "toolError", toolError: { toolCallId: "tc1", tool } });
  const only = (items: TimelineItem[]) => {
    expect(items).toHaveLength(1);
    return items[0] as ToolItem;
  };

  it("shows the call as working, with the tool's status message", () => {
    const item = only(applyEvents([], [called, started]));
    expect(item.kind).toBe("tool");
    expect(item.status).toBe("running");
    expect(item.task).toEqual({ state: "working", statusMessage: "Crunching the numbers" });
    expect(isToolWorking(item)).toBe(true);
    expect(item.tool).toEqual(tool);
  });

  it("does not call an ordinary running call working", () => {
    const item = only(applyEvents([], [called]));
    expect(item.task).toBeUndefined();
    expect(isToolWorking(item)).toBe(false);
  });

  it("leaves the status message unset when the tool gave none", () => {
    const quiet = event({ id: "e2", type: "toolTaskStarted", toolTaskStarted: { toolCallId: "tc1", statusMessage: "", tool } });
    const item = only(applyEvents([], [called, quiet]));
    expect(item.task).toEqual({ state: "working", statusMessage: undefined });
    expect(isToolWorking(item)).toBe(true);
  });

  it("makes the item from the start event when the call event has not arrived", () => {
    const item = only(applyEvents([], [started]));
    expect(item.toolCallId).toBe("tc1");
    expect(isToolWorking(item)).toBe(true);
  });

  it("ends as a result once the work completes and the result follows", () => {
    const done = applyEvents([], [called, started, finished("e3", "WIDGET_TOOL_TASK_STATE_COMPLETED")]);
    // Between the two events the call is running, and no longer waiting on the work.
    expect(only(done).status).toBe("running");
    expect(isToolWorking(only(done))).toBe(false);

    const item = only(applyEvent(done, result));
    expect(item.status).toBe("done");
    expect(item.content).toBe("report");
    expect(item.task).toEqual({ state: "completed", statusMessage: "Crunching the numbers" });
    expect(isToolWorking(item)).toBe(false);
  });

  it("still ends as a result when the result arrives before the start", () => {
    const item = only(applyEvents([], [result, called, started]));
    expect(item.status).toBe("done");
    expect(item.content).toBe("report");
    expect(isToolWorking(item)).toBe(false);
  });

  it("still ends as an error when the error arrives before the start", () => {
    const item = only(applyEvents([], [error, started]));
    expect(item.status).toBe("failed");
    expect(isToolWorking(item)).toBe(false);
  });

  it("stays finished when history replays the whole run", () => {
    const run = [called, started, finished("e3", "WIDGET_TOOL_TASK_STATE_COMPLETED"), result];
    const item = only(applyEvents(applyEvents([], run), run));
    expect(item.status).toBe("done");
    expect(item.task?.state).toBe("completed");
    expect(isToolWorking(item)).toBe(false);
  });

  it("does not return to working when the start is replayed after the work ended", () => {
    const item = only(applyEvents([], [called, started, finished("e3", "WIDGET_TOOL_TASK_STATE_COMPLETED"), started]));
    expect(item.task?.state).toBe("completed");
    expect(isToolWorking(item)).toBe(false);
  });

  it("stops looking like working when the work ends badly and no error follows", () => {
    const endings: Array<[string, string]> = [
      ["WIDGET_TOOL_TASK_STATE_FAILED", "failed"],
      ["WIDGET_TOOL_TASK_STATE_CANCELLED", "cancelled"],
      ["WIDGET_TOOL_TASK_STATE_LOST", "lost"],
      ["WIDGET_TOOL_TASK_STATE_TIMED_OUT", "timedOut"],
    ];
    for (const [wire, state] of endings) {
      const item = only(applyEvents([], [called, started, finished("e3", wire)]));
      expect(item.status).toBe("failed");
      expect(item.task?.state).toBe(state);
      expect(isToolWorking(item)).toBe(false);
    }
  });

  it("ends as failed when the error follows a bad ending", () => {
    const item = only(applyEvents([], [called, started, finished("e3", "WIDGET_TOOL_TASK_STATE_TIMED_OUT"), error]));
    expect(item.status).toBe("failed");
    expect(item.task?.state).toBe("timedOut");
  });

  it("treats an ending it does not know as the end of the work", () => {
    const item = only(applyEvents([], [called, started, finished("e3", "WIDGET_TOOL_TASK_STATE_FROM_THE_FUTURE")]));
    expect(item.status).toBe("failed");
    expect(isToolWorking(item)).toBe(false);
  });

  it("keeps a result that was folded before a bad ending", () => {
    const item = only(applyEvents([], [called, started, result, finished("e3", "WIDGET_TOOL_TASK_STATE_FAILED")]));
    expect(item.status).toBe("done");
    expect(isToolWorking(item)).toBe(false);
  });

  it("keeps the working call in the active run and still owes a reply", () => {
    const items = applyEvents([], [called, started]);
    expect(activeTools(items).map((t) => t.toolCallId)).toEqual(["tc1"]);
    expect(awaitingReply(items)).toBe(true);
  });

  it("folds a request for input raised during the work into its own item, and the call keeps working", () => {
    const request: WidgetElicitation = {
      id: "el1",
      toolCallId: "tc1",
      turnSequence: 1,
      requestKey: "0001",
      message: "Which quarter?",
      state: "WIDGET_ELICITATION_STATE_PENDING",
      createdAt: "2026-08-14T00:00:00Z",
    };
    const asked = event({
      id: "e3",
      type: "toolElicitationRequested",
      toolElicitationRequested: { toolCallId: "tc1", elicitation: request, tool },
    });
    const items = applyEvents([], [called, started, asked]);
    expect(items.map((i) => i.kind)).toEqual(["tool", "elicitation"]);
    expect(isToolWorking(items[0] as ToolItem)).toBe(true);
    expect(isElicitationOpen(items[1] as ElicitationItem)).toBe(true);
    expect(activeTools(items).map((t) => t.toolCallId)).toEqual(["tc1"]);
    expect(awaitingReply(items)).toBe(false);
  });
});

describe("tool call arguments", () => {
  const tool = { id: "tool_1", name: "SetModel" };

  it("captures shared arguments from toolCalled and keeps them through the result", () => {
    let items: TimelineItem[] = [];
    items = applyEvent(
      items,
      event({
        id: "e1",
        type: "toolCalled",
        toolCalled: { toolCallId: "tc1", tool, arguments: { model: "claude-opus-5" } },
      }),
    );
    expect((items[0] as ToolItem).args).toEqual({ model: "claude-opus-5" });
    items = applyEvent(
      items,
      event({ id: "e2", type: "toolResult", toolResult: { toolCallId: "tc1", tool } }),
    );
    expect((items[0] as ToolItem).status).toBe("done");
    expect((items[0] as ToolItem).args).toEqual({ model: "claude-opus-5" });
  });

  it("leaves args undefined for tools not sharing them", () => {
    const items = applyEvent(
      [],
      event({ id: "e1", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool } }),
    );
    expect((items[0] as ToolItem).args).toBeUndefined();
  });
});

describe("notices", () => {
  it("renders error events as notices and stops the typing indicator", () => {
    let items: TimelineItem[] = [
      { kind: "message", id: "m1", role: "user", content: "hi", createdAt: "t" },
    ];
    expect(awaitingReply(items)).toBe(true);
    items = applyEvent(items, event({ id: "e1", type: "error", error: { message: "boom" } }));
    expect(items.at(-1)).toMatchObject({ kind: "notice", notice: "error", message: "boom" });
    expect(awaitingReply(items)).toBe(false);
  });

  it("ignores unknown event types for forward compatibility", () => {
    const items = applyEvent([], event({ id: "e1", type: "somethingNew", somethingNew: {} }));
    expect(items).toHaveLength(0);
  });
});

describe("sequence order", () => {
  const user = (id: string, sequence: number) =>
    event({ id, sequence, type: "userMessage", userMessage: { content: id } });
  const reply = (id: string, sequence: number) =>
    event({ id, sequence, type: "assistantMessage", assistantMessage: { content: id } });

  it("places an event folded late at its sequence", () => {
    const items = applyEvents([], [user("objevt_a", 1), reply("objevt_c", 3), reply("objevt_b", 2)]);

    expect(items.map((i) => i.id)).toEqual(["objevt_a", "objevt_b", "objevt_c"]);
  });

  it("places a tool call that arrives late at its sequence", () => {
    const called = event({ id: "objevt_t", sequence: 2, type: "toolCalled", toolCalled: { toolCallId: "call_1" } });
    const items = applyEvents([], [user("objevt_a", 1), reply("objevt_c", 3), called]);

    expect(items.map((i) => i.id)).toEqual(["objevt_a", "objevt_t", "objevt_c"]);
  });

  it("dedupes a message by its sequence", () => {
    const items = applyEvents([], [reply("objevt_b", 2), reply("objevt_b_copy", 2)]);

    expect(items).toHaveLength(1);
  });
});

describe("elicitations", () => {
  const TOOL = { id: "tool_book", name: "BookTable" };

  function elicitation(id: string, overrides: Partial<WidgetElicitation> = {}): WidgetElicitation {
    return {
      id,
      toolCallId: "tc1",
      turnSequence: 1,
      requestKey: id,
      message: `Question ${id}`,
      state: "WIDGET_ELICITATION_STATE_PENDING",
      createdAt: "2026-08-14T00:00:00Z",
      ...overrides,
    };
  }

  function requested(eventId: string, request: WidgetElicitation, sequence?: number): WidgetEvent {
    return event({
      id: eventId,
      sequence,
      type: "toolElicitationRequested",
      toolElicitationRequested: { toolCallId: request.toolCallId, elicitation: request, tool: TOOL },
    });
  }

  function responded(eventId: string, elicitationId: string, action: string, content?: Record<string, unknown>): WidgetEvent {
    return event({
      id: eventId,
      type: "toolElicitationResponded",
      toolElicitationResponded: { toolCallId: "tc1", elicitationId, action, content },
    });
  }

  const called = event({ id: "e1", type: "toolCalled", toolCalled: { toolCallId: "tc1", tool: TOOL } });
  const elicitations = (items: TimelineItem[]) => items.filter((i): i is ElicitationItem => i.kind === "elicitation");

  it("folds a request into an item carrying the elicitation, its state and its tool", () => {
    const request = elicitation("a");
    const items = applyEvents([], [called, requested("e2", request)]);
    expect(items.map((i) => i.kind)).toEqual(["tool", "elicitation"]);
    expect(items[1]).toMatchObject({
      kind: "elicitation",
      id: "a",
      toolCallId: "tc1",
      tool: TOOL,
      elicitation: request,
      state: "WIDGET_ELICITATION_STATE_PENDING",
    });
    expect(elicitations(items)[0].response).toBeUndefined();
  });

  it("records the response when the request is answered", () => {
    const items = applyEvents([], [
      called,
      requested("e2", elicitation("a")),
      responded("e3", "a", "WIDGET_ELICITATION_ACTION_ACCEPT", { name: "Ada" }),
    ]);
    expect(elicitations(items)[0]).toMatchObject({
      state: "WIDGET_ELICITATION_STATE_RESPONDED",
      response: { action: "WIDGET_ELICITATION_ACTION_ACCEPT", content: { name: "Ada" } },
    });
  });

  it("orders the requests of one round by request key, whatever order they arrive in", () => {
    const a = elicitation("a");
    const b = elicitation("b");
    const c = elicitation("c");
    const forward = applyEvents([], [called, requested("e2", a), requested("e3", b), requested("e4", c)]);
    const shuffled = applyEvents([], [called, requested("e3", c), requested("e4", a), requested("e2", b)]);
    expect(elicitations(forward).map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(elicitations(shuffled).map((i) => i.id)).toEqual(["a", "b", "c"]);
  });

  it("orders a round by request key even when sequences disagree", () => {
    const items = applyEvents([], [
      event({ id: "m1", sequence: 1, type: "userMessage", userMessage: { content: "hi" } }),
      requested("e3", elicitation("b"), 3),
      requested("e4", elicitation("a"), 4),
      event({ id: "m2", sequence: 5, type: "assistantMessage", assistantMessage: { content: "done" } }),
    ]);
    expect(items.map((i) => i.id)).toEqual(["m1", "a", "b", "m2"]);
  });

  it("keeps rounds and tool calls apart: a later round stays after an earlier one", () => {
    const items = applyEvents([], [
      called,
      requested("e2", elicitation("z", { turnSequence: 1 })),
      requested("e3", elicitation("a", { turnSequence: 2 })),
      requested("e4", elicitation("0", { toolCallId: "tc2" })),
    ]);
    expect(elicitations(items).map((i) => i.id)).toEqual(["z", "a", "0"]);
  });

  it("does not reopen an answered request when its request event is replayed", () => {
    const log = [called, requested("e2", elicitation("a")), responded("e3", "a", "WIDGET_ELICITATION_ACTION_DECLINE")];
    const items = applyEvents([], log);
    const replayed = applyEvents(items, log);
    expect(replayed).toEqual(items);
    expect(elicitations(replayed)[0].state).toBe("WIDGET_ELICITATION_STATE_RESPONDED");
  });

  it("adds no item for a response to a request it has not seen", () => {
    const items = applyEvents([], [called]);
    expect(applyEvent(items, responded("e3", "missing", "WIDGET_ELICITATION_ACTION_ACCEPT"))).toBe(items);
  });

  it("holds a response folded before its request and applies it when the request arrives", () => {
    const items = applyEvents([], [
      called,
      responded("e3", "a", "WIDGET_ELICITATION_ACTION_ACCEPT", { name: "Ada" }),
      // Other events fold in between: the response is not lost along the way.
      event({ id: "m1", type: "assistantMessageDelta", assistantMessageDelta: { completionId: "c1", text: "…" } }),
      event({ id: "s1", type: "stateChanged", stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_WAITING" } }),
      requested("e2", elicitation("a")),
      requested("e4", elicitation("b")),
    ]);
    expect(elicitations(items).map((i) => [i.id, i.state])).toEqual([
      ["a", "WIDGET_ELICITATION_STATE_RESPONDED"],
      ["b", "WIDGET_ELICITATION_STATE_PENDING"],
    ]);
    expect(elicitations(items)[0].response).toEqual({ action: "WIDGET_ELICITATION_ACTION_ACCEPT", content: { name: "Ada" } });
  });

  it("keeps an early response through a read from the API", () => {
    const early = applyEvents([], [called, requested("e4", elicitation("b")), responded("e3", "a", "WIDGET_ELICITATION_ACTION_DECLINE")]);
    const read = applyElicitations(early, [elicitation("b", { state: "WIDGET_ELICITATION_STATE_EXPIRED" })]);
    const items = applyEvent(read, requested("e2", elicitation("a")));
    expect(elicitations(items).find((i) => i.id === "a")).toMatchObject({
      state: "WIDGET_ELICITATION_STATE_RESPONDED",
      response: { action: "WIDGET_ELICITATION_ACTION_DECLINE" },
    });
  });

  it("learns expiry and cancellation from elicitations read from the API", () => {
    const items = applyEvents([], [called, requested("e2", elicitation("a")), requested("e3", elicitation("b"))]);
    const next = applyElicitations(items, [
      elicitation("a", { state: "WIDGET_ELICITATION_STATE_EXPIRED" }),
      elicitation("b", { state: "WIDGET_ELICITATION_STATE_CANCELLED" }),
      elicitation("unknown", { state: "WIDGET_ELICITATION_STATE_EXPIRED" }),
    ]);
    expect(elicitations(next).map((i) => i.state)).toEqual([
      "WIDGET_ELICITATION_STATE_EXPIRED",
      "WIDGET_ELICITATION_STATE_CANCELLED",
    ]);
    expect(next).toHaveLength(items.length);
    expect(elicitations(next).every((i) => !isElicitationOpen(i))).toBe(true);
  });

  it("returns the same timeline when a read changes nothing, and never reopens a closed request", () => {
    const items = applyEvents([], [called, requested("e2", elicitation("a"))]);
    expect(applyElicitations(items, [elicitation("a")])).toBe(items);
    const expired = applyElicitations(items, [elicitation("a", { state: "WIDGET_ELICITATION_STATE_EXPIRED" })]);
    expect(applyElicitations(expired, [elicitation("a")])).toBe(expired);
  });

  it("keeps the running tool call active while its request is in the thread", () => {
    const items = applyEvents([], [called, requested("e2", elicitation("a"))]);
    expect(activeTools(items).map((t) => t.toolCallId)).toEqual(["tc1"]);
  });

  it("owes no reply while a request is open, and owes one again once every request is answered", () => {
    const open = applyEvents([], [called, requested("e2", elicitation("a")), requested("e3", elicitation("b"))]);
    expect(awaitingReply(open)).toBe(false);
    const one = applyEvent(open, responded("e4", "b", "WIDGET_ELICITATION_ACTION_ACCEPT", {}));
    expect(awaitingReply(one)).toBe(false);
    const both = applyEvent(one, responded("e5", "a", "WIDGET_ELICITATION_ACTION_DECLINE"));
    expect(awaitingReply(both)).toBe(true);
  });
});

describe("events of a sub-agent", () => {
  const RESEARCHER = { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c" };
  const WRITER = { conversationId: "sub2", agentName: "Writer", parentConversationId: "c" };
  const LOOKUP = { id: "tool_lookup", name: "Lookup" };

  it("puts the sub-agent on its tool call and keeps it through the call's lifecycle", () => {
    const items = applyEvents([], [
      event({ id: "e1", type: "toolApprovalRequested", origin: RESEARCHER, toolApprovalRequested: { toolCallId: "tc1", tool: LOOKUP } }),
      event({ id: "e2", type: "toolApproved", origin: RESEARCHER, toolApproved: { toolCallId: "tc1" } }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", status: "approved", origin: RESEARCHER });
  });

  it("puts the sub-agent on a request for input", () => {
    const elicitation = {
      id: "el1", toolCallId: "tc1", turnSequence: 1, requestKey: "0001", message: "Which account?",
      state: "WIDGET_ELICITATION_STATE_PENDING", createdAt: "2026-08-14T00:00:00Z",
    };
    const items = applyEvents([], [
      event({ id: "e1", type: "toolElicitationRequested", origin: RESEARCHER, toolElicitationRequested: { toolCallId: "tc1", elicitation, tool: LOOKUP } }),
    ]);
    expect(items[0]).toMatchObject({ kind: "elicitation", id: "el1", origin: RESEARCHER });
  });

  it("leaves the conversation's own items without an origin", () => {
    const items = applyEvents([], [
      event({ id: "e1", sequence: 1, type: "toolCalled", toolCalled: { toolCallId: "tc1", tool: LOOKUP } }),
    ]);
    expect(items[0]).not.toHaveProperty("origin");
  });

  it("keeps a sub-agent's item where it arrived, between the conversation's own events", () => {
    const items = applyEvents([], [
      event({ id: "e1", sequence: 1, type: "userMessage", userMessage: { content: "go" } }),
      event({ id: "e2", type: "toolCalled", origin: RESEARCHER, toolCalled: { toolCallId: "tc1", tool: LOOKUP } }),
      event({ id: "e3", sequence: 2, type: "assistantMessage", assistantMessage: { content: "done" } }),
      event({ id: "e4", type: "toolCalled", origin: WRITER, toolCalled: { toolCallId: "tc2", tool: LOOKUP } }),
    ]);
    expect(items.map((item) => item.id)).toEqual(["e1", "e2", "e3", "e4"]);
  });

  it("does not read a sub-agent's state change, error or message as the conversation's own", () => {
    const streaming = applyEvents([], [
      event({ id: "e1", type: "assistantMessageDelta", assistantMessageDelta: { completionId: "cmp1", text: "Working on" } }),
    ]);
    const next = applyEvents(streaming, [
      event({ id: "e2", type: "stateChanged", origin: RESEARCHER, stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_FINALIZED" } }),
      event({ id: "e3", type: "error", origin: RESEARCHER, error: { message: "sub-agent failed" } }),
      event({ id: "e4", type: "assistantMessage", origin: RESEARCHER, assistantMessage: { content: "never shown" } }),
    ]);
    expect(next).toBe(streaming);
  });
});

describe("applySubAgents", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 7, 14, 0, 0, seconds)).toISOString();
  const started = (id: string, name: string, seconds = 0) =>
    event({ id: `s_${id}`, createdAt: at(seconds), type: "subAgentStarted", subAgentStarted: { conversationId: id, agentName: name } });
  const updated = (id: string, name: string, status: string, seconds = 0) =>
    event({ id: `u_${id}_${status}`, createdAt: at(seconds), type: "subAgentUpdated", subAgentUpdated: { conversationId: id, agentName: name, status } });

  it("lists a started sub-agent as working, under the conversation that started it", () => {
    expect(applySubAgents([], [started("sub1", "Researcher")])).toEqual([
      { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c", state: "working", updatedAt: at(0) },
    ]);
  });

  it("follows a sub-agent's status to its end", () => {
    const subAgents = applySubAgents([], [
      started("sub1", "Researcher"),
      updated("sub1", "Researcher", "WIDGET_SUB_AGENT_STATUS_RUNNING", 1),
      updated("sub1", "Researcher", "WIDGET_SUB_AGENT_STATUS_COMPLETED", 2),
    ]);
    expect(subAgents).toHaveLength(1);
    expect(subAgents[0]).toMatchObject({ state: "completed", updatedAt: at(2) });
    expect(isSubAgentWorking(subAgents[0])).toBe(false);
  });

  it("keeps sub-agents in the order they were first seen", () => {
    const subAgents = applySubAgents([], [started("sub1", "Researcher"), started("sub2", "Writer"), updated("sub1", "Researcher", "WIDGET_SUB_AGENT_STATUS_FAILED")]);
    expect(subAgents.map((subAgent) => [subAgent.agentName, subAgent.state])).toEqual([["Researcher", "failed"], ["Writer", "working"]]);
  });

  it("learns a sub-agent from an event that names it as its origin", () => {
    const subAgents = applySubAgents([], [
      event({ id: "e1", type: "toolCalled", origin: { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c" }, toolCalled: { toolCallId: "tc1" } }),
    ]);
    expect(subAgents).toMatchObject([{ conversationId: "sub1", agentName: "Researcher", parentConversationId: "c", state: "working" }]);
  });

  it("names a nested sub-agent's parent as the sub-agent that started it", () => {
    const nested = event({
      id: "s_nested", type: "subAgentStarted", origin: { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c" },
      subAgentStarted: { conversationId: "sub9", agentName: "Fetcher" },
    });
    const subAgents = applySubAgents([], [started("sub1", "Researcher"), nested]);
    expect(subAgents.find((subAgent) => subAgent.conversationId === "sub9")?.parentConversationId).toBe("sub1");
  });

  it("leaves the state alone for a status it does not know, and returns the same list when nothing changed", () => {
    const subAgents = applySubAgents([], [started("sub1", "Researcher")]);
    expect(applySubAgents(subAgents, [updated("sub1", "Researcher", "WIDGET_SUB_AGENT_STATUS_FROM_THE_FUTURE")])).toBe(subAgents);
    expect(applySubAgents(subAgents, [started("sub1", "Researcher")])).toBe(subAgents);
    expect(applySubAgents(subAgents, [event({ id: "m", type: "userMessage", userMessage: { content: "hi" } })])).toBe(subAgents);
  });

  it("counts a sub-agent as active while it works, and after it stops until the agent's next message", () => {
    const subAgents = applySubAgents([], [
      started("sub1", "Researcher", 1),
      updated("sub1", "Researcher", "WIDGET_SUB_AGENT_STATUS_COMPLETED", 3),
      started("sub2", "Writer", 4),
    ]);
    const before = applyEvents([], [event({ id: "m1", sequence: 1, createdAt: at(0), type: "userMessage", userMessage: { content: "go" } })]);
    expect(activeSubAgents(subAgents, before).map((subAgent) => subAgent.agentName)).toEqual(["Researcher", "Writer"]);

    const after = applyEvents(before, [event({ id: "m2", sequence: 2, createdAt: at(5), type: "assistantMessage", assistantMessage: { content: "done" } })]);
    expect(activeSubAgents(subAgents, after).map((subAgent) => subAgent.agentName)).toEqual(["Writer"]);
  });
});

describe("a sub-agent beside a conversation that keeps talking", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 7, 14, 0, 0, seconds)).toISOString();
  const RESEARCHER = { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c" };
  const LOOKUP = { id: "tool_lookup", name: "Lookup" };
  const started = event({ id: "s1", sequence: 1, createdAt: at(1), type: "subAgentStarted", subAgentStarted: { conversationId: "sub1", agentName: "Researcher" } });
  const approval = event({ id: "a1", createdAt: at(2), type: "toolApprovalRequested", origin: RESEARCHER, toolApprovalRequested: { toolCallId: "tc1", tool: LOOKUP } });
  const reply = event({ id: "m1", sequence: 2, createdAt: at(3), type: "assistantMessage", assistantMessage: { content: "I've asked the Researcher." } });
  const stopped = (status: string) =>
    event({ id: `u_${status}`, sequence: 3, createdAt: at(4), type: "subAgentUpdated", subAgentUpdated: { conversationId: "sub1", agentName: "Researcher", status } });

  it("keeps a sub-agent's approval request in flight after the agent's next message", () => {
    const events = [started, approval, reply];
    const items = applyEvents([], events);
    const subAgents = applySubAgents([], events);

    expect(activeTools(items)).toEqual([]);
    expect(activeToolsWithSubAgents(items, subAgents).map((item) => item.toolCallId)).toEqual(["tc1"]);
  });

  it("drops a sub-agent's open call once the sub-agent has stopped", () => {
    const events = [started, approval, reply, stopped("WIDGET_SUB_AGENT_STATUS_FAILED")];
    expect(activeToolsWithSubAgents(applyEvents([], events), applySubAgents([], events))).toEqual([]);
  });

  it("leaves the conversation's own calls to the trailing run", () => {
    const own = event({ id: "o1", sequence: 2, createdAt: at(2), type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc9", tool: LOOKUP } });
    const before = applyEvents([], [own]);
    expect(activeToolsWithSubAgents(before, []).map((item) => item.toolCallId)).toEqual(["tc9"]);
    const after = applyEvents(before, [reply]);
    expect(activeToolsWithSubAgents(after, [])).toEqual(activeTools(after));
  });

  it("reads a sub-agent's own state change, which is the only word of a cancellation", () => {
    const cancelled = event({ id: "c1", createdAt: at(4), type: "stateChanged", origin: RESEARCHER, stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_CANCELLED" } });
    const subAgents = applySubAgents([], [started, cancelled]);
    expect(subAgents[0]).toMatchObject({ state: "cancelled", updatedAt: at(4) });
  });

  it("shows a sub-agent that stopped and was asked again as working", () => {
    const again = event({ id: "a2", createdAt: at(6), type: "toolCalled", origin: RESEARCHER, toolCalled: { toolCallId: "tc2", tool: LOOKUP } });
    const waiting = applySubAgents([], [started, stopped("WIDGET_SUB_AGENT_STATUS_WAITING")]);
    expect(waiting[0].state).toBe("waiting");
    expect(applySubAgents(waiting, [again])[0]).toMatchObject({ state: "working", updatedAt: at(6) });
  });

  it("does not take a result or an answer as a sign of work", () => {
    const waiting = applySubAgents([], [started, stopped("WIDGET_SUB_AGENT_STATUS_WAITING")]);
    const result = event({ id: "r1", createdAt: at(6), type: "toolResult", origin: RESEARCHER, toolResult: { toolCallId: "tc1", tool: LOOKUP } });
    expect(applySubAgents(waiting, [result])).toBe(waiting);
  });

  it("shows no sub-agent as working once the conversation has ended", () => {
    const subAgents = applySubAgents([], [started]);
    const items = applyEvents([], [started]);
    expect(activeSubAgents(subAgents, items)).toHaveLength(1);
    expect(activeSubAgents(subAgents, items, { ended: true })).toEqual([]);
  });
});
