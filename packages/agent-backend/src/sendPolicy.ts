/**
 * What the general `/send` route may sign and send.
 *
 * `/send` signs whatever body it is given with the owner's identity. Objects
 * that commit the owner (payment holds, confirmations, captures, releases,
 * receipts, reservations, qualification presentations) have their own routes,
 * which require a recorded approval. `/send` therefore refuses those purposes,
 * so it cannot be used to mint a commitment without one.
 */

const COMMITMENT_PREFIXES = ["action:"];

export function isCommitmentPurpose(purpose: string | undefined): boolean {
  const value = purpose?.trim().toLowerCase() ?? "";
  return COMMITMENT_PREFIXES.some((prefix) => value.startsWith(prefix));
}
