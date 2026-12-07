import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { useState, type ReactNode } from "react";
import { Box, Button, Card, Flex, Text, Theme } from "@radix-ui/themes";
import { ConversationsPanel, type ConversationsPanelProps } from "./conversations-panel.js";
import { PageToolsProvider, usePageTool } from "../page-tools.js";
import type { ToolRenderProps } from "../tool-registry.js";
import { Frame, Hint, MockProvider } from "../__stories__/harness.js";
import {
  approvalAgent,
  customToolAgent,
  demoAgent,
  echoAgent,
  elicitationAgent,
  errorAgent,
  pageToolAgent,
  resourceCardAgent,
  subAgentsAgent,
  taskAgent,
  taskElicitationAgent,
  toolAgent,
  TOOLS,
  type ResourceCardArgs,
} from "../__stories__/mock-client.js";
import { CARDS_CONVERSATION, ELICITATION_CONVERSATION, FAKER_CONVERSATION } from "../__stories__/fixtures.js";

const meta = {
  title: "Widget/ConversationsPanel",
  component: ConversationsPanel,
  parameters: {
    docs: {
      description: {
        component:
          "The full widget, wired to an in-memory mock backend with a scripted agent. " +
          "Every story is interactive: pick a conversation, send messages, approve tools. " +
          "Use the toolbar to flip appearance, accent, gray, radius, and scaling.",
      },
    },
  },
  args: { composer: "bar", streamReplies: true },
  argTypes: {
    composer: { control: "inline-radio", options: ["bar", "pill", "floating"] },
    toolPlacement: { control: "inline-radio", options: ["activity", "inline"] },
    queueWhileResponding: { control: "boolean" },
    streamReplies: { control: "boolean" },
    bubbleColors: { control: "object" },
    toolComponents: { table: { disable: true } },
    className: { table: { disable: true } },
  },
  decorators: [
    (Story, { parameters }) => (
      <Frame {...parameters.frame}>
        <Story />
      </Frame>
    ),
  ],
} satisfies Meta<ConversationsPanelProps>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Opens the captured Faker conversation so the thread is populated on load. */
const openFakerConversation: Story["play"] = async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  const item = await canvas.findByRole("button", { name: FAKER_CONVERSATION.title! }, { timeout: 5000 });
  await userEvent.click(item);
  await expect(await canvas.findByText(/freshly generated/, {}, { timeout: 5000 })).toBeVisible();
};

export const Default: Story = {
  render: (args) => (
    <MockProvider agent={demoAgent}>
      <ConversationsPanel {...args} />
      <Hint>
        Try: “look up my order” (tool run) · “cancel it” (approval) · “book a date” (custom tool
        component) · “make it dark” (page tool) · “fail” (error) · anything else (markdown echo).
      </Hint>
    </MockProvider>
  ),
};

export const WithThreadOpen: Story = {
  ...Default,
  play: openFakerConversation,
};

/** Messages sent while the agent is still replying queue above the composer. */
export const QueueWhileResponding: Story = {
  args: { composer: "floating", queueWhileResponding: true },
  render: (args) => (
    <MockProvider agent={echoAgent} thinkTime={2500}>
      <ConversationsPanel {...args} />
      <Hint>
        Start a conversation, then send more while the agent is thinking: they queue above the
        composer, can be removed, and are delivered together before its next reply.
      </Hint>
    </MockProvider>
  ),
};

/** With queueing off, the composer waits until the agent has replied. */
export const WaitForReply: Story = {
  ...QueueWhileResponding,
  args: { composer: "floating", queueWhileResponding: false },
};

/** With streamReplies, the reply grows as the agent generates it. */
export const StreamedReplies: Story = {
  args: { composer: "floating", streamReplies: true },
  render: (args) => (
    <MockProvider agent={echoAgent}>
      <ConversationsPanel {...args} />
      <Hint>
        Send a message: the reply streams in word by word from text deltas, then the final
        message replaces it in place. Compare with Whole Replies.
      </Hint>
    </MockProvider>
  ),
};

