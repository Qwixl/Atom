/**
 * The backend's copy of the owner's approval record (D010).
 *
 * The record is a hash chain: each entry's hash covers the previous entry's
 * hash and its own content. Until this module existed the browser kept the
 * chain and uploaded it whole, and the backend replaced its copy without
 * looking. Now the backend:
 *
 * - appends entries itself (`append`), computing the sequence number, time and
 *   hash, so the chain's order and content are decided in one place;
 * - accepts an uploaded chain only if it verifies and extends what is already
 *   stored (`replaceIfExtension`), so history cannot be rewritten;
 * - signs each entry it accepts with the agent's identity key, so an exported
 *   record can be checked against the agent's `did:key`;
 * - checks an `attestation:<seq>:<hash prefix>` reference against the stored
 *   chain before a consequential action runs (`require`).
 *
 * What this does not do: the signing key lives on the same server as the
 * record, so the signatures show the record was not altered by someone without
 * that key. They are not proof against whoever operates the server.
 */

import { createHash } from "node:crypto";
import { bytesToBase64, signBytes } from "@qwixl/protocol";
import type { AgentKeyPair } from "@qwixl/protocol";
import { allowDevBypassApproval } from "./approvalRef.js";
import type { ConnectorVault } from "./connectorVault.js";

export interface AttestationAction {
  id: string;
  kind: string;
  title: string;
  terms: Record<string, unknown>;
  [key: string]: unknown;
}

export interface StoredAttestation {
  seq: number;
  timestamp: number;
  surfaceId: string;
  action: AttestationAction;
  displayedTerms: Record<string, unknown>;
  decision: "approved" | "declined";
  hash: string;
  previousHash: string;
}

export class AttestationError extends Error {}

const GENESIS_HASH = "0".repeat(64);
const REF_PATTERN = /^attestation:(\d+):([0-9a-f]{16})$/;

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** The hash of one entry, computed exactly as `@qwixl/shell-core` computes it. */
export function attestationEntryHash(
  previousHash: string,
  body: Omit<StoredAttestation, "hash" | "previousHash">,
): string {
  return sha256Hex(previousHash + JSON.stringify(body));
}

function isEntryShape(value: unknown): value is StoredAttestation {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  const action = entry.action as Record<string, unknown> | undefined;
  return (
    typeof entry.seq === "number" &&
    typeof entry.timestamp === "number" &&
    typeof entry.surfaceId === "string" &&
    !!action &&
    typeof action === "object" &&
    typeof action.id === "string" &&
    (entry.decision === "approved" || entry.decision === "declined") &&
    typeof entry.hash === "string" &&
    typeof entry.previousHash === "string"
  );
}

/**
 * Recompute a chain. Returns null when every entry is well formed, numbered in
 * order and correctly linked; otherwise the index of the first bad entry.
 */
export function verifyAttestationChain(entries: readonly unknown[]): number | null {
  let previousHash = GENESIS_HASH;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isEntryShape(entry) || entry.seq !== index) return index;
    const { hash, previousHash: claimed, ...body } = entry;
    if (claimed !== previousHash) return index;
    if (attestationEntryHash(previousHash, body) !== hash) return index;
    previousHash = hash;
  }
  return null;
}

/** Whether `incoming` keeps every stored entry unchanged and only adds to the end. */
export function extendsStoredChain(
  stored: readonly StoredAttestation[],
  incoming: readonly StoredAttestation[],
): boolean {
  if (incoming.length < stored.length) return false;
  return stored.every((entry, index) => incoming[index]?.hash === entry.hash);
}

function signedMessage(entry: StoredAttestation): Uint8Array {
  return new TextEncoder().encode(`atom-attestation:v1:${entry.seq}:${entry.hash}`);
}

export interface RequireAttestationOptions {
  /** What the reference is being used for, e.g. "payment-hold". One use each. */
  use: string;
  /** When the approved terms name a transaction, it must be this one. */
  transactionId?: string;
  /** Accept development references (demo mode only; never in production). */
  allowDevBypass?: boolean;
}

