/**
 * Approval references for consequential writes (D044).
 *
 * A reference is proof that the owner completed a passkey approval for one
 * specific action. The backend issues it after verifying the passkey response
 * (`/custody/approval/verify`), keeps it in memory, and accepts it exactly
 * once, within a short lifetime. A string that merely looks like a reference
 * is never accepted: only references this process issued are.
 *
 * References do not survive a restart. That is deliberate: an approval that
 * cannot be checked is refused, and the owner approves again.
 */

import { randomBytes } from "node:crypto";

const PASSKEY_PREFIX = "passkey:";
const DEV_BYPASS_PREFIX = "dev-bypass:";

/** How long an issued approval may wait before the action that uses it. */
export const APPROVAL_TTL_MS = 5 * 60_000;

export interface IssuedApproval {
  ref: string;
  /** The consequential action's id, as shown to the owner. */
  actionId: string;
  /** Hash of the action's kind, title and terms (`hashConsequentialAction`). */
  actionHash: string;
  issuedAt: number;
  expiresAt: number;
}

const issued = new Map<string, IssuedApproval>();

function prune(now: number): void {
  for (const [ref, approval] of issued) {
    if (approval.expiresAt <= now) issued.delete(ref);
  }
}

/**
 * Record a completed passkey approval and return its reference. Called only by
 * the custody route, after the passkey response has verified against the
 * challenge the server issued for this action.
 */
export function issueApprovalRef(
  input: { actionId: string; actionHash: string },
  now: number = Date.now(),
): string {
  prune(now);
  const ref = `${PASSKEY_PREFIX}${input.actionId}:${randomBytes(16).toString("hex")}`;
  issued.set(ref, {
    ref,
    actionId: input.actionId,
    actionHash: input.actionHash,
    issuedAt: now,
    expiresAt: now + APPROVAL_TTL_MS,
  });
  return ref;
}

/** Whether a reference was issued here and is still usable. Does not use it up. */
export function isValidApprovalRef(
  ref: string | undefined,
  options: { allowDevBypass?: boolean; now?: number } = {},
): ref is string {
  const trimmed = ref?.trim();
  if (!trimmed) return false;
  if (options.allowDevBypass && trimmed.startsWith(DEV_BYPASS_PREFIX)) return true;
  const approval = issued.get(trimmed);
  return approval !== undefined && approval.expiresAt > (options.now ?? Date.now());
}

/**
 * Accept a reference for one action and use it up. Throws when the reference
 * was not issued by this process, has expired, or was already used.
 */
export function requireApprovalRef(
  ref: string | undefined,
  options: { allowDevBypass?: boolean; now?: number } = {},
): string {
  const trimmed = ref?.trim();
  const now = options.now ?? Date.now();
  if (trimmed && options.allowDevBypass && trimmed.startsWith(DEV_BYPASS_PREFIX)) {
    return trimmed;
  }
  const approval = trimmed ? issued.get(trimmed) : undefined;
  if (!trimmed || !approval) {
    throw new Error("approvalRef required — complete passkey approval in shell Settings");
  }
  issued.delete(trimmed);
  if (approval.expiresAt <= now) {
    throw new Error("approvalRef expired — approve the action again");
  }
  return trimmed;
}

/**
 * The development bypass is off unless it is switched on explicitly, and it
 * can never be switched on in production. Set `ATOM_ALLOW_DEV_APPROVAL_BYPASS=1`
 * for local demos that run without a registered passkey.
 */
export function allowDevBypassApproval(): boolean {
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.ATOM_ALLOW_DEV_APPROVAL_BYPASS === "1"
  );
}

/** Test helper: forget every issued approval. */
export function resetApprovalRefsForTests(): void {
  issued.clear();
}