/** Without streamReplies, the reply appears once it is complete. */
export const WholeReplies: Story = {
  ...StreamedReplies,
  args: { composer: "floating", streamReplies: false },
};

export const Pill: Story = { ...Default, args: { composer: "pill" }, play: openFakerConversation };

export const Floating: Story = {
  ...Default,
  args: { composer: "floating" },
  play: openFakerConversation,
};

export const CustomBubbleColors: Story = {
  ...Default,
  args: {
    composer: "floating",
    bubbleColors: {
      user: "linear-gradient(135deg, #0d9488, #115e59)",
      userText: "white",
      assistant: "var(--amber-a3)",
      assistantText: "var(--amber-12)",
    },
  },
  play: openFakerConversation,
};

export const Empty: Story = {
  render: (args) => (
    <MockProvider seeded={false} agent={echoAgent}>
      <ConversationsPanel {...args} />
      <Hint>No prior conversations — the first message creates one.</Hint>
    </MockProvider>
  ),
};

export const Loading: Story = {
  render: (args) => (
    <MockProvider hang>
      <ConversationsPanel {...args} />
    </MockProvider>
  ),
};

export const ListError: Story = {
  render: (args) => (
    <MockProvider listError="401 Unauthorized: widget session expired">
      <ConversationsPanel {...args} />
    </MockProvider>
  ),
};

export const ThreadError: Story = {
  render: (args) => (
    <MockProvider eventsError="Failed to load conversation history">
      <ConversationsPanel {...args} />
      <Hint>Select a conversation to see the thread-level error.</Hint>
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: FAKER_CONVERSATION.title! }, { timeout: 5000 }));
  },
};

export const SlowNetwork: Story = {
  render: (args) => (
    <MockProvider latency={2500} thinkTime={2000} agent={echoAgent}>
      <ConversationsPanel {...args} />
      <Hint>2.5s round trips and a slow agent — watch the loading and typing states.</Hint>
    </MockProvider>
  ),
};

/** Sends a message and waits for the agent's opening line. */
async function startConversation(canvasElement: HTMLElement, message: string) {
  const canvas = within(canvasElement);
  const input = await canvas.findByPlaceholderText(/get started/i);
  await userEvent.type(input, message);
  await userEvent.keyboard("{Enter}");
}

