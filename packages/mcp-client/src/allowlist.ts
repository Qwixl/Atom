/** Lets every tool on a server through. The owner must add it deliberately. */
export const MCP_ALL_TOOLS = "*";

/**
 * Returns true when toolName is permitted by the server allowlist.
 *
 * An empty allowlist permits nothing. It used to permit every tool, so a
 * newly added server exposed all of its tools before the owner had chosen
 * any. To allow every tool on a server, list `"*"` explicitly.
 */
export function isMcpToolAllowed(toolName: string, allowedTools: readonly string[]): boolean {
  const name = toolName.trim();
  if (!name) return false;
  if (allowedTools.includes(MCP_ALL_TOOLS)) return true;
  return allowedTools.includes(name);
}
