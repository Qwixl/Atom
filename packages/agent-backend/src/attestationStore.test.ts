import { describe, expect, it } from "vitest";
import { generateAgentKeyPair, base64ToBytes, verifyBytes } from "@qwixl/protocol";
import {
  AttestationStore,
  attestationEntryHash,
  extendsStoredChain,
  gateAttestation,
  verifyAttestationChain,
  type StoredAttestation,
} from "./attestationStore.js";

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

const payment = (transactionId: string) => ({
  id: `act-${transactionId}`,
  kind: "payment",
  title: "Pay",
  terms: { transactionId, amount: "12.00 GBP" },
});

const refOf = (entry: StoredAttestation) => `attestation:${entry.seq}:${entry.hash.slice(0, 16)}`;

function fakeResponse() {
  const out: { status?: number; body?: unknown } = {};
  return {
    out,
    res: {
      status(code: number) {
        out.status = code;
        return { json: (body: unknown) => (out.body = body) };
      },
    },
  };
}

describe("AttestationStore", () => {
  it("appends entries that form a verifying chain", async () => {
    const store = new AttestationStore(memoryVault());
    const first = await store.append({ surfaceId: "comms", action: payment("t1"), decision: "approved" });
    const second = await store.append({ surfaceId: "comms", action: payment("t2"), decision: "declined" });
    expect(first.seq).toBe(0);
    expect(second.seq).toBe(1);
    expect(second.previousHash).toBe(first.hash);
    expect(verifyAttestationChain(store.list())).toBeNull();
  });

  it("computes the same hash as the shell's log", async () => {
    const store = new AttestationStore(memoryVault());
    const entry = await store.append({ surfaceId: "comms", action: payment("t1"), decision: "approved" });
    const { hash, previousHash, ...body } = entry;
    expect(attestationEntryHash(previousHash, body)).toBe(hash);
    expect(Object.keys(body)).toEqual(["seq", "timestamp", "surfaceId", "action", "displayedTerms", "decision"]);
  });

  it("keeps concurrent appends in one chain", async () => {
    const store = new AttestationStore(memoryVault());
    await Promise.all(
      ["a", "b", "c", "d"].map((id) =>
        store.append({ surfaceId: "comms", action: payment(id), decision: "approved" }),
      ),
    );
    expect(store.list().map((entry) => entry.seq)).toEqual([0, 1, 2, 3]);
    expect(verifyAttestationChain(store.list())).toBeNull();
  });

  it("signs each entry with the agent identity", async () => {
    const identity = await generateAgentKeyPair();
    const store = new AttestationStore(memoryVault(), identity);
    const entry = await store.append({ surfaceId: "comms", action: payment("t1"), decision: "approved" });
    const [signature] = store.signatures();
    expect(store.signerDid()).toBe(identity.did);
    const message = new TextEncoder().encode(`atom-attestation:v1:${entry.seq}:${entry.hash}`);
    expect(await verifyBytes(identity.publicKey, message, base64ToBytes(signature!))).toBe(true);
  });

  it("detects a changed entry", async () => {
    const store = new AttestationStore(memoryVault());
    await store.append({ surfaceId: "comms", action: payment("t1"), decision: "declined" });
    await store.append({ surfaceId: "comms", action: payment("t2"), decision: "approved" });
    const tampered = structuredClone(store.list());
    tampered[0]!.decision = "approved";
    expect(verifyAttestationChain(tampered)).toBe(0);
  });

  it("refuses an upload that rewrites or shortens stored history", async () => {
    const vault = memoryVault();
    const store = new AttestationStore(vault);
    await store.append({ surfaceId: "comms", action: payment("t1"), decision: "declined" });
    await store.append({ surfaceId: "comms", action: payment("t2"), decision: "approved" });
    const stored = store.list();

    // A different, internally valid chain: this used to replace the record.
    const other = new AttestationStore(memoryVault());
    await other.append({ surfaceId: "comms", action: payment("t9"), decision: "approved" });
    expect((await store.replaceIfExtension(other.list())).ok).toBe(false);

    // A shorter prefix of the real chain.
    expect((await store.replaceIfExtension(stored.slice(0, 1))).ok).toBe(false);
    // An empty upload.
    expect((await store.replaceIfExtension([])).ok).toBe(false);
    // A chain that does not verify.
    const tampered = structuredClone(stored);
    tampered[0]!.decision = "approved";
    expect((await store.replaceIfExtension(tampered)).ok).toBe(false);

    expect(store.list()).toEqual(stored);
  });

  it("accepts an upload that only adds to the end", async () => {
    const vault = memoryVault();
    const store = new AttestationStore(vault);
    const first = await store.append({ surfaceId: "comms", action: payment("t1"), decision: "approved" });
    const body = {
      seq: 1,
      timestamp: 5,
      surfaceId: "comms",
      action: payment("t2"),
      displayedTerms: payment("t2").terms,
      decision: "approved" as const,
    };
    const next: StoredAttestation = {
      ...body,
      hash: attestationEntryHash(first.hash, body),
      previousHash: first.hash,
    };
    expect(extendsStoredChain(store.list(), [first, next])).toBe(true);
    expect(await store.replaceIfExtension([first, next])).toEqual({ ok: true, count: 2 });
    expect(store.list()).toHaveLength(2);
  });

  describe("require", () => {
    async function seeded() {
      const store = new AttestationStore(memoryVault());
      const approved = await store.append({ surfaceId: "comms", action: payment("t1"), decision: "approved" });
      const declined = await store.append({ surfaceId: "comms", action: payment("t2"), decision: "declined" });
      return { store, approved, declined };
    }

    it("accepts a recorded approval once for each use", async () => {
      const { store, approved } = await seeded();
      expect(store.require(refOf(approved), { use: "payment-hold", transactionId: "t1" })).toEqual(approved);
      expect(() => store.require(refOf(approved), { use: "payment-hold", transactionId: "t1" })).toThrow(
        /already used/,
      );
      // The same approval may still cover the later capture of that transaction.
      expect(store.require(refOf(approved), { use: "payment-capture", transactionId: "t1" })).toEqual(approved);
    });

    it("rejects references that are not in the record", async () => {
      const { store } = await seeded();
      expect(() => store.require("attestation:7:0123456789abcdef", { use: "payment-hold" })).toThrow(
        /not a recorded approval/,
      );
      expect(() => store.require("attestation:0:0000000000000000", { use: "payment-hold" })).toThrow(
        /not a recorded approval/,
      );
      expect(() => store.require("anything-non-empty", { use: "payment-hold" })).toThrow(
        /not a recorded approval/,
      );
      expect(() => store.require(undefined, { use: "payment-hold" })).toThrow(/required/);
    });

    it("rejects a declined decision", async () => {
      const { store, declined } = await seeded();
      expect(() => store.require(refOf(declined), { use: "payment-hold" })).toThrow(/declined/);
    });

    it("rejects an approval given for a different transaction", async () => {
      const { store, approved } = await seeded();
      expect(() => store.require(refOf(approved), { use: "payment-hold", transactionId: "t-other" })).toThrow(
        /different transaction/,
      );
    });

    it("accepts a demo reference only when the development bypass is on", async () => {
      const { store } = await seeded();
      expect(store.require("demo-uuid", { use: "payment-hold", allowDevBypass: true })).toBeNull();
      expect(() =>
        store.require("attestation:9:ffffffffffffffff", { use: "payment-hold", allowDevBypass: true }),
      ).toThrow(/not a recorded approval/);
    });
  });

  it("gateAttestation answers 403 and blocks when the reference fails", async () => {
    const store = new AttestationStore(memoryVault());
    const { out, res } = fakeResponse();
    expect(gateAttestation(store, res, "made-up", { use: "payment-hold" })).toBe(false);
    expect(out.status).toBe(403);
  });
});
