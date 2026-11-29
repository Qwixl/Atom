import { describe, expect, it } from "vitest";
import { AttestationLog, type AttestationEntry } from "./attestation.js";
import type { ConsequentialAction } from "./types.js";

const action = (id: string): ConsequentialAction => ({
  id,
  kind: "payment",
  title: "Pay",
  terms: { transactionId: id },
});

describe("AttestationLog", () => {
  it("keeps a verifying local chain when there is no backend", async () => {
    const saved: number[] = [];
    const log = new AttestationLog({ persist: (entries) => saved.push(entries.length) });
    await log.append({ surfaceId: "s", action: action("a"), decision: "approved" });
    await log.append({ surfaceId: "s", action: action("b"), decision: "declined" });
    expect(log.list().map((entry) => entry.seq)).toEqual([0, 1]);
    expect(await log.verify()).toBeNull();
    expect(saved).toEqual([1, 2]);
  });

  it("falls back to the local chain when the backend hook returns null", async () => {
    const log = new AttestationLog({ remoteAppend: async () => null });
    const entry = await log.append({ surfaceId: "s", action: action("a"), decision: "approved" });
    expect(entry.seq).toBe(0);
    expect(log.list()).toHaveLength(1);
  });

  it("uses the backend's entry and mirrors it, without writing locally", async () => {
    // A stand-in backend that owns the chain.
    const backend = new AttestationLog();
    const saved: number[] = [];
    const log = new AttestationLog({
      remoteAppend: (record) => backend.append(record),
      persist: (entries) => saved.push(entries.length),
    });
    const first = await log.append({ surfaceId: "s", action: action("a"), decision: "approved" });
    const second = await log.append({ surfaceId: "s", action: action("b"), decision: "approved" });
    expect(log.list()).toEqual([first, second]);
    expect(log.list()).toEqual(backend.list());
    expect(await log.verify()).toBeNull();
    expect(saved).toEqual([]);
  });

  it("reloads the backend's record when another device has added entries", async () => {
    const backend = new AttestationLog();
    await backend.append({ surfaceId: "other-device", action: action("x"), decision: "approved" });
    const log = new AttestationLog({
      remoteAppend: (record) => backend.append(record),
      reload: async () => [...backend.list()] as AttestationEntry[],
    });
    const entry = await log.append({ surfaceId: "s", action: action("a"), decision: "approved" });
    expect(entry.seq).toBe(1);
    expect(log.list()).toEqual(backend.list());
    expect(await log.verify()).toBeNull();
  });

  it("does not record a decision locally when the backend refuses it", async () => {
    const log = new AttestationLog({
      remoteAppend: async () => {
        throw new Error("backend unavailable");
      },
    });
    await expect(
      log.append({ surfaceId: "s", action: action("a"), decision: "approved" }),
    ).rejects.toThrow(/backend unavailable/);
    expect(log.list()).toHaveLength(0);
  });
});
