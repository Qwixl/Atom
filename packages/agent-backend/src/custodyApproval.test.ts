import { beforeEach, describe, expect, it, vi } from "vitest";

// The passkey library is replaced so the test can see which challenge the
// route asks it to verify, without needing a real authenticator.
const verifyAuthenticationResponse = vi.fn();
vi.mock("@simplewebauthn/server", () => ({
  generateAuthenticationOptions: vi.fn(async (opts: { challenge?: Uint8Array }) => ({
    challenge: Buffer.from(opts.challenge ?? new Uint8Array([1, 2, 3])).toString("base64url"),
    allowCredentials: [],
  })),
  generateRegistrationOptions: vi.fn(async () => ({ challenge: "registration-challenge" })),
  verifyAuthenticationResponse: (...args: unknown[]) => verifyAuthenticationResponse(...args),
  verifyRegistrationResponse: vi.fn(),
}));

import { registerCustodyAdminRoutes } from "./custodyAdmin.js";
import { requireApprovalRef, resetApprovalRefsForTests } from "./approvalRef.js";
import type { ConnectorVault } from "./connectorVault.js";

type Handler = (req: unknown, res: unknown) => unknown;

function harness() {
  const routes = new Map<string, Handler>();
  const app = {
    get: (path: string, handler: Handler) => routes.set(`GET ${path}`, handler),
    post: (path: string, handler: Handler) => routes.set(`POST ${path}`, handler),
    put: (path: string, handler: Handler) => routes.set(`PUT ${path}`, handler),
    delete: (path: string, handler: Handler) => routes.set(`DELETE ${path}`, handler),
  };
  const vault = {
    hasPasskey: () => true,
    listWebAuthnCredentials: () => [
      { id: "cred-1", publicKey: [1, 2, 3], counter: 0, transports: undefined },
    ],
    updateWebAuthnCounter: vi.fn(async () => undefined),
  } as unknown as ConnectorVault;
  registerCustodyAdminRoutes(app as never, vault);

  async function call(route: string, body: unknown) {
    const result: { status: number; json?: any } = { status: 200 };
    const res = {
      status(code: number) {
        result.status = code;
        return res;
      },
      json(payload: unknown) {
        result.json = payload;
        return res;
      },
    };
    const req = {
      body,
      query: {},
      get: (name: string) => (name.toLowerCase() === "origin" ? "https://agent.example" : undefined),
    };
    await routes.get(route)!(req, res);
    return result;
  }
  return { call };
}

const action = {
  id: "act-1",
  kind: "payment",
  title: "Pay £12 to Mira's Coffee",
  terms: { amount: "12.00", currency: "GBP", payee: "Mira's Coffee" },
};

describe("custody approval route", () => {
  beforeEach(() => {
    resetApprovalRefsForTests();
    verifyAuthenticationResponse.mockReset();
    verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 1 },
    });
  });

  it("verifies the passkey against the server's challenge, not the client's", async () => {
    const { call } = harness();
    const begin = await call("POST /custody/approval/options", { action });
    expect(begin.status).toBe(200);
    const issuedChallenge = begin.json.options.challenge as string;

    const verify = await call("POST /custody/approval/verify", {
      actionId: begin.json.actionId,
      actionHash: begin.json.actionHash,
      response: { id: "cred-1" },
      challenge: "attacker-chosen-challenge",
    });
    expect(verify.status).toBe(200);
    expect(verifyAuthenticationResponse).toHaveBeenCalledTimes(1);
    expect(verifyAuthenticationResponse.mock.calls[0]?.[0].expectedChallenge).toBe(issuedChallenge);
  });

  it("issues a different challenge for each approval of the same action", async () => {
    const { call } = harness();
    const first = await call("POST /custody/approval/options", { action });
    const second = await call("POST /custody/approval/options", { action });
    expect(first.json.actionHash).toBe(second.json.actionHash);
    expect(first.json.options.challenge).not.toBe(second.json.options.challenge);
  });

  it("returns a reference the backend accepts exactly once", async () => {
    const { call } = harness();
    const begin = await call("POST /custody/approval/options", { action });
    const verify = await call("POST /custody/approval/verify", {
      actionId: begin.json.actionId,
      actionHash: begin.json.actionHash,
      response: { id: "cred-1" },
    });
    const ref = verify.json.approvalRef as string;
    expect(requireApprovalRef(ref)).toBe(ref);
    expect(() => requireApprovalRef(ref)).toThrow(/approvalRef required/);
  });

  it("issues no reference when the passkey does not verify", async () => {
    verifyAuthenticationResponse.mockResolvedValue({ verified: false });
    const { call } = harness();
    const begin = await call("POST /custody/approval/options", { action });
    const verify = await call("POST /custody/approval/verify", {
      actionId: begin.json.actionId,
      actionHash: begin.json.actionHash,
      response: { id: "cred-1" },
    });
    expect(verify.status).toBe(401);
    expect(verify.json.approvalRef).toBeUndefined();
  });

  it("refuses a second verify for the same approval session", async () => {
    const { call } = harness();
    const begin = await call("POST /custody/approval/options", { action });
    const body = {
      actionId: begin.json.actionId,
      actionHash: begin.json.actionHash,
      response: { id: "cred-1" },
    };
    expect((await call("POST /custody/approval/verify", body)).status).toBe(200);
    expect((await call("POST /custody/approval/verify", body)).status).toBe(400);
  });

  it("refuses an unlock whose challenge the server did not issue", async () => {
    const { call } = harness();
    const result = await call("POST /custody/unlock/verify", {
      response: { id: "cred-1" },
      challenge: "attacker-chosen-challenge",
    });
    expect(result.status).toBe(400);
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled();
  });
});

describe("custody passkey origin", () => {
  it("uses the configured origin instead of the request's when one is set", async () => {
    process.env.ATOM_WEBAUTHN_ORIGIN = "https://pinned.example";
    try {
      const { call } = harness();
      const begin = await call("POST /custody/approval/options", { action });
      expect(begin.json.origin).toBe("https://pinned.example");
    } finally {
      delete process.env.ATOM_WEBAUTHN_ORIGIN;
    }
  });

  it("falls back to the request's origin when none is configured", async () => {
    const { call } = harness();
    const begin = await call("POST /custody/approval/options", { action });
    expect(begin.json.origin).toBe("https://agent.example");
  });
});