export const ToolRun: Story = {
  render: (args) => (
    <MockProvider seeded={false} agent={toolAgent}>
      <ConversationsPanel {...args} />
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Where is order ord_8891?");
    await expect(
      await within(canvasElement).findByText("LookupOrder", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
  },
};

export const ToolApproval: Story = {
  render: (args) => (
    <MockProvider seeded={false} agent={approvalAgent}>
      <ConversationsPanel {...args} />
      <Hint>The agent asks before running CancelOrder — approve or deny in the activity bar.</Hint>
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Please cancel my order");
    await expect(
      await within(canvasElement).findByRole("button", { name: "Approve" }, { timeout: 5000 }),
    ).toBeInTheDocument();
  },
};

export const ToolApprovalSlow: Story = {
  name: "Tool approval, slow network",
  render: (args) => (
    <MockProvider seeded={false} agent={approvalAgent} latency={2500}>
      <ConversationsPanel {...args} />
      <Hint>
        2.5s round trips: after Approve or Deny the chip reads “approving…”/“denying…” with both
        controls locked until the decision event arrives.
      </Hint>
    </MockProvider>
  ),
  play: ToolApproval.play,
};

export const ToolApprovalFails: Story = {
  name: "Tool approval, request fails",
  render: (args) => (
    <MockProvider seeded={false} agent={approvalAgent} decisionError="401 Unauthorized: widget session expired">
      <ConversationsPanel {...args} />
      <Hint>The decision request rejects: the chip reports the error and the controls come back for a retry.</Hint>
    </MockProvider>
  ),
  play: ToolApproval.play,
};

/**
 * The agent hands work to two sub-agents. Each one's activity is grouped
 * under its name: one asks for an approval and then for input, the other
 * runs a tool on its own. Approvals and answers go to the sub-agent.
 */
export const SubAgents: Story = {
  name: "Sub-agents at work",
  render: (args) => (
    <MockProvider seeded={false} agent={subAgentsAgent}>
      <ConversationsPanel {...args} />
      <Hint>
        Send any message. Approve the refund specialist's tool, then answer its question; the shipping specialist
        finishes on its own.
      </Hint>
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Refund my order and check the replacement");
    const canvas = within(canvasElement);
    const refunds = await canvas.findByRole("group", { name: "Refund specialist" }, { timeout: 5000 });
    await expect(await within(refunds).findByRole("button", { name: "Approve" }, { timeout: 5000 })).toBeInTheDocument();
    await expect(await canvas.findByRole("group", { name: "Shipping specialist" })).toBeInTheDocument();
  },
};

/** The same conversation with tool calls placed in the thread instead of the activity bar. */
export const SubAgentsInline: Story = {
  ...SubAgents,
  name: "Sub-agents at work, inline tools",
  args: { toolPlacement: "inline" },
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Refund my order and check the replacement");
    await expect(
      await within(canvasElement).findByRole("button", { name: "Approve" }, { timeout: 5000 }),
    ).toBeInTheDocument();
  },
};

/** A tool asks two questions in one round; each form gives way to its answer. */
export const ToolElicitation: Story = {
  name: "Tool asks for input",
  render: (args) => (
    <MockProvider seeded={false} agent={elicitationAgent}>
      <ConversationsPanel {...args} />
      <Hint>Send any message. The tool asks two questions at once and continues when both are answered or declined.</Hint>
    </MockProvider>
  ),
};

/** The server rejects the submitted content: each violation shows on its field and the form stays open. */
export const ToolElicitationValidation: Story = {
  name: "Tool asks for input, validation error",
  render: (args) => (
    <MockProvider
      seeded={false}
      agent={elicitationAgent}
      elicitationViolations={[
        { field: "content.email", description: "could not be delivered to" },
        { field: "content.guests", description: "must be at most 4 that evening" },
      ]}
    >
      <ConversationsPanel {...args} />
      <Hint>Send any message, fill in the forms and submit. Declining still works.</Hint>
    </MockProvider>
  ),
};

/**
 * A returning visitor: the history holds an answered, a declined, an expired
 * and a cancelled request, and one that is still waiting for an answer.
 */
export const ToolElicitationHistory: Story = {
  name: "Tool asks for input, returning visitor",
  render: (args) => (
    <MockProvider agent={elicitationAgent}>
      <ConversationsPanel {...args} />
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: ELICITATION_CONVERSATION.title! }, { timeout: 5000 }),
    );
    await expect(await canvas.findByText("This request expired.", {}, { timeout: 5000 })).toBeVisible();
    await expect(await canvas.findByText("This request is no longer needed.")).toBeVisible();
    await expect(await canvas.findByText("When should I book it for?")).toBeVisible();
  },
};

/** A tool answers by starting long-running work: its call reads as still working, with the tool's status message. */
export const ToolTask: Story = {
  name: "Tool working on a long task",
  render: (args) => (
    <MockProvider seeded={false} agent={taskAgent}>
      <ConversationsPanel {...args} />
      <Hint>
        The export keeps working for 45 seconds, then its result and the reply arrive. Switch toolPlacement to
        “inline” to see the same call in the thread.
      </Hint>
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Export last year's orders");
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(/is still working/, {}, { timeout: 8000 })).toBeVisible();
    await expect(await canvas.findByText("Gathering 12 months of orders")).toBeVisible();
  },
};

/** The long-running work asks for input: the form shows in the thread while the call keeps working. */
export const ToolTaskElicitation: Story = {
  name: "Tool working on a long task asks for input",
  render: (args) => (
    <MockProvider seeded={false} agent={taskElicitationAgent}>
      <ConversationsPanel {...args} />
      <Hint>Submit the form and the export carries on; decline it and the export is cancelled.</Hint>
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Export last year's orders");
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Which format should the report be in?", {}, { timeout: 10000 })).toBeVisible();
    await expect(await canvas.findByText(/is still working/)).toBeVisible();
  },
};