export class AttestationStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly used = new Set<string>();

  constructor(
    private readonly vault: Pick<
      ConnectorVault,
      "getAttestations" | "setAttestations" | "getAttestationSignatures"
    >,
    private readonly identity?: AgentKeyPair,
  ) {}

  list(): StoredAttestation[] {
    return this.vault.getAttestations<StoredAttestation>();
  }

  /** Base64 Ed25519 signatures by the agent identity, one per entry (null if unsigned). */
  signatures(): (string | null)[] {
    const stored = this.vault.getAttestationSignatures();
    return this.list().map((_entry, index) => stored[index] ?? null);
  }

  signerDid(): string | null {
    return this.identity?.did ?? null;
  }

  private async sign(entry: StoredAttestation): Promise<string | null> {
    if (!this.identity) return null;
    return bytesToBase64(await signBytes(this.identity.privateKey, signedMessage(entry)));
  }

  private serialise<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Add one decision to the end of the chain and return the stored entry. */
  append(record: {
    surfaceId: string;
    action: AttestationAction;
    decision: "approved" | "declined";
  }): Promise<StoredAttestation> {
    return this.serialise(async () => {
      if (
        typeof record.surfaceId !== "string" ||
        !record.action ||
        typeof record.action.id !== "string" ||
        (record.decision !== "approved" && record.decision !== "declined")
      ) {
        throw new AttestationError("surfaceId, action and decision required");
      }
      const entries = this.list();
      const previousHash = entries.at(-1)?.hash ?? GENESIS_HASH;
      const body = {
        seq: entries.length,
        timestamp: Date.now(),
        surfaceId: record.surfaceId,
        action: record.action,
        displayedTerms: (record.action.terms ?? {}) as Record<string, unknown>,
        decision: record.decision,
      };
      const entry: StoredAttestation = {
        ...body,
        hash: attestationEntryHash(previousHash, body),
        previousHash,
      };
      const signatures = [...this.signatures(), await this.sign(entry)];
      await this.vault.setAttestations([...entries, entry], signatures);
      return entry;
    });
  }

  /**
   * Accept an uploaded chain from an older shell, but only when it verifies
   * and extends the stored chain. A shorter or different chain is refused.
   */
  replaceIfExtension(
    incoming: readonly unknown[],
  ): Promise<{ ok: true; count: number } | { ok: false; reason: string }> {
    return this.serialise(async () => {
      const bad = verifyAttestationChain(incoming);
      if (bad !== null) {
        return { ok: false as const, reason: `Attestation chain does not verify at entry ${bad}` };
      }
      const chain = incoming as StoredAttestation[];
      const stored = this.list();
      if (!extendsStoredChain(stored, chain)) {
        return {
          ok: false as const,
          reason: "Attestation chain does not extend the stored record; history is append-only",
        };
      }
      const signatures = this.signatures();
      for (const entry of chain.slice(stored.length)) {
        signatures[entry.seq] = await this.sign(entry);
      }
      await this.vault.setAttestations([...chain], signatures);
      return { ok: true as const, count: chain.length };
    });
  }

  /**
   * Check a reference before a consequential action. It must name an entry in
   * the stored chain whose decision was "approved", match the transaction when
   * the approved terms name one, and not have been used for this purpose before.
   * Returns the entry, or null for an accepted development reference.
   */
  require(ref: string | undefined, options: RequireAttestationOptions): StoredAttestation | null {
    const trimmed = ref?.trim();
    if (!trimmed) throw new AttestationError("attestationRef required");
    const match = REF_PATTERN.exec(trimmed);
    if (!match) {
      // Demo shells mint references that are not in any chain. They are
      // accepted only when the development bypass is switched on.
      if (options.allowDevBypass && !trimmed.startsWith("attestation:")) return null;
      throw new AttestationError("attestationRef is not a recorded approval");
    }
    const [, seq, hashPrefix] = match;
    const entry = this.list()[Number(seq)];
    if (!entry || !hashPrefix || !entry.hash.startsWith(hashPrefix)) {
      throw new AttestationError("attestationRef is not a recorded approval");
    }
    if (entry.decision !== "approved") {
      throw new AttestationError("attestationRef names a declined decision");
    }
    const approvedTransaction = entry.action.terms?.transactionId;
    if (
      options.transactionId &&
      typeof approvedTransaction === "string" &&
      approvedTransaction !== options.transactionId
    ) {
      throw new AttestationError("attestationRef was approved for a different transaction");
    }
    const useKey = `${entry.hash}|${options.use}`;
    if (this.used.has(useKey)) {
      throw new AttestationError("attestationRef was already used for this action");
    }
    this.used.add(useKey);
    return entry;
  }
}

/**
 * Route helper: check a reference before a consequential action. On failure it
 * answers 403 and returns false. A null store means the caller has explicitly
 * chosen not to check (unit tests of a single route); the server always passes
 * a real store.
 */
export function gateAttestation(
  store: AttestationStore | null,
  res: { status(code: number): { json(body: unknown): unknown } },
  ref: string | undefined,
  options: Omit<RequireAttestationOptions, "allowDevBypass">,
): boolean {
  if (!store) return true;
  try {
    store.require(ref, { ...options, allowDevBypass: allowDevBypassApproval() });
    return true;
  } catch (error) {
    res.status(403).json({ error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
