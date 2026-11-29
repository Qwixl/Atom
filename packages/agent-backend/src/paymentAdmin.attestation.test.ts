import { describe, expect, it } from "vitest";
import express from "express";
import { generateAgentKeyPair } from "@qwixl/protocol";
import { AttestationStore, type StoredAttestation } from "./attestationStore.js";
import { createMockPaymentRail } from "./payment/mockRail.js";
import { registerPaymentAdminRoutes } from "./paymentAdmin.js";
import type { MlsSessionStore } from "./mlsSessions.js";

function memoryVault() {
  let entries: unknown[] = [];
  let signatures: (string | null)[] = [];
  return {
    getAttestations: <T>() => entries as T[],
    getAttestationSignatures: () => signatures,
    setAttestations: async <T>(next: T[], sigs?: (string | null)[]) => {
      entries = next;
      if (sigs) signatures = sigs;
    },
  };
}

const refOf = (entry: StoredAttestation) => `attestation:${entry.seq}:${entry.hash.slice(0, 16)}`;

async function harness(options: { spendAllowed?: boolean } = {}) {
  const calls = { placeHold: 0, captureHold: 0 };
  const rail = createMockPaymentRail();
  const placeHold = rail.placeHold.bind(rail);
  const captureHold = rail.captureHold.bind(rail);
  rail.placeHold = async (input) => {
    calls.placeHold += 1;
    return placeHold(input);
  };
  rail.captureHold = async (input) => {
    calls.captureHold += 1;
    return captureHold(input);
  };
  const attestations = new AttestationStore(memoryVault());
  const app = express();
  app.use(express.json());
  registerPaymentAdminRoutes(app, {
    identity: await generateAgentKeyPair(),
    mlsStore: {} as MlsSessionStore,
    stripeSecretKey: null,
    stripePublishableKey: null,
    stripeProductId: null,
    attestations,
    paymentRail: rail,
    evaluateCommerceSpend: () => ({
      allowed: options.spendAllowed ?? true,
      reason: "Over the monthly budget",
      requiresChrome: false,
    }),
  });
  const server = app.listen(0);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  return { attestations, calls, post, close: () => server.close() };
}

const hold = (attestationRef: string, transactionId = "txn-1") => ({
  transactionId,
  attestationRef,
  paymentMethodId: "pm_card_visa",
  amountMinor: 1200,
  currency: "GBP",
});

describe("payment routes require a recorded approval", () => {
  it("refuses a hold whose reference is not in the approval record", async () => {
    const h = await harness();
    try {
      // Before this fix any non-empty string was accepted here.
      const res = await h.post("/payments/hold", hold("att-1"));
      expect(res.status).toBe(403);
      expect(h.calls.placeHold).toBe(0);
    } finally {
      h.close();
    }
  });

  it("refuses a hold approved for a different transaction", async () => {
    const h = await harness();
    try {
      const entry = await h.attestations.append({
        surfaceId: "comms",
        action: { id: "a1", kind: "payment", title: "Pay", terms: { transactionId: "txn-other" } },
        decision: "approved",
      });
      const res = await h.post("/payments/hold", hold(refOf(entry)));
      expect(res.status).toBe(403);
      expect(h.calls.placeHold).toBe(0);
    } finally {
      h.close();
    }
  });

  it("refuses a hold whose decision was declined", async () => {
    const h = await harness();
    try {
      const entry = await h.attestations.append({
        surfaceId: "comms",
        action: { id: "a1", kind: "payment", title: "Pay", terms: { transactionId: "txn-1" } },
        decision: "declined",
      });
      const res = await h.post("/payments/hold", hold(refOf(entry)));
      expect(res.status).toBe(403);
      expect(h.calls.placeHold).toBe(0);
    } finally {
      h.close();
    }
  });

  it("places a hold for a recorded approval, and only once", async () => {
    const h = await harness();
    try {
      const entry = await h.attestations.append({
        surfaceId: "comms",
        action: { id: "a1", kind: "payment", title: "Pay", terms: { transactionId: "txn-1" } },
        decision: "approved",
      });
      const first = await h.post("/payments/hold", hold(refOf(entry)));
      expect(first.status).toBe(200);
      expect(h.calls.placeHold).toBe(1);
      const second = await h.post("/payments/hold", hold(refOf(entry)));
      expect(second.status).toBe(403);
      expect(h.calls.placeHold).toBe(1);
    } finally {
      h.close();
    }
  });

  it("applies the spend policy to holds", async () => {
    const h = await harness({ spendAllowed: false });
    try {
      const entry = await h.attestations.append({
        surfaceId: "comms",
        action: { id: "a1", kind: "payment", title: "Pay", terms: { transactionId: "txn-1" } },
        decision: "approved",
      });
      const res = await h.post("/payments/hold", hold(refOf(entry)));
      expect(res.status).toBe(402);
      expect(h.calls.placeHold).toBe(0);
    } finally {
      h.close();
    }
  });

  it("refuses a capture whose reference is not in the approval record", async () => {
    const h = await harness();
    try {
      const res = await h.post("/payments/capture", {
        transactionId: "txn-1",
        railRef: "mock_hold_1",
        attestationRef: "att-1",
      });
      expect(res.status).toBe(403);
      expect(h.calls.captureHold).toBe(0);
    } finally {
      h.close();
    }
  });
});
