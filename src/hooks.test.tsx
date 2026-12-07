// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { CadenyaWidgets, WidgetEvent, WidgetQueuedMessage } from "@cadenya/widgets";
import { WidgetClientProvider } from "./context.js";
import { useConversation } from "./hooks.js";

function event(id: string, content: string): WidgetEvent {
  return {
    id,
    conversationId: "c",
    createdAt: "2026-08-14T00:00:00Z",
    type: "userMessage",
    userMessage: { content },
  } as WidgetEvent;
}

/**
 * A client whose history is served per conversation id and whose stream
 * stays open (yielding nothing) until aborted — enough to observe the hook's
 * loading, timeline, and teardown behavior.
 */
function fakeClient(history: Record<string, WidgetEvent[] | Error>) {
  const streams: Array<{ conversationId: string; signal: AbortSignal }> = [];
  const client = {
    conversations: {
      listEvents: vi.fn(async (conversationId: string) => {
        const entry = history[conversationId];
        if (entry instanceof Error) throw entry;
        return { items: entry ?? [], nextCursor: undefined };
      }),
      streamEvents: vi.fn(async (conversationId: string, _params: unknown, { signal }: { signal: AbortSignal }) => {
        streams.push({ conversationId, signal });
        return {
          lastEventId: undefined,
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          },
        };
      }),
    },
  };
  return { client: client as unknown as CadenyaWidgets, streams };
}

function wrapperFor(client: CadenyaWidgets) {
  return ({ children }: { children: ReactNode }) => (
    <WidgetClientProvider client={client}>{children}</WidgetClientProvider>
  );
}

describe("useConversation(null)", () => {
  it("starts idle: empty timeline, not loading, no error", () => {
    const { client } = fakeClient({});
    const { result } = renderHook(() => useConversation(null), { wrapper: wrapperFor(client) });
    expect(result.current.loading).toBe(false);
    expect(result.current.timeline).toEqual([]);
    expect(result.current.error).toBeNull();
    expect(client.conversations.listEvents).not.toHaveBeenCalled();
  });

  it("loads once given an id, and returns to idle when the id goes back to null", async () => {
    const { client, streams } = fakeClient({ c1: [event("e1", "hello")] });
    const { result, rerender } = renderHook((id: string | null) => useConversation(id), {
      wrapper: wrapperFor(client),
      initialProps: null as string | null,
    });
    expect(result.current.loading).toBe(false);

    rerender("c1");
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.timeline).toHaveLength(1);
    await waitFor(() => expect(streams).toHaveLength(1));

    rerender(null);
    expect(result.current.loading).toBe(false);
    expect(result.current.timeline).toEqual([]);
    expect(result.current.error).toBeNull();
    // The prior conversation's stream is torn down, not left running.
    expect(streams[0].signal.aborted).toBe(true);
  });

  it("clears a prior conversation's error when switching to null", async () => {
    const unavailable = Object.assign(new Error("history unavailable"), { status: 404 });
    const { client } = fakeClient({ broken: unavailable });
    const { result, rerender } = renderHook((id: string | null) => useConversation(id), {
      wrapper: wrapperFor(client),
      initialProps: "broken" as string | null,
    });
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.error).toBe("history unavailable"));

    rerender(null);
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.timeline).toEqual([]);
  });

  it("lets the visitor retry a non-recoverable subscription without losing history", async () => {
    const unavailable = Object.assign(new Error("stream unavailable"), { status: 404 });
    const { client } = fakeClient({ c1: [event("e1", "preserved")] });
    vi.mocked(client.conversations.streamEvents).mockRejectedValueOnce(unavailable);
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.error).toBe("stream unavailable"));
    expect(result.current.timeline.map((item) => item.id)).toEqual(["e1"]);

    act(() => result.current.retry());
    await waitFor(() => expect(client.conversations.streamEvents).toHaveBeenCalledTimes(2));
    expect(result.current.error).toBeNull();
    expect(result.current.timeline.map((item) => item.id)).toEqual(["e1"]);
  });

  it("send/approve/deny/setToolCallContent are no-ops while idle", async () => {
    const { client } = fakeClient({});
    const { result } = renderHook(() => useConversation(null), { wrapper: wrapperFor(client) });
    await act(async () => {
      await result.current.send("hi");
      await result.current.approveToolCall("tc");
      await result.current.denyToolCall("tc");
      await result.current.setToolCallContent("tc", "done");
    });
    expect(result.current.sending).toBe(false);
  });
});

