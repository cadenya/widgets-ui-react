// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ToolActivity } from "./tool-activity.js";
import type { ToolItem, ToolStatus } from "../timeline.js";

function item(status: ToolStatus, toolCallId = "tc1"): ToolItem {
  return {
    kind: "tool",
    id: `evt_${toolCallId}`,
    toolCallId,
    tool: { id: "tool_1", name: "CancelOrder" },
    status,
    createdAt: "2026-08-14T00:00:00Z",
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const approve = () => screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
const deny = () => screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement;

describe("ToolActivity approval controls", () => {
  it("disables both controls and shows an accessible pending state while approving, without re-enabling on success", async () => {
    const request = deferred();
    const onApprove = vi.fn(() => request.promise);
    const { rerender } = render(<ToolActivity item={item("approvalRequested")} onApprove={onApprove} />);
    expect(screen.getByText(/wants to run/)).toBeTruthy();

    fireEvent.click(approve());
    expect(onApprove).toHaveBeenCalledWith("tc1");
    expect(approve().disabled).toBe(true);
    expect(deny().disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("approving…");
    expect(approve().getAttribute("aria-busy")).toBe("true");

    // Slow success: the request settles but the event hasn't arrived yet.
    await act(async () => {
      request.resolve();
      await request.promise;
    });
    expect(approve().disabled).toBe(true);
    expect(deny().disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("approving…");

    // The toolApproved event moves the call on; the controls retire.
    rerender(<ToolActivity item={item("approved")} onApprove={onApprove} />);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByText(/approved/)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the denying state for a deny", () => {
    const onDeny = vi.fn(() => new Promise<void>(() => {}));
    render(<ToolActivity item={item("approvalRequested")} onDeny={onDeny} />);
    fireEvent.click(deny());
    expect(onDeny).toHaveBeenCalledWith("tc1");
    expect(screen.getByRole("status").textContent).toContain("denying…");
    expect(deny().getAttribute("aria-busy")).toBe("true");
    expect(approve().disabled).toBe(true);
  });

  it("ignores duplicate and conflicting clicks while a decision is in flight", () => {
    const onApprove = vi.fn(() => new Promise<void>(() => {}));
    const onDeny = vi.fn(() => new Promise<void>(() => {}));
    render(<ToolActivity item={item("approvalRequested")} onApprove={onApprove} onDeny={onDeny} />);
    fireEvent.click(approve());
    fireEvent.click(approve());
    fireEvent.click(deny());
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).not.toHaveBeenCalled();
  });

  it("surfaces a failure, re-enables the controls, and lets the visitor retry", async () => {
    const first = deferred();
    const onApprove = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
    render(<ToolActivity item={item("approvalRequested")} onApprove={onApprove} />);

    fireEvent.click(approve());
    await act(async () => {
      first.reject(new Error("network down"));
      await first.promise.catch(() => {});
    });
    expect(screen.getByRole("alert").textContent).toContain("network down");
    expect(approve().disabled).toBe(false);
    expect(deny().disabled).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(approve());
    expect(onApprove).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(approve().disabled).toBe(true);
  });

  it("treats a synchronous handler as submitted and keeps the controls disabled", () => {
    const onDeny = vi.fn();
    render(<ToolActivity item={item("approvalRequested")} onDeny={onDeny} />);
    fireEvent.click(deny());
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(deny().disabled).toBe(true);
  });
});

describe("ToolActivity long-running work", () => {
  it("reads as still working, with the tool's status message", () => {
    const { container } = render(
      <ToolActivity item={{ ...item("running"), task: { state: "working", statusMessage: "Exporting 3 of 12 files" } }} />,
    );
    expect(screen.getByText(/is still working/)).toBeTruthy();
    expect(screen.getByText("Exporting 3 of 12 files")).toBeTruthy();
    expect(container.querySelector(".cdny-tool-working")).not.toBeNull();
  });

  it("reads as still working without a message when the tool gave none", () => {
    const { container } = render(<ToolActivity item={{ ...item("running"), task: { state: "working" } }} />);
    expect(screen.getByText(/is still working/)).toBeTruthy();
    expect(container.querySelector(".cdny-tool-task-message")).toBeNull();
  });

  it("reads as finished once the result arrives, and drops the status message", () => {
    const { container } = render(
      <ToolActivity item={{ ...item("done"), task: { state: "completed", statusMessage: "Exporting 3 of 12 files" } }} />,
    );
    expect(screen.getByText(/finished/)).toBeTruthy();
    expect(screen.queryByText(/is still working/)).toBeNull();
    expect(screen.queryByText("Exporting 3 of 12 files")).toBeNull();
    expect(container.querySelector(".cdny-tool-working")).toBeNull();
  });

  it("reads as failed when the work ended badly", () => {
    render(<ToolActivity item={{ ...item("failed"), task: { state: "timedOut", statusMessage: "Exporting 3 of 12 files" } }} />);
    expect(screen.getByText(/failed/)).toBeTruthy();
    expect(screen.queryByText(/is still working/)).toBeNull();
  });

  it("reads as plainly running for a call with no long-running work", () => {
    render(<ToolActivity item={item("running")} />);
    expect(screen.getByText(/running/)).toBeTruthy();
    expect(screen.queryByText(/is still working/)).toBeNull();
  });
});

describe("ToolActivity reused across tool calls (no per-call key)", () => {
  it("does not carry one call's pending lock onto the next call", () => {
    const onApprove = vi.fn(() => new Promise<void>(() => {}));
    const { rerender } = render(<ToolActivity item={item("approvalRequested", "tcA")} onApprove={onApprove} />);
    fireEvent.click(approve());
    expect(approve().disabled).toBe(true);

    rerender(<ToolActivity item={item("approvalRequested", "tcB")} onApprove={onApprove} />);
    expect(approve().disabled).toBe(false);
    expect(deny().disabled).toBe(false);
    expect(screen.getByText(/wants to run/)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(approve());
    expect(onApprove).toHaveBeenLastCalledWith("tcB");
    expect(approve().disabled).toBe(true);
  });

  it("ignores a rejection from a call the instance no longer shows", async () => {
    const first = deferred();
    const onApprove = vi.fn(() => first.promise);
    const { rerender } = render(<ToolActivity item={item("approvalRequested", "tcA")} onApprove={onApprove} />);
    fireEvent.click(approve());
    rerender(<ToolActivity item={item("approvalRequested", "tcB")} onApprove={onApprove} />);

    await act(async () => {
      first.reject(new Error("stale failure"));
      await first.promise.catch(() => {});
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(approve().disabled).toBe(false);
  });

  it("does not carry one call's error onto the next call", async () => {
    const first = deferred();
    const onDeny = vi.fn(() => first.promise);
    const { rerender } = render(<ToolActivity item={item("approvalRequested", "tcA")} onDeny={onDeny} />);
    fireEvent.click(deny());
    await act(async () => {
      first.reject(new Error("network down"));
      await first.promise.catch(() => {});
    });
    expect(screen.getByRole("alert")).toBeTruthy();

    rerender(<ToolActivity item={item("approvalRequested", "tcB")} onDeny={onDeny} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("ToolActivity for a sub-agent's tool call", () => {
  const origin = { conversationId: "sub1", agentName: "Researcher", parentConversationId: "c1" };

  it("names the sub-agent before the tool", () => {
    const { container } = render(<ToolActivity item={{ ...item("running"), origin }} />);
    expect(container.querySelector(".cdny-tool-origin")?.textContent).toBe("Researcher");
    expect(container.textContent).toContain("CancelOrder");
  });

  it("shows no sub-agent for the conversation's own call", () => {
    const { container } = render(<ToolActivity item={item("running")} />);
    expect(container.querySelector(".cdny-tool-origin")).toBeNull();
  });
});
