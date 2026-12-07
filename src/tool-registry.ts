import type { ComponentType } from "react";
import type { WidgetToolCalledEvent, WidgetToolReference } from "@cadenya/widgets";
import type { ItemOrigin, ToolStatus, ToolTask } from "./timeline.js";

/**
 * Custom renderers for tool calls, keyed by the tool's canonical `tool_…` id
 * or the customer's own external id — the latter written bare or in the
 * API's `external_id:<value>` form — or by `name:<name>`, including MCP tools
 * whose ids change between sessions. When the agent invokes a registered
 * tool, the component renders in place of the default activity chip for the
 * call's whole active lifecycle — so embedders can show rich components as
 * tools run and their results arrive.
 *
 * For bare tools (no execution adapter — the embedding page executes them),
 * the component gathers whatever it needs and delivers the result through
 * `submit`; it reaches the conversation as a toolResult event and unblocks
 * the agent.
 */
export type ToolComponentRegistry = Record<string, ComponentType<ToolRenderProps>>;

export interface ToolRenderProps {
  /** The toolCalled event payload: the call id and tool reference. */
  toolCall: WidgetToolCalledEvent;
  /** The call's lifecycle, folded from subsequent events. */
  status: ToolStatus;
  /**
   * Long-running work the tool started in answer to the call, if it did.
   * While its state is "working" the call's status stays "running" and no
   * result has arrived yet, which can last minutes or days.
   */
  task?: ToolTask;
  /**
   * The call's final arguments after pinning and rule actions — only for tools
   * the workspace opted into exposing arguments to widget sessions (the tool
   * set's widget argument exposure rule). Absent otherwise; the runtime
   * decides what reaches the browser, the kit only forwards it.
   */
  args?: unknown;
  /**
   * Reserved for toolResult content. Result sharing is not currently
   * supported, so widget events leave this undefined.
   */
  result?: unknown;
  /** The sub-agent that made the call, when it was not the conversation's own agent. */
  origin?: ItemOrigin;
  /**
   * Deliver a bare tool call's result content. Structured results should be
   * JSON-encoded — the value is handed to the agent as the tool's output.
   */
  submit: (content: string) => Promise<void>;
}

/**
 * Looks a tool up by key: its external id first (as `external_id:<value>`,
 * then bare), then the tool ULID. By default, `name:<name>` matches only
 * client tools, so a server tool with the same name never reaches a client
 * tool's execution handler. Renderer registries can enable matchName to
 * match all tools by name. Execution handlers must keep the default.
 */
export function lookupTool<T>(
  get: (key: string) => T | undefined,
  tool: WidgetToolReference | undefined,
  options: { matchName?: boolean } = {},
): T | undefined {
  if (!tool) return undefined;
  if (tool.externalId) {
    const byExternalId = get(`external_id:${tool.externalId}`) ?? get(tool.externalId);
    if (byExternalId) return byExternalId;
  }
  const byId = get(tool.id);
  if (byId || (!tool.clientTool && !options.matchName)) return byId;
  return get(`name:${tool.name}`);
}

/**
 * The tool's external id is tried first when present — as
 * `external_id:<value>` and bare — before falling back to the tool ULID,
 * then `name:<name>` using the event's tool.name display name. Name matching
 * also supports server tools such as MCP tools whose ids change between sessions.
 */
export function resolveToolComponent(
  registry: ToolComponentRegistry,
  tool: WidgetToolReference | undefined,
): ComponentType<ToolRenderProps> | undefined {
  return lookupTool((key) => registry[key], tool, { matchName: true });
}
