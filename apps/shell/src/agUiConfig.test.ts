import { describe, expect, it, vi } from "vitest";

vi.mock("./hostConfig.js", () => ({ IS_PRODUCTION_HOST: false }));
vi.mock("./comms/storage.js", () => ({ loadCommsAgentConfig: () => ({ adminUrl: "" }) }));

import { agUiBearerFor, isOwnAgentBackend } from "./agUiConfig.js";

describe("agUiBearerFor", () => {
  const adminUrl = "https://luke.agents.example.com";

  it("sends the chat session token to the owner's own backend", () => {
    expect(
      agUiBearerFor({
        agUiUrl: `${adminUrl}/agent`,
        adminUrl,
        chatSessionBearer: "atom.st1.session",
        adminToken: "root-token",
      }),
    ).toBe("atom.st1.session");
  });

  it("falls back to the admin token only for the owner's own backend", () => {
    expect(
      agUiBearerFor({ agUiUrl: `${adminUrl}/agent`, adminUrl, chatSessionBearer: null, adminToken: "root-token" }),
    ).toBe("root-token");
  });

  it("sends no backend token to an external brain", () => {
    for (const agUiUrl of [
      "https://brain.other-company.example/agent",
      "https://luke.agents.example.com.evil.example/agent",
      "http://luke.agents.example.com/agent",
      "https://luke.agents.example.com:8443/agent",
    ]) {
      expect(
        agUiBearerFor({ agUiUrl, adminUrl, chatSessionBearer: "atom.st1.session", adminToken: "root-token" }),
      ).toBeUndefined();
    }
  });

  it("sends nothing when either address is missing or malformed", () => {
    expect(agUiBearerFor({ agUiUrl: "", adminUrl, adminToken: "root-token" })).toBeUndefined();
    expect(agUiBearerFor({ agUiUrl: `${adminUrl}/agent`, adminUrl: "", adminToken: "root-token" })).toBeUndefined();
    expect(isOwnAgentBackend("not a url", adminUrl)).toBe(false);
  });
});
