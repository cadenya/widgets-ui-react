import type { Meta, StoryObj } from "@storybook/react-vite";
import { Flex } from "@radix-ui/themes";
import { SubAgentActivity } from "./sub-agent-activity.js";
import type { SubAgent, SubAgentState } from "../timeline.js";

function subAgent(state: SubAgentState, agentName = "Researcher"): SubAgent {
  return {
    conversationId: `obj_01STORY${state}`,
    agentName,
    parentConversationId: "obj_01STORYPARENT",
    state,
    updatedAt: new Date().toISOString(),
  };
}

const meta = {
  title: "Components/SubAgentActivity",
  component: SubAgentActivity,
  args: { subAgent: subAgent("working") },
  decorators: [
    (Story) => (
      <Flex className="cdny-activity" wrap="wrap" gap="2" m="6" px="3" py="2" style={{ width: "40rem", maxWidth: "100%" }}>
        <Story />
      </Flex>
    ),
  ],
} satisfies Meta<typeof SubAgentActivity>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Working: Story = {};
export const Finished: Story = { args: { subAgent: subAgent("completed") } };
/** A sub-agent that waits for its next instruction has finished its turn. */
export const Waiting: Story = { args: { subAgent: subAgent("waiting") } };
export const Failed: Story = { args: { subAgent: subAgent("failed") } };
export const Cancelled: Story = { args: { subAgent: subAgent("cancelled") } };
export const TimedOut: Story = { name: "Timed out", args: { subAgent: subAgent("timedOut") } };
/** The agent's name is missing: the chip still reads as a sentence. */
export const Unnamed: Story = { args: { subAgent: subAgent("working", "") } };
