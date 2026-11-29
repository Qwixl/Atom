import type { ConsequentialAction, JsonObject } from "./types.js";

/**
 * Append-only record of what the user saw and decided at each action of
 * consequence (D010). UI-layer application of the local-signed-log pattern
 * from the ledger doc.
 *
 * When the shell is connected to an agent backend, the backend owns the
 * record: `remoteAppend` asks it to add the entry, and it decides the sequence
 * number and hash, verifies and signs the chain, and refuses to rewrite
 * history. This class then mirrors what the backend returned. Without a
 * backend the record is local only: hash-chained, unsigned, with an optional
 * persistence hook.
 */
export interface AttestationEntry {
  seq: number;
  timestamp: number;
  surfaceId: string;
  action: ConsequentialAction;
  /** Exactly the terms displayed in shell chrome at decision time. */
  displayedTerms: JsonObject;
  decision: "approved" | "declined";
  /** SHA-256 over (previous hash + this entry's content). Tamper-evident chain. */
  hash: string;
  previousHash: string;
}

const GENESIS_HASH = "0".repeat(64);

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export interface AttestationRecord {
  surfaceId: string;
  action: ConsequentialAction;
  decision: "approved" | "declined";
}

export class AttestationLog {
  private entries: AttestationEntry[] = [];
  private persist?: (entries: readonly AttestationEntry[]) => void;
  private remoteAppend?: (record: AttestationRecord) => Promise<AttestationEntry | null>;
  private reload?: () => Promise<AttestationEntry[]>;

  constructor(options?: {
    persist?: (entries: readonly AttestationEntry[]) => void;
    restore?: AttestationEntry[];
    /**
     * Ask the backend to append the entry. Return null when no backend is
     * configured, and the entry is appended locally instead. If the backend is
     * configured but the call fails, let the error propagate: the decision is
     * then not recorded and the action must not proceed.
     */
    remoteAppend?: (record: AttestationRecord) => Promise<AttestationEntry | null>;
    /** Fetch the backend's whole record, used when the local mirror is behind. */
    reload?: () => Promise<AttestationEntry[]>;
  }) {
    this.persist = options?.persist;
    this.remoteAppend = options?.remoteAppend;
    this.reload = options?.reload;
    if (options?.restore) this.entries = [...options.restore];
  }

  /** Replace the local mirror with the backend's record. */
  adopt(entries: readonly AttestationEntry[]): void {
    this.entries = [...entries];
  }

  async append(record: AttestationRecord): Promise<AttestationEntry> {
    const remote = await this.remoteAppend?.(record);
    if (remote) {
      const inStep =
        remote.seq === this.entries.length &&
        remote.previousHash === (this.entries.at(-1)?.hash ?? GENESIS_HASH);
      if (inStep) {
        this.entries.push(remote);
      } else if (this.reload) {
        // Another device added entries, or the local mirror was stale.
        this.entries = [...(await this.reload())];
      } else {
        this.entries = [remote];
      }
      return remote;
    }
    const previousHash = this.entries.at(-1)?.hash ?? GENESIS_HASH;
    const body = {
      seq: this.entries.length,
      timestamp: Date.now(),
      surfaceId: record.surfaceId,
      action: record.action,
      displayedTerms: record.action.terms,
      decision: record.decision,
    };
    const hash = await sha256Hex(previousHash + JSON.stringify(body));
    const entry: AttestationEntry = { ...body, hash, previousHash };
    this.entries.push(entry);
    this.persist?.(this.entries);
    return entry;
  }

  /** Recompute the chain; returns the seq of the first tampered entry, or null. */
  async verify(): Promise<number | null> {
    let previousHash = GENESIS_HASH;
    for (const entry of this.entries) {
      const { hash, previousHash: claimed, ...body } = entry;
      if (claimed !== previousHash) return entry.seq;
      const expected = await sha256Hex(previousHash + JSON.stringify(body));
      if (expected !== hash) return entry.seq;
      previousHash = hash;
    }
    return null;
  }

  list(): readonly AttestationEntry[] {
    return this.entries;
  }
}
