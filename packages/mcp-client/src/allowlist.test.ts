import { describe, expect, it } from "vitest";
import { MCP_ALL_TOOLS, isMcpToolAllowed } from "./allowlist.js";

describe("isMcpToolAllowed", () => {
  it("allows no tool when the allowlist is empty", () => {
    // An empty list used to allow every tool.
    expect(isMcpToolAllowed("search", [])).toBe(false);
  });

  it("allows every tool only when the wildcard is listed", () => {
    expect(isMcpToolAllowed("search", [MCP_ALL_TOOLS])).toBe(true);
    expect(isMcpToolAllowed("delete", ["search", MCP_ALL_TOOLS])).toBe(true);
  });

  it("enforces allowlist when populated", () => {
    expect(isMcpToolAllowed("search", ["search", "fetch"])).toBe(true);
    expect(isMcpToolAllowed("delete", ["search"])).toBe(false);
  });

  it("rejects blank tool names", () => {
    expect(isMcpToolAllowed("  ", ["search"])).toBe(false);
    expect(isMcpToolAllowed("  ", [MCP_ALL_TOOLS])).toBe(false);
  });
});
