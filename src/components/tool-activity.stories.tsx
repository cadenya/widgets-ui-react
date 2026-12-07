import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Flex } from "@radix-ui/themes";
import { ToolActivity } from "./tool-activity.js";
import type { ToolItem, ToolStatus } from "../timeline.js";
import { TOOLS } from "../__stories__/mock-client.js";

function item(status: ToolStatus, overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    kind: "tool",
    id: `evt_${status}`,
    toolCallId: `toolcall_${status}`,
    tool: TOOLS.lookupOrder,
    status,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const meta = {
  title: "Components/ToolActivity",
  component: ToolActivity,
  args: {
    item: item("running"),
    onApprove: fn(),
    onDeny: fn(),
  },
  decorators: [
    (Story) => (
      <Flex
        className="cdny-activity"
        wrap="wrap"
        gap="2"
        m="6"
        px="3"
        py="2"
        style={{
          width: "40rem",
          maxWidth: "100%",
          border: "1px solid var(--gray-a6)",
          borderRadius: "var(--radius-3)",
          background: "var(--gray-a2)",
        }}
      >
        <Story />
      </Flex>
    ),
  ],
} satisfies Meta<typeof ToolActivity>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Running: Story = {};
export const ApprovalRequested: Story = { args: { item: item("approvalRequested", { tool: TOOLS.cancelOrder }) } };
export const Approved: Story = { args: { item: item("approved", { tool: TOOLS.cancelOrder }) } };
export const Denied: Story = { args: { item: item("denied", { tool: TOOLS.cancelOrder }) } };
const RESEARCHER = { conversationId: "obj_01STORYSUBAGENT", agentName: "Researcher", parentConversationId: "obj_01STORYPARENT" };
/** A sub-agent's tool call names the sub-agent before the tool. */
export const FromASubAgent: Story = {
  name: "Run by a sub-agent",
  args: { item: item("running", { origin: RESEARCHER }) },
};
/** The approval of a sub-agent's call is sent to that sub-agent's conversation. */
export const SubAgentApprovalRequested: Story = {
  name: "Sub-agent asks for approval",
  args: { item: item("approvalRequested", { tool: TOOLS.cancelOrder, origin: RESEARCHER }) },
};
/** The tool answered by starting long-running work and has not finished it. */
export const Working: Story = {
  name: "Working on a long task",
  args: { item: item("running", { tool: TOOLS.exportReport, task: { state: "working" } }) },
};
/** The same wait, with the tool's own description of its progress. */
export const WorkingWithStatusMessage: Story = {
  name: "Working on a long task, with status message",
  args: {
    item: item("running", {
      tool: TOOLS.exportReport,
      task: { state: "working", statusMessage: "Gathering 12 months of orders" },
    }),
  },
};
/** A long progress message wraps inside the chip. */
export const WorkingWithLongStatusMessage: Story = {
  name: "Working on a long task, long status message",
  args: {
    item: item("running", {
      tool: TOOLS.exportReport,
      task: {
        state: "working",
        statusMessage:
          "Gathering 12 months of orders across every region, reconciling refunds against the ledger, and waiting on the warehouse system to return the last two batches",
      },
    }),
  },
};
/** The work ended without completing: the call reads as failed. */
export const WorkTimedOut: Story = {
  name: "Long task timed out",
  args: { item: item("failed", { tool: TOOLS.exportReport, task: { state: "timedOut", statusMessage: "Gathering 12 months of orders" } }) },
};
export const Done: Story = { args: { item: item("done") } };
export const Failed: Story = { args: { item: item("failed") } };
export const UnknownTool: Story = { args: { item: item("running", { tool: undefined }) } };

const slow = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Decision handlers that take a while — the chip shows the pending state and locks both controls. */
export const SlowDecision: Story = {
  name: "Approval, slow request",
  args: {
    item: item("approvalRequested", { tool: TOOLS.cancelOrder }),
    onApprove: fn(slow(4000)),
    onDeny: fn(slow(4000)),
  },
};

/** The decision request fails: the chip reports it and the controls come back for a retry. */
export const FailedDecision: Story = {
  name: "Approval, request fails",
  args: {
    item: item("approvalRequested", { tool: TOOLS.cancelOrder }),
    onApprove: fn(async () => {
      await slow(800)();
      throw new Error("widget session expired");
    }),
    onDeny: fn(async () => {
      await slow(800)();
      throw new Error("widget session expired");
    }),
  },
};

export const AllStatuses: Story = {
  render: (args) => (
    <>
      {(["approvalRequested", "approved", "denied", "running", "done", "failed"] as const).map((status) => (
        <ToolActivity key={status} {...args} item={item(status)} />
      ))}
    </>
  ),
};

export const ManyRunning: Story = {
  name: "Many running (activity bar wrap)",
  render: (args) => (
    <>
      {["GenerateFake", "ListGenerators", "LookupOrder", "FetchWeather", "SearchDocs", "SendEmail", "CreateTicket"].map(
        (name, i) => (
          <ToolActivity
            key={name}
            {...args}
            item={item(i % 3 === 0 ? "done" : "running", { toolCallId: `tc_${i}`, tool: { id: `tool_${i}`, name } })}
          />
        ),
      )}
    </>
  ),
};