describe("useConversation elicitations", () => {
  const at = "2026-08-14T00:00:00Z";
  const pending = {
    id: "el1",
    toolCallId: "tc1",
    turnSequence: 1,
    requestKey: "0001",
    message: "Who is it for?",
    state: "WIDGET_ELICITATION_STATE_PENDING" as const,
    createdAt: at,
  };
  const requested = {
    id: "objevt_1",
    conversationId: "c1",
    createdAt: at,
    type: "toolElicitationRequested",
    toolElicitationRequested: { toolCallId: "tc1", elicitation: pending },
  } as WidgetEvent;

  function elicitationClient(overrides: Record<string, unknown>) {
    const { client } = fakeClient({ c1: [requested] });
    Object.assign(client.conversations, {
      listElicitations: vi.fn(async () => ({ items: [pending], nextCursor: undefined })),
      ...overrides,
    });
    return client;
  }

  const elicitationState = (timeline: ReturnType<typeof useConversation>["timeline"]) => {
    const item = timeline[0];
    return item?.kind === "elicitation" ? item.state : null;
  };

  it("folds a replayed request into the timeline and reads where it stands now", async () => {
    const listElicitations = vi.fn(async () => ({
      items: [{ ...pending, state: "WIDGET_ELICITATION_STATE_EXPIRED" }],
      nextCursor: undefined,
    }));
    const client = elicitationClient({ listElicitations });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(elicitationState(result.current.timeline)).toBe("WIDGET_ELICITATION_STATE_EXPIRED"));
    expect(listElicitations).toHaveBeenCalledWith("c1", { limit: 100, cursor: undefined }, expect.anything());
  });

  it("keeps the request usable when its state cannot be read", async () => {
    const client = elicitationClient({ listElicitations: vi.fn(async () => Promise.reject(new Error("unavailable"))) });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(elicitationState(result.current.timeline)).toBe("WIDGET_ELICITATION_STATE_PENDING");
    expect(result.current.error).toBeNull();
  });

  it("accepts with the content and shows the answer from the call's result", async () => {
    const respondToElicitation = vi.fn(async (_id: string, params: { action: string; content?: Record<string, unknown> }) => ({
      ...pending,
      state: "WIDGET_ELICITATION_STATE_RESPONDED",
      response: { action: params.action, content: params.content },
    }));
    const client = elicitationClient({ respondToElicitation });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.timeline).toHaveLength(1));

    await act(async () => {
      await result.current.acceptElicitation("el1", { name: "Ada" });
    });
    expect(respondToElicitation).toHaveBeenCalledWith("c1", {
      elicitationId: "el1",
      action: "WIDGET_ELICITATION_ACTION_ACCEPT",
      content: { name: "Ada" },
    });
    expect(result.current.timeline[0]).toMatchObject({
      state: "WIDGET_ELICITATION_STATE_RESPONDED",
      response: { action: "WIDGET_ELICITATION_ACTION_ACCEPT", content: { name: "Ada" } },
    });
  });

  it("declines without content", async () => {
    const respondToElicitation = vi.fn(async () => ({
      ...pending,
      state: "WIDGET_ELICITATION_STATE_RESPONDED",
      response: { action: "WIDGET_ELICITATION_ACTION_DECLINE" },
    }));
    const client = elicitationClient({ respondToElicitation });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.timeline).toHaveLength(1));
    await act(async () => {
      await result.current.declineElicitation("el1");
    });
    expect(respondToElicitation).toHaveBeenCalledWith("c1", { elicitationId: "el1", action: "WIDGET_ELICITATION_ACTION_DECLINE" });
    expect(result.current.timeline[0]).toMatchObject({ response: { action: "WIDGET_ELICITATION_ACTION_DECLINE" } });
  });

  it("rejects with the API error so the form can show it, and leaves the request open", async () => {
    const rejection = Object.assign(new Error("invalid content"), {
      status: 400,
      details: [{ fieldViolations: [{ field: "content.name", description: "is required" }] }],
    });
    const client = elicitationClient({ respondToElicitation: vi.fn(async () => Promise.reject(rejection)) });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.timeline).toHaveLength(1));
    await act(async () => {
      await expect(result.current.acceptElicitation("el1", {})).rejects.toBe(rejection);
    });
    expect(elicitationState(result.current.timeline)).toBe("WIDGET_ELICITATION_STATE_PENDING");
  });

  it("re-reads a request whose tool call ends in the same chunk it was requested in", async () => {
    const { client } = fakeClient({ c1: [] });
    const retrieveElicitation = vi.fn(async () => ({ ...pending, state: "WIDGET_ELICITATION_STATE_CANCELLED" }));
    const ended = {
      id: "objevt_2",
      conversationId: "c1",
      createdAt: at,
      type: "toolError",
      toolError: { toolCallId: "tc1", tool: { id: "tool_1", name: "BookTable" } },
    } as WidgetEvent;
    Object.assign(client.conversations, {
      retrieveElicitation,
      // Both events are delivered back to back, with no render in between.
      streamEvents: vi.fn(async (_id: string, _params: unknown, { signal }: { signal: AbortSignal }) => ({
        lastEventId: undefined,
        async *[Symbol.asyncIterator]() {
          yield requested;
          yield ended;
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      })),
    });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() =>
      expect(result.current.timeline.find((item) => item.kind === "elicitation")).toMatchObject({
        state: "WIDGET_ELICITATION_STATE_CANCELLED",
      }),
    );
    expect(retrieveElicitation).toHaveBeenCalledWith("c1", { elicitationId: "el1" }, expect.anything());
  });

  it("does not read again when a tool call ends with every request answered", async () => {
    const answered = {
      id: "objevt_2",
      conversationId: "c1",
      createdAt: at,
      type: "toolElicitationResponded",
      toolElicitationResponded: { toolCallId: "tc1", elicitationId: "el1", action: "WIDGET_ELICITATION_ACTION_DECLINE" },
    } as WidgetEvent;
    const { client } = fakeClient({ c1: [requested, answered] });
    const listElicitations = vi.fn();
    Object.assign(client.conversations, { listElicitations });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(elicitationState(result.current.timeline)).toBe("WIDGET_ELICITATION_STATE_RESPONDED"));
    expect(listElicitations).not.toHaveBeenCalled();
  });

  describe("expiry", () => {
    const NOW = Date.parse("2026-08-14T00:00:00Z");
    const expiring = { ...pending, expiresAt: new Date(NOW + 60_000).toISOString() };
    const requestedExpiring = {
      ...requested,
      toolElicitationRequested: { toolCallId: "tc1", elicitation: expiring },
    } as WidgetEvent;

    async function renderExpiring(retrieveElicitation: ReturnType<typeof vi.fn>) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { client } = fakeClient({ c1: [requestedExpiring] });
      const listElicitations = vi.fn(async () => ({ items: [expiring], nextCursor: undefined }));
      Object.assign(client.conversations, { listElicitations, retrieveElicitation });
      const hook = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
      await advance(0);
      expect(elicitationState(hook.result.current.timeline)).toBe("WIDGET_ELICITATION_STATE_PENDING");
      return { ...hook, listElicitations };
    }

    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });

    it("reads the request when it expires, and closes it", async () => {
      const retrieveElicitation = vi.fn(async () => ({ ...expiring, state: "WIDGET_ELICITATION_STATE_EXPIRED" }));
      try {
        const { result, listElicitations } = await renderExpiring(retrieveElicitation);
        await advance(59_000);
        expect(retrieveElicitation).not.toHaveBeenCalled();

        await advance(2_000);
        expect(retrieveElicitation).toHaveBeenCalledTimes(1);
        expect(retrieveElicitation).toHaveBeenCalledWith("c1", { elicitationId: "el1" }, expect.anything());
        expect(elicitationState(result.current.timeline)).toBe("WIDGET_ELICITATION_STATE_EXPIRED");

        // Closed: nothing is read again.
        await advance(30 * 60_000);
        expect(retrieveElicitation).toHaveBeenCalledTimes(1);
        expect(listElicitations).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("rechecks with a doubling delay, up to a cap, while the server still reports the request open", async () => {
      const retrieveElicitation = vi.fn(async () => expiring);
      try {
        const { result, listElicitations } = await renderExpiring(retrieveElicitation);
        await advance(60_500);
        expect(retrieveElicitation).toHaveBeenCalledTimes(1);

        const expectAfter = async (ms: number, calls: number) => {
          await advance(ms - 1);
          expect(retrieveElicitation).toHaveBeenCalledTimes(calls - 1);
          await advance(1);
          expect(retrieveElicitation).toHaveBeenCalledTimes(calls);
        };
        await expectAfter(5_000, 2);
        await expectAfter(10_000, 3);
        await expectAfter(20_000, 4);
        await expectAfter(40_000, 5);
        await expectAfter(80_000, 6);
        await expectAfter(160_000, 7);
        // Capped at five minutes from here on.
        await expectAfter(300_000, 8);
        await expectAfter(300_000, 9);

        expect(elicitationState(result.current.timeline)).toBe("WIDGET_ELICITATION_STATE_PENDING");
        expect(listElicitations).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("does nothing while idle", async () => {
    const respondToElicitation = vi.fn();
    const client = elicitationClient({ respondToElicitation });
    const { result } = renderHook(() => useConversation(null), { wrapper: wrapperFor(client) });
    await act(async () => {
      await result.current.acceptElicitation("el1", {});
      await result.current.declineElicitation("el1");
    });
    expect(respondToElicitation).not.toHaveBeenCalled();
  });
});

describe("useConversation streamed replies", () => {
  function deltaClient() {
    let endFirstStream!: () => void;
    const firstStreamEnded = new Promise<void>((resolve) => { endFirstStream = resolve; });
    const streamEvents = vi.fn(async (_id: string, _params: unknown, { signal }: { signal: AbortSignal }) => {
      const first = streamEvents.mock.calls.length === 1;
      return {
        lastEventId: undefined,
        async *[Symbol.asyncIterator]() {
          if (first) {
            yield {
              id: "dlt_1",
              conversationId: "c1",
              createdAt: "2026-08-14T00:00:01Z",
              type: "assistantMessageDelta",
              assistantMessageDelta: { completionId: "cmpl_a", text: "Hel" },
            } as WidgetEvent;
            await firstStreamEnded;
            return;
          }
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      };
    });
    const client = {
      conversations: {
        listEvents: vi.fn(async () => ({ items: [event("objevt_u1", "Hi")], nextCursor: undefined })),
        streamEvents,
      },
    } as unknown as CadenyaWidgets;
    return { client, streamEvents, endFirstStream };
  }

  it("asks for deltas only when opted in", async () => {
    const plain = deltaClient();
    renderHook(() => useConversation("c1"), { wrapper: wrapperFor(plain.client) });
    await waitFor(() => expect(plain.streamEvents).toHaveBeenCalled());
    expect(plain.streamEvents.mock.calls[0][1]).toEqual({});

    const streaming = deltaClient();
    renderHook(() => useConversation("c1", { includeDeltas: true }), { wrapper: wrapperFor(streaming.client) });
    await waitFor(() => expect(streaming.streamEvents).toHaveBeenCalled());
    expect(streaming.streamEvents.mock.calls[0][1]).toEqual({ includeDeltas: true });
  });

  it("shows the streaming reply and drops it when the stream reconnects", async () => {
    const { client, endFirstStream } = deltaClient();
    const { result } = renderHook(() => useConversation("c1", { includeDeltas: true }), { wrapper: wrapperFor(client) });

    await waitFor(() => expect(result.current.timeline.at(-1)).toMatchObject({ content: "Hel", streaming: true }));

    act(() => endFirstStream());

    await waitFor(() => expect(result.current.reconnecting).toBe(true));
    expect(result.current.timeline.map((item) => item.id)).toEqual(["objevt_u1"]);
  });
});

describe("useConversation async isolation", () => {
  it("does not merge a late history page into a newly selected conversation", async () => {
    const { client } = fakeClient({ c2: [event("e2", "current")] });
    let resolve!: (page: { items: WidgetEvent[]; nextCursor?: string }) => void;
    vi.mocked(client.conversations.listEvents).mockImplementationOnce(() =>
      new Promise<{ items: WidgetEvent[]; nextCursor?: string }>((done) => { resolve = done; }) as ReturnType<typeof client.conversations.listEvents>,
    );
    const { result, rerender } = renderHook((id: string | null) => useConversation(id), {
      wrapper: wrapperFor(client), initialProps: "c1" as string | null,
    });
    rerender("c2");
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => resolve({ items: [event("stale", "old")], nextCursor: "more" }));
    expect(result.current.timeline.map((item) => item.id)).toEqual(["e2"]);
    expect(client.conversations.listEvents).toHaveBeenCalledTimes(2);
    expect(client.conversations.streamEvents).toHaveBeenCalledTimes(1);
  });
});

it("loads the single conversation snapshot for conversations without lifecycle history", async () => {
  const { client } = fakeClient({ c: [] });
  client.conversations.retrieve = vi.fn().mockResolvedValue({ id: "c", state: "STATE_RESPONDING" });
  const { result, unmount } = renderHook(() => useConversation("c"), { wrapper: wrapperFor(client) });
  await waitFor(() => expect(result.current.responding).toBe(true));
  expect(client.conversations.retrieve).toHaveBeenCalledWith("c", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(result.current.isWorkerActive).toBe(false);
  unmount();
});

it("expires worker liveness without changing lifecycle or rebuilding the timeline", async () => {
  vi.useFakeTimers();
  try {
    const { client } = fakeClient({ c: [] });
    client.conversations.retrieve = vi.fn().mockResolvedValue({ id: "c", state: "STATE_OPEN" });
    client.conversations.streamEvents = vi.fn().mockImplementation(async (_id, _params, { signal }) => ({
      async *[Symbol.asyncIterator]() {
        yield { id: "hb_pulse", conversationId: "c", createdAt: new Date().toISOString(), type: "heartbeat", heartbeat: {} };
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    }));
    const { result, unmount } = renderHook(() => useConversation("c"), { wrapper: wrapperFor(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.isWorkerActive).toBe(true);
    expect(result.current.responding).toBe(false);
    const timeline = result.current.timeline;
    await act(async () => { await vi.advanceTimersByTimeAsync(9_999); });
    expect(result.current.isWorkerActive).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(2); });
    expect(result.current.isWorkerActive).toBe(false);
    expect(result.current.responding).toBe(false);
    expect(result.current.timeline).toBe(timeline);
    unmount();
  } finally { vi.useRealTimers(); }
});

function queuedMessage(id: string, content: string): WidgetQueuedMessage {
  return { id, conversationId: "c", content, state: "STATE_QUEUED", createdAt: "2026-08-14T00:00:00Z" };
}

/** A fake client with a server-side queue and a stream the test can push into. */
function queueClient(initial: WidgetQueuedMessage[]) {
  const { client } = fakeClient({ c: [] });
  const server = { queue: [...initial] };
  let push!: (event: WidgetEvent) => void;
  client.conversations.streamEvents = vi.fn().mockImplementation(async (_id, _params: unknown, { signal }: { signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      const pending: WidgetEvent[] = [];
      let wake: (() => void) | null = null;
      push = (event) => { pending.push(event); wake?.(); };
      while (!signal.aborted) {
        const next = pending.shift();
        if (next) { yield next; continue; }
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  }));
  client.conversations.listQueuedMessages = vi.fn().mockImplementation(async () => ({ items: [...server.queue] }));
  client.conversations.continue = vi.fn();
  client.conversations.removeQueuedMessage = vi.fn();
  return { client, server, push: (event: WidgetEvent) => push(event) };
}

describe("useConversation queued messages", () => {
  it("loads the conversation's queued messages", async () => {
    const { client } = queueClient([queuedMessage("q1", "first")]);
    const { result } = renderHook(() => useConversation("c"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.queuedMessages.map((m) => m.id)).toEqual(["q1"]));
    expect(client.conversations.listQueuedMessages).toHaveBeenCalledWith("c", { state: "STATE_QUEUED", limit: 100 });
  });

  it("sends with enqueue and shows a queued reply until the agent picks it up", async () => {
    const { client, server, push } = queueClient([]);
    const queued = queuedMessage("q1", "one more thing");
    vi.mocked(client.conversations.continue).mockImplementation((async () => {
      server.queue.push(queued);
      return { type: "queuedMessage", queuedMessage: queued };
    }) as unknown as typeof client.conversations.continue);
    const { result } = renderHook(() => useConversation("c"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(client.conversations.streamEvents).toHaveBeenCalled());

    await act(async () => result.current.send("one more thing", { enqueue: true }));
    expect(client.conversations.continue).toHaveBeenCalledWith("c", { message: "one more thing", enqueue: true });
    expect(result.current.queuedMessages.map((m) => m.id)).toEqual(["q1"]);

    // The agent picks it up: the queue empties and the message arrives as an event.
    server.queue = [];
    act(() => push(event("objevt_1", "one more thing")));
    await waitFor(() => expect(result.current.queuedMessages).toEqual([]));
  });

  it("does not list a message sent immediately", async () => {
    const { client } = queueClient([]);
    vi.mocked(client.conversations.continue).mockResolvedValue(
      { type: "event", event: event("objevt_1", "hi") } as never,
    );
    const { result } = renderHook(() => useConversation("c"), { wrapper: wrapperFor(client) });
    await act(async () => result.current.send("hi", { enqueue: true }));
    expect(result.current.queuedMessages).toEqual([]);
  });

  it("removes optimistically and falls back to the server's queue when removal fails", async () => {
    const { client } = queueClient([queuedMessage("q1", "keep"), queuedMessage("q2", "drop")]);
    let reject!: (err: Error) => void;
    vi.mocked(client.conversations.removeQueuedMessage).mockImplementation(
      (() => new Promise((_resolve, fail) => { reject = fail; })) as unknown as typeof client.conversations.removeQueuedMessage,
    );
    const { result } = renderHook(() => useConversation("c"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(2));

    let removal!: Promise<void>;
    act(() => { removal = result.current.removeQueuedMessage("q2"); });
    expect(result.current.queuedMessages.map((m) => m.id)).toEqual(["q1"]);
    expect(client.conversations.removeQueuedMessage).toHaveBeenCalledWith("c", { queuedMessageId: "q2" });

    await act(async () => {
      reject(new Error("offline"));
      await expect(removal).rejects.toThrow("offline");
    });
    expect(result.current.queuedMessages.map((m) => m.id)).toEqual(["q1", "q2"]);
  });

  it("does not show another conversation's queue", async () => {
    const { client } = queueClient([queuedMessage("q1", "first")]);
    const { result, rerender } = renderHook((id: string | null) => useConversation(id), {
      wrapper: wrapperFor(client), initialProps: "c" as string | null,
    });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    rerender(null);
    expect(result.current.queuedMessages).toEqual([]);
  });
});

describe("useConversation with sub-agents", () => {
  const at = "2026-08-14T00:00:00Z";
  const RESEARCHER = { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c1" };
  const pending = {
    id: "el1", toolCallId: "tc2", turnSequence: 1, requestKey: "0001", message: "Which account?",
    state: "WIDGET_ELICITATION_STATE_PENDING" as const, createdAt: at,
  };
  const history = [
    { id: "objevt_1", sequence: 1, conversationId: "c1", createdAt: at, type: "userMessage", userMessage: { content: "go" } },
    { id: "objevt_2", sequence: 2, conversationId: "c1", createdAt: at, type: "subAgentStarted", subAgentStarted: { conversationId: "sub1", agentName: "Researcher" } },
    { id: "objevt_3", conversationId: "c1", createdAt: at, type: "toolApprovalRequested", origin: RESEARCHER, toolApprovalRequested: { toolCallId: "tc1" } },
    { id: "objevt_4", conversationId: "c1", createdAt: at, type: "toolElicitationRequested", origin: RESEARCHER, toolElicitationRequested: { toolCallId: "tc2", elicitation: pending } },
    { id: "objevt_5", conversationId: "c1", createdAt: at, type: "toolApprovalRequested", toolApprovalRequested: { toolCallId: "tc3" } },
  ] as WidgetEvent[];

  function subAgentClient(extra: WidgetEvent[] = []) {
    const { client } = fakeClient({ c1: [...history, ...extra] });
    const calls = {
      approveToolCall: vi.fn(async () => {}),
      denyToolCall: vi.fn(async () => {}),
      setToolCallContent: vi.fn(async () => {}),
      listElicitations: vi.fn(async () => ({ items: [], nextCursor: undefined })),
      retrieveElicitation: vi.fn(async () => pending),
      respondToElicitation: vi.fn(async () => ({ ...pending, state: "WIDGET_ELICITATION_STATE_RESPONDED", response: { action: "WIDGET_ELICITATION_ACTION_ACCEPT" } })),
    };
    Object.assign(client.conversations, calls);
    return { client, calls };
  }

  it("lists the sub-agents and puts their origin on their items", async () => {
    const { client } = subAgentClient();
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.subAgents).toMatchObject([{ conversationId: "sub1", agentName: "Researcher", state: "working" }]);
    expect(result.current.timeline.map((item) => ("origin" in item ? item.origin?.conversationId : undefined))).toEqual([
      undefined, "sub1", "sub1", undefined,
    ]);
  });

  it("answers a sub-agent's tool call on the sub-agent's conversation, and its own on this one", async () => {
    const { client, calls } = subAgentClient();
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.approveToolCall("tc1");
      await result.current.denyToolCall("tc1");
      await result.current.setToolCallContent("tc1", "content");
      await result.current.approveToolCall("tc3");
    });
    expect(calls.approveToolCall).toHaveBeenNthCalledWith(1, "sub1", { toolCallId: "tc1" });
    expect(calls.denyToolCall).toHaveBeenCalledWith("sub1", { toolCallId: "tc1" });
    expect(calls.setToolCallContent).toHaveBeenCalledWith("sub1", { toolCallId: "tc1", content: "content" });
    expect(calls.approveToolCall).toHaveBeenNthCalledWith(2, "c1", { toolCallId: "tc3" });
  });

  it("answers and reads a sub-agent's request for input on the sub-agent's conversation", async () => {
    const { client, calls } = subAgentClient();
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.loading).toBe(false));

    // The list only covers this conversation's own requests, and it has none.
    await waitFor(() => expect(calls.retrieveElicitation).toHaveBeenCalledWith("sub1", { elicitationId: "el1" }, expect.anything()));
    expect(calls.listElicitations).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.acceptElicitation("el1", { account: "main" });
    });
    expect(calls.respondToElicitation).toHaveBeenCalledWith("sub1", {
      elicitationId: "el1",
      action: "WIDGET_ELICITATION_ACTION_ACCEPT",
      content: { account: "main" },
    });
  });

  it("reads a sub-agent's open request again when that sub-agent stops, and no one else's", async () => {
    const { client, calls } = subAgentClient();
    let push: (event: WidgetEvent) => void = () => {};
    const live = new Promise<void>((resolve) => {
      client.conversations.streamEvents = (async () => ({
        async *[Symbol.asyncIterator]() {
          const queue: WidgetEvent[] = [];
          let wake = () => {};
          push = (event) => { queue.push(event); wake(); };
          resolve();
          for (;;) {
            while (queue.length > 0) yield queue.shift()!;
            await new Promise<void>((next) => { wake = next; });
          }
        },
      })) as never;
    });
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.loading).toBe(false));
    await live;
    await waitFor(() => expect(calls.retrieveElicitation).toHaveBeenCalledTimes(1));

    const update = (id: string, conversationId: string) => ({
      id, conversationId: "c1", createdAt: at, type: "subAgentUpdated",
      subAgentUpdated: { conversationId, agentName: "x", status: "WIDGET_SUB_AGENT_STATUS_FAILED" },
    }) as WidgetEvent;
    act(() => push(update("objevt_8", "another-sub-agent")));
    act(() => push(update("objevt_9", "sub1")));

    await waitFor(() => expect(calls.retrieveElicitation).toHaveBeenCalledTimes(2));
    expect(calls.retrieveElicitation).toHaveBeenLastCalledWith("sub1", { elicitationId: "el1" }, expect.anything());
  });

  it("keeps answering on the sub-agent's conversation while a retry reads history again", async () => {
    const { client, calls } = subAgentClient();
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.loading).toBe(false));

    // The second read of history never returns: the timeline stays on screen
    // from the first one, and its items must stay answerable.
    vi.mocked(client.conversations.listEvents).mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => {
      result.current.retry();
    });
    expect(result.current.timeline).toHaveLength(4);
    await act(async () => {
      await result.current.approveToolCall("tc1");
    });
    expect(calls.approveToolCall).toHaveBeenCalledWith("sub1", { toolCallId: "tc1" });
  });

  it("does not close the conversation when a sub-agent finishes", async () => {
    const { client } = subAgentClient([
      { id: "objevt_6", sequence: 3, conversationId: "c1", createdAt: at, type: "stateChanged", stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_RUNNING" } },
      { id: "objevt_7", conversationId: "c1", createdAt: at, type: "stateChanged", origin: RESEARCHER, stateChanged: { toState: "WIDGET_OBJECTIVE_STATE_FINALIZED" } },
    ] as WidgetEvent[]);
    const { result } = renderHook(() => useConversation("c1"), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.conversationState).toBe("STATE_RESPONDING");
    expect(result.current.responding).toBe(true);
  });
});