export const AgentError: Story = {
  render: (args) => (
    <MockProvider seeded={false} agent={errorAgent}>
      <ConversationsPanel {...args} />
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Check my order");
    await expect(
      await within(canvasElement).findByText(/order service is unavailable/, {}, { timeout: 8000 }),
    ).toBeVisible();
  },
};

/** A custom renderer for a bare tool: gathers a date from the visitor and submits it. */
function PickDateTool({ status, args, result, submit }: ToolRenderProps) {
  const [date, setDate] = useState("");
  // Exposed arguments arrive untyped; validate before trusting the shape.
  const { service, duration } = (args ?? {}) as { service?: string; duration?: string };
  if (status === "done") {
    return (
      <Card size="1">
        <Text size="1" color="gray">
          Date picked: <Text weight="bold">{String(result)}</Text>
        </Text>
      </Card>
    );
  }
  return (
    <Card size="1">
      <Flex align="center" gap="2" wrap="wrap">
        <Text size="2">
          Pick a date for your {service ?? "appointment"}
          {duration ? ` (${duration})` : ""}
        </Text>
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          style={{ font: "inherit", padding: "4px 8px", borderRadius: "var(--radius-2)", border: "1px solid var(--gray-a7)" }}
        />
        <Button size="1" disabled={!date} onClick={() => submit(date)}>
          Confirm
        </Button>
      </Flex>
    </Card>
  );
}

export const CustomToolComponent: Story = {
  render: (args) => (
    <MockProvider seeded={false} agent={customToolAgent}>
      <ConversationsPanel {...args} toolComponents={{ [TOOLS.pickDate.externalId]: PickDateTool }} />
      <Hint>
        The PickDate tool is registered by external id; its component replaces the activity chip,
        reads the call's exposed <code>args</code> (service, duration), and delivers the visitor's
        choice via <code>submit</code>.
      </Hint>
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    await startConversation(canvasElement, "Book me an appointment");
    await expect(
      await within(canvasElement).findByText(/Pick a date/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
  },
};

export const ToolComponentByName: Story = {
  render: (args) => (
    <MockProvider
      seeded={false}
      agent={(ctx) => customToolAgent({
        ...ctx,
        emit: (event) => ctx.emit(event.type === "toolCalled" ? {
          ...event,
          toolCalled: {
            ...event.toolCalled,
            tool: { id: `tool_${ctx.conversationId}`, name: "PickDate" },
          },
        } : event),
      })}
    >
      <ConversationsPanel {...args} toolComponents={{ "name:PickDate": PickDateTool }} />
      <Hint>
        The renderer matches by tool name across sessions, including server tools with no external id.
      </Hint>
    </MockProvider>
  ),
  play: CustomToolComponent.play,
};

/** A persistent card for a display tool, rendered from its exposed arguments. */
function ResourceCardTool({ args, status }: ToolRenderProps) {
  const card = (args ?? null) as ResourceCardArgs | null;
  if (!card?.name) {
    return (
      <Card size="1">
        <Text size="1" color="gray">
          Resource data unavailable — is argument exposure enabled for this tool set?
        </Text>
      </Card>
    );
  }
  return (
    <Card size="2" style={{ maxWidth: "28rem" }}>
      <Flex direction="column" gap="1">
        <Flex justify="between" align="center">
          <Text size="1" color="gray" style={{ textTransform: "uppercase", letterSpacing: "0.04em" }}>
            {card.resource_type}
          </Text>
          <Text size="1" color={status === "done" ? "green" : "gray"}>
            {status}
          </Text>
        </Flex>
        <Text size="3" weight="bold">
          {card.name}
        </Text>
        {card.description && <Text size="2">{card.description}</Text>}
        <Text size="1" color="gray">
          {card.id}
        </Text>
        {card.labels && (
          <Flex gap="1" wrap="wrap">
            {Object.entries(card.labels).map(([k, v]) => (
              <Text key={k} size="1" style={{ padding: "1px 6px", borderRadius: "999px", background: "var(--gray-a3)" }}>
                {k}: {v}
              </Text>
            ))}
          </Flex>
        )}
      </Flex>
    </Card>
  );
}

export const InlineToolCards: Story = {
  name: "Inline tool cards (persistent)",
  render: (args) => (
    <MockProvider agent={resourceCardAgent}>
      <ConversationsPanel
        {...args}
        toolPlacement="inline"
        toolComponents={{ [TOOLS.displayResource.externalId]: ResourceCardTool }}
      />
      <Hint>
        <code>toolPlacement="inline"</code>: tool calls render in the thread at their position and
        stay after the agent replies. Open “Show my agents as cards” — a finished conversation — to
        see cards restored from history with their arguments, or send “show my agents as cards” to
        watch new ones arrive. Other tools fall back to the default chip, also inline.
      </Hint>
    </MockProvider>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: CARDS_CONVERSATION.title! }, { timeout: 5000 }),
    );
    await expect(await canvas.findByText("Cadenyaception", {}, { timeout: 5000 })).toBeVisible();
    // The reply after the cards did not clear them.
    await expect(canvas.getByText(/both of them/)).toBeVisible();
  },
};

