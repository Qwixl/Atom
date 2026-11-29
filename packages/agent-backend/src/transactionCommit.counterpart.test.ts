import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createActionConfirm, createActionRelease } from "@qwixl/a2a-transport";
import { generateAgentKeyPair, type AgentKeyPair } from "@qwixl/protocol";
import { createMockPaymentRail } from "./payment/mockRail.js";
import { TransactionCommitStore } from "./transactionCommitStore.js";
import type { MlsSessionStore } from "./mlsSessions.js";

async function payerWithHold(options: { peerDid?: string } = {}) {
  const payer = await generateAgentKeyPair();
  const payee = await generateAgentKeyPair();
  const stranger = await generateAgentKeyPair();
  const calls = { capture: 0, release: 0 };
  const rail = createMockPaymentRail();
  const capture = rail.captureHold.bind(rail);
  const release = rail.releaseHold.bind(rail);
  rail.captureHold = async (input) => {
    calls.capture += 1;
    return capture(input);
  };
  rail.releaseHold = async (input) => {
    calls.release += 1;
    return release(input);
  };
  const dir = await mkdtemp(path.join(tmpdir(), "atom-txn-counterpart-"));
  const store = new TransactionCommitStore(
    { localDid: payer.did, identity: payer, mlsStore: {} as MlsSessionStore, resolveRail: () => rail },
    path.join(dir, "transactions.json"),
  );
  // No network in this test: objects that would go to the peer are dropped.
  (store as unknown as { deliverObject: () => Promise<void> }).deliverObject = async () => undefined;
  const record = await store.offerHold({
    transactionId: "txn-1",
    peerUrl: "http://127.0.0.1:1/unused",
    peerDid: "peerDid" in options ? options.peerDid : payee.did,
    attestationRef: "attestation:0:0123456789abcdef",
    paymentMethodId: "pm_mock",
    amount: { amountMinor: 1200, currency: "GBP" },
  });
  return { store, payer, payee, stranger, calls, record };
}

function confirmFrom(identity: AgentKeyPair, role: "payer" | "payee", holdObjectId: string) {
  return createActionConfirm({
    identity,
    payload: {
      transactionId: "txn-1",
      holdObjectId,
      role,
      attestationRef: "attestation:0:fedcba9876543210",
      amount: { amountMinor: 1200, currency: "GBP" },
    },
  });
}

describe("transaction commit: only the counterpart can move a transaction", () => {
  it("captures when the payee confirms an approved hold", async () => {
    const { store, payee, calls, record } = await payerWithHold();
    const result = await store.handleInboxObject(await confirmFrom(payee, "payee", record.holdObjectId));
    expect(result?.phase).toBe("captured");
    expect(calls.capture).toBe(1);
  });

  it("ignores a payee confirmation from someone who is not the counterpart", async () => {
    const { store, stranger, calls, record } = await payerWithHold();
    await expect(
      store.handleInboxObject(await confirmFrom(stranger, "payee", record.holdObjectId)),
    ).rejects.toThrow(/counterpart/);
    expect(calls.capture).toBe(0);
    expect(store.get("txn-1")?.phase).toBe("awaiting_payee_confirm");
  });

  it("rejects a counterpart confirmation that claims the local owner's role", async () => {
    const { store, payee, calls, record } = await payerWithHold();
    await expect(
      store.handleInboxObject(await confirmFrom(payee, "payer", record.holdObjectId)),
    ).rejects.toThrow(/claims role payer/);
    expect(calls.capture).toBe(0);
    // The owner's own confirmation is still the one on record.
    expect(store.get("txn-1")?.payerConfirm?.issuerDid).not.toBe(payee.did);
  });

  it("does not release a hold for a stranger", async () => {
    const { store, stranger, calls, record } = await payerWithHold();
    const release = await createActionRelease({
      identity: stranger,
      payload: { transactionId: "txn-1", railRef: record.railRef, reason: "declined" },
    });
    await store.handleInboxObject(release);
    expect(calls.release).toBe(0);
    expect(store.get("txn-1")?.phase).toBe("awaiting_payee_confirm");
  });

  it("binds a transaction offered without a counterpart DID to the first party that confirms", async () => {
    const { store, payee, stranger, calls, record } = await payerWithHold({ peerDid: undefined });
    const captured = await store.handleInboxObject(await confirmFrom(payee, "payee", record.holdObjectId));
    expect(captured?.phase).toBe("captured");
    expect(calls.capture).toBe(1);
    expect(store.get("txn-1")?.peerDid).toBe(payee.did);
    await expect(
      store.handleInboxObject(await confirmFrom(stranger, "payee", record.holdObjectId)),
    ).rejects.toThrow(/counterpart/);
  });
});
