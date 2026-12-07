import { describe, expect, it } from "vitest";
import { resolveToolComponent } from "./tool-registry.js";

describe("resolveToolComponent", () => {
  const Card = () => null;
  const Specific = () => null;

  it("matches server tools by name across sessions", () => {
    const registry = { "name:lookup_order": Card };
    expect(resolveToolComponent(registry, { id: "tool_session1", name: "lookup_order" })).toBe(Card);
    expect(resolveToolComponent(registry, { id: "tool_session2", name: "lookup_order" })).toBe(Card);
    expect(resolveToolComponent(registry, { id: "tool_other", name: "cancel_order" })).toBeUndefined();
    expect(resolveToolComponent(registry, undefined)).toBeUndefined();
  });

  it("prefers external id and tool id over the name fallback", () => {
    const tool = { id: "tool_1", externalId: "orders", name: "lookup_order" };
    const registry = { "name:lookup_order": Card, tool_1: Specific };
    expect(resolveToolComponent(registry, tool)).toBe(Specific);
    expect(resolveToolComponent({ ...registry, orders: Card }, tool)).toBe(Card);
    expect(resolveToolComponent({ ...registry, orders: Card, "external_id:orders": Specific }, tool)).toBe(Specific);
  });
});