/** The "embedding page": registers a page tool that changes its own theme. */
function ThemedPage({ children }: { children: ReactNode }) {
  const [appearance, setAppearance] = useState<"light" | "dark">("light");
  const [accentColor, setAccentColor] = useState<string>("teal");
  usePageTool(TOOLS.setTheme.externalId, ({ args }) => {
    const a = (args ?? {}) as { appearance?: "light" | "dark"; accentColor?: string };
    if (a.appearance) setAppearance(a.appearance);
    if (a.accentColor) setAccentColor(a.accentColor);
    return { appearance: a.appearance ?? appearance, accentColor: a.accentColor ?? accentColor };
  });
  return (
    <Theme appearance={appearance} accentColor={accentColor as never} style={{ height: "100%" }}>
      <Flex
        direction="column"
        p="4"
        height="100%"
        style={{ background: "var(--color-background)", borderRadius: "var(--radius-4)" }}
      >
        <Flex justify="between" align="center" mb="3">
          <Text size="2" weight="bold">
            Host page
          </Text>
          <Text size="1" color="gray">
            appearance={appearance} · accent={accentColor}
          </Text>
        </Flex>
        <Box flexGrow="1" minHeight="0">
          {children}
        </Box>
      </Flex>
    </Theme>
  );
}

export const PageTools: Story = {
  render: (args) => (
    <MockProvider seeded={false} agent={pageToolAgent}>
      <PageToolsProvider>
        <ThemedPage>
          <ConversationsPanel {...args} />
        </ThemedPage>
        <Hint>
          Say “make it dark”, “switch to light”, or “use a purple accent” — the agent calls the
          SetTheme page tool and the host page (this card) restyles itself.
        </Hint>
      </PageToolsProvider>
    </MockProvider>
  ),
};

export const Compact: Story = {
  ...Default,
  parameters: { frame: { width: "34rem", height: "30rem" } },
  play: openFakerConversation,
};

export const Tall: Story = {
  ...Default,
  args: { composer: "floating" },
  parameters: { frame: { width: "72rem", height: "52rem" } },
  play: openFakerConversation,
};

/**
 * A container shorter than the conversation (a sidebar rail, a drawer): the
 * thread scrolls inside the panel and the composer stays in view instead of
 * being pushed past the panel's bottom edge.
 */
export const BoundedHeight: Story = {
  ...Default,
  parameters: { frame: { width: "24rem", height: "28rem" } },
  render: (args) => (
    <MockProvider agent={demoAgent}>
      <ConversationsPanel {...args} />
    </MockProvider>
  ),
  play: async (context) => {
    await openFakerConversation(context);
    const panel = context.canvasElement.querySelector(".cdny-panel")!;
    const composer = context.canvasElement.querySelector(".cdny-composer")!;
    const thread = context.canvasElement.querySelector(".cdny-thread-scroll [data-radix-scroll-area-viewport]")!;
    await expect(composer.getBoundingClientRect().bottom).toBeLessThanOrEqual(panel.getBoundingClientRect().bottom);
    await expect(thread.scrollHeight).toBeGreaterThan(thread.clientHeight);
  },
};
