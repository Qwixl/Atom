import { loadJsonFromStorage, saveJsonToStorage } from "@qwixl/shell-core";
import type { AgUiAgentConfig } from "@qwixl/ag-ui-adapter";
import { IS_PRODUCTION_HOST } from "./hostConfig.js";
import { loadCommsAgentConfig } from "./comms/storage.js";

export const AGUI_CONFIG_KEY = "atom-agui-config";
export const DEFAULT_AGUI_URL = "http://localhost:5201/agent";

export function agUiUrlFromAgentAdminUrl(adminUrl: string): string {
  return `${adminUrl.trim().replace(/\/$/, "")}/agent`;
}

export function saveAgUiConfigForAgent(adminUrl: string): AgUiAgentConfig {
  const config = { url: agUiUrlFromAgentAdminUrl(adminUrl) };
  saveJsonToStorage(AGUI_CONFIG_KEY, config);
  return config;
}

export function loadAgUiConfig(): AgUiAgentConfig {
  const parsed = loadJsonFromStorage<{ url?: string }>(AGUI_CONFIG_KEY);
  if (parsed?.url?.trim()) return { url: parsed.url.trim() };
  const adminUrl = loadCommsAgentConfig().adminUrl?.trim();
  if (adminUrl) return { url: agUiUrlFromAgentAdminUrl(adminUrl) };
  if (IS_PRODUCTION_HOST) return { url: "" };
  return { url: DEFAULT_AGUI_URL };
}

/** Whether the AG-UI endpoint is served by the owner's own agent backend. */
export function isOwnAgentBackend(agUiUrl: string | undefined, adminUrl: string | undefined): boolean {
  if (!agUiUrl?.trim() || !adminUrl?.trim()) return false;
  try {
    return new URL(agUiUrl.trim()).origin === new URL(adminUrl.trim()).origin;
  } catch {
    return false;
  }
}

/**
 * Choose the bearer token to send to the AG-UI endpoint.
 *
 * A backend token (the scoped chat session token, or the root admin token as a
 * fallback) is sent only when the endpoint is the owner's own agent backend.
 * When the owner has pointed the shell at an external "brain", no backend
 * token is sent: that token would let the external service call the backend's
 * own routes.
 */
export function agUiBearerFor(input: {
  agUiUrl: string | undefined;
  adminUrl: string | undefined;
  chatSessionBearer?: string | null;
  adminToken?: string | null;
}): string | undefined {
  if (!isOwnAgentBackend(input.agUiUrl, input.adminUrl)) return undefined;
  return input.chatSessionBearer?.trim() || input.adminToken?.trim() || undefined;
}

/**
 * Bearer auth for POST /agent.
 * Prefer a short-lived `chat:agui` session token; fall back to admin only if mint failed (M21.4).
 */
export function agUiAuthHeaders(bearerToken?: string): Record<string, string> | undefined {
  const token = bearerToken?.trim();
  if (!token) return undefined;
  return { Authorization: `Bearer ${token}` };
}
