"use client";

import { Badge, Flex, Spinner, Strong, Text } from "@radix-ui/themes";
import { isSubAgentWorking, type SubAgent, type SubAgentState } from "../timeline.js";

const SUB_AGENT_STATE_LABEL: Record<SubAgentState, string> = {
  working: "is working",
  waiting: "finished",
  completed: "finished",
  failed: "failed",
  cancelled: "was cancelled",
  timedOut: "timed out",
};

/** Props of SubAgentActivity. */
export interface SubAgentActivityProps {
  subAgent: SubAgent;
}

/**
 * One sub-agent as a status chip: its name and whether it is still working
 * or how it stopped.
 */
export function SubAgentActivity({ subAgent }: SubAgentActivityProps) {
  const working = isSubAgentWorking(subAgent);
  const failed = subAgent.state === "failed" || subAgent.state === "timedOut";
  return (
    <Badge
      className={`cdny-sub-agent cdny-sub-agent-${subAgent.state}`}
      color={failed ? "red" : "gray"}
      variant="soft"
      radius="full"
      size="2"
    >
      <Flex align="center" gap="2">
        {working && <Spinner size="1" />}
        <Text size="1">
          <Strong>{subAgent.agentName || "A sub-agent"}</Strong> {SUB_AGENT_STATE_LABEL[subAgent.state]}
        </Text>
      </Flex>
    </Badge>
  );
}
