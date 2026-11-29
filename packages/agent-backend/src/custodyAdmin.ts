import { createHash, randomBytes } from "node:crypto";
import type { Express, Request } from "express";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { AuthenticatorTransportFuture } from "@simplewebauthn/server";
import { hashConsequentialAction } from "@qwixl/connector-custody";
import { issueApprovalRef } from "./approvalRef.js";
import { AttestationError, AttestationStore } from "./attestationStore.js";
import type { ConnectorVault } from "./connectorVault.js";

interface PendingApproval {
  actionHash: string;
  /** The WebAuthn challenge this server issued for the action. */
  challenge: string;
  expiresAt: number;
}

const pendingApprovals = new Map<string, PendingApproval>();

const CEREMONY_TTL_MS = 2 * 60_000;

/**
 * Challenges this server issued for passkey registration and vault unlock,
 * each usable once. A response is verified only against a challenge found
 * here, never against one the client supplies.
 */
const pendingChallenges = new Map<string, { purpose: "register" | "unlock"; expiresAt: number }>();

function rememberChallenge(challenge: string, purpose: "register" | "unlock"): void {
  const now = Date.now();
  for (const [key, value] of pendingChallenges) {
    if (value.expiresAt <= now) pendingChallenges.delete(key);
  }
  pendingChallenges.set(challenge, { purpose, expiresAt: now + CEREMONY_TTL_MS });
}

function takeChallenge(challenge: string | undefined, purpose: "register" | "unlock"): string | null {
  if (!challenge) return null;
  const pending = pendingChallenges.get(challenge);
  pendingChallenges.delete(challenge);
  if (!pending || pending.purpose !== purpose || pending.expiresAt <= Date.now()) return null;
  return challenge;
}

/**
 * The challenge for approving one action is derived from that action's hash
 * and a fresh random value, so the passkey's signature covers the action.
 */
function approvalChallenge(actionHash: string): Uint8Array<ArrayBuffer> {
  const digest = createHash("sha256")
    .update(actionHash)
    .update(":")
    .update(randomBytes(32))
    .digest();
  // Copy into a plain ArrayBuffer-backed array, which is what the WebAuthn library accepts.
  const challenge = new Uint8Array(new ArrayBuffer(digest.length));
  challenge.set(digest);
  return challenge;
}

function readOrigin(req: Request): string {
  // When the deployment knows its own address, use that and ignore what the
  // request claims. Set ATOM_WEBAUTHN_ORIGIN (and ATOM_WEBAUTHN_RP_ID) in production.
  const pinned = process.env.ATOM_WEBAUTHN_ORIGIN?.trim();
  if (pinned) return pinned;
  const origin = req.get("origin")?.trim();
  if (origin) return origin;
  const referer = req.get("referer")?.trim();
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      // fall through
    }
  }
  return "http://localhost:5200";
}

function rpConfig(origin: string): { rpID: string; rpName: string; origin: string } {
  const parsed = new URL(origin);
  const rpID = process.env.ATOM_WEBAUTHN_RP_ID?.trim() || parsed.hostname;
  return {
    rpID,
    rpName: process.env.ATOM_WEBAUTHN_RP_NAME?.trim() || "Atom Agent",
    origin,
  };
}

/**
 * Origins accepted during WebAuthn verify.
 * Capacitor Android may return either `android:apk-key-hash:…` or `android-apk-key-hash:…`.
 * Set `ATOM_WEBAUTHN_EXTRA_ORIGINS` (comma-separated) and/or `ATOM_WEBAUTHN_ANDROID_APK_KEY_HASH`
 * (raw hash only, without prefix).
 */
function expectedOrigins(primary: string): string | string[] {
  const extras = new Set<string>();
  for (const value of (process.env.ATOM_WEBAUTHN_EXTRA_ORIGINS ?? "").split(",")) {
    const trimmed = value.trim();
    if (trimmed) extras.add(trimmed);
  }
  const hash = process.env.ATOM_WEBAUTHN_ANDROID_APK_KEY_HASH?.trim();
  if (hash) {
    const bare = hash.replace(/^(android:apk-key-hash:|android-apk-key-hash:)/, "");
    extras.add(`android:apk-key-hash:${bare}`);
    extras.add(`android-apk-key-hash:${bare}`);
  }
  // If EXTRA_ORIGINS already has one prefix form, accept the other spelling too.
  for (const value of [...extras]) {
    if (value.startsWith("android:apk-key-hash:")) {
      extras.add(`android-apk-key-hash:${value.slice("android:apk-key-hash:".length)}`);
    } else if (value.startsWith("android-apk-key-hash:")) {
      extras.add(`android:apk-key-hash:${value.slice("android-apk-key-hash:".length)}`);
    }
  }
  extras.delete(primary);
  return extras.size > 0 ? [primary, ...extras] : primary;
}

export function registerCustodyAdminRoutes(
  app: Express,
  vault: ConnectorVault,
  attestations: AttestationStore = new AttestationStore(vault),
): void {
  app.get("/custody/status", (_req, res) => {
    res.json({
      vaultReady: true,
      passkeyRegistered: vault.hasPasskey(),
      vaultOnlyCustody: true,
    });
  });

  app.post("/custody/webauthn/registration/options", async (req, res) => {
    try {
      const origin = readOrigin(req);
      const { rpID, rpName } = rpConfig(origin);
      const options = await generateRegistrationOptions({
        rpName,
        rpID,
        userName: "atom-owner",
        userDisplayName: "Atom owner",
        attestationType: "none",
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "required",
        },
      });
      rememberChallenge(options.challenge, "register");
      res.json({ options, origin });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/custody/webauthn/registration/verify", async (req, res) => {
    try {
      const origin = readOrigin(req);
      const { rpID, origin: expectedOrigin } = rpConfig(origin);
      const body = req.body as {
        response?: RegistrationResponseJSON;
        challenge?: string;
      };
      if (!body.response || !body.challenge) {
        res.status(400).json({ error: "response and challenge required" });
        return;
      }
      const registrationChallenge = takeChallenge(body.challenge, "register");
      if (!registrationChallenge) {
        res.status(400).json({ error: "Registration session expired; start again" });
        return;
      }
      const verification = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: registrationChallenge,
        expectedOrigin: expectedOrigins(expectedOrigin),
        expectedRPID: rpID,
        requireUserVerification: true,
      });
      if (!verification.verified || !verification.registrationInfo) {
        res.status(401).json({ error: "Passkey registration failed" });
        return;
      }
      const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
      await vault.saveWebAuthnCredential({
        id: credential.id,
        publicKey: credential.publicKey,
        counter: credential.counter,
        transports: credential.transports,
      });
      res.json({
        verified: true,
        credentialDeviceType,
        credentialBackedUp,
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/custody/approval/options", async (req, res) => {
    try {
      if (!vault.hasPasskey()) {
        res.status(409).json({ error: "Register a passkey before approving consequential actions" });
        return;
      }
      const origin = readOrigin(req);
      const { rpID, origin: expectedOrigin } = rpConfig(origin);
      const body = req.body as {
        action?: {
          id: string;
          kind: string;
          title: string;
          terms: Record<string, string>;
        };
      };
      if (!body.action?.id) {
        res.status(400).json({ error: "action required" });
        return;
      }
      const actionId = body.action.id;
      const actionHash = hashConsequentialAction(body.action);
      const options = await generateAuthenticationOptions({
        rpID,
        challenge: approvalChallenge(actionHash),
        userVerification: "required",
        allowCredentials: vault.listWebAuthnCredentials().map((cred) => ({
          id: cred.id,
          transports: cred.transports as AuthenticatorTransportFuture[] | undefined,
        })),
      });
      pendingApprovals.set(actionId, {
        actionHash,
        challenge: options.challenge,
        expiresAt: Date.now() + CEREMONY_TTL_MS,
      });
      res.json({ options, origin: expectedOrigin, actionId, actionHash });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/custody/unlock/options", async (req, res) => {
    try {
      if (!vault.hasPasskey()) {
        res.status(409).json({ error: "Register a passkey before unlocking local secrets" });
        return;
      }
      const origin = readOrigin(req);
      const { rpID, origin: expectedOrigin } = rpConfig(origin);
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: "required",
        allowCredentials: vault.listWebAuthnCredentials().map((cred) => ({
          id: cred.id,
          transports: cred.transports as AuthenticatorTransportFuture[] | undefined,
        })),
      });
      rememberChallenge(options.challenge, "unlock");
      res.json({ options, origin: expectedOrigin });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/custody/unlock/verify", async (req, res) => {
    try {
      const origin = readOrigin(req);
      const { rpID, origin: expectedOrigin } = rpConfig(origin);
      const body = req.body as {
        response?: AuthenticationResponseJSON;
        challenge?: string;
      };
      if (!body.response || !body.challenge) {
        res.status(400).json({ error: "response and challenge required" });
        return;
      }
      const credential = vault
        .listWebAuthnCredentials()
        .find((item) => item.id === body.response!.id);
      if (!credential) {
        res.status(401).json({ error: "Unknown passkey credential" });
        return;
      }
      const unlockChallenge = takeChallenge(body.challenge, "unlock");
      if (!unlockChallenge) {
        res.status(400).json({ error: "Unlock session expired; start again" });
        return;
      }
      const verification = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: unlockChallenge,
        expectedOrigin: expectedOrigins(expectedOrigin),
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: credential.id,
          publicKey: new Uint8Array(credential.publicKey),
          counter: credential.counter,
          transports: credential.transports as AuthenticatorTransportFuture[] | undefined,
        },
      });
      if (!verification.verified) {
        res.status(401).json({ error: "Passkey verification failed" });
        return;
      }
      await vault.updateWebAuthnCounter(credential.id, verification.authenticationInfo.newCounter);
      res.json({ unlocked: true });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/custody/approval/verify", async (req, res) => {
    try {
      const origin = readOrigin(req);
      const { rpID, origin: expectedOrigin } = rpConfig(origin);
      const body = req.body as {
        actionId?: string;
        actionHash?: string;
        response?: AuthenticationResponseJSON;
        challenge?: string;
      };
      if (!body.actionId || !body.actionHash || !body.response) {
        res.status(400).json({ error: "actionId, actionHash, and response required" });
        return;
      }
      const pending = pendingApprovals.get(body.actionId);
      pendingApprovals.delete(body.actionId);
      if (!pending || pending.expiresAt < Date.now() || pending.actionHash !== body.actionHash) {
        res.status(400).json({ error: "Approval session expired or action mismatch" });
        return;
      }
      const credential = vault
        .listWebAuthnCredentials()
        .find((item) => item.id === body.response!.id);
      if (!credential) {
        res.status(401).json({ error: "Unknown passkey credential" });
        return;
      }
      // Verify against the challenge this server issued for this action. A
      // challenge sent by the client is ignored.
      const verification = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: pending.challenge,
        expectedOrigin: expectedOrigins(expectedOrigin),
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: credential.id,
          publicKey: new Uint8Array(credential.publicKey),
          counter: credential.counter,
          transports: credential.transports as AuthenticatorTransportFuture[] | undefined,
        },
      });
      if (!verification.verified) {
        res.status(401).json({ error: "Passkey verification failed" });
        return;
      }
      await vault.updateWebAuthnCounter(credential.id, verification.authenticationInfo.newCounter);
      res.json({
        approved: true,
        approvalRef: issueApprovalRef({ actionId: body.actionId, actionHash: pending.actionHash }),
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/custody/store/records", (_req, res) => {
    res.json({ records: vault.getOwnerRecords() });
  });

  app.put("/custody/store/records", async (req, res) => {
    const body = req.body as { records?: unknown[] };
    if (!Array.isArray(body.records)) {
      res.status(400).json({ error: "records array required" });
      return;
    }
    await vault.setOwnerRecords(body.records);
    res.json({ ok: true, count: body.records.length });
  });

  app.get("/custody/store/proposals", (_req, res) => {
    res.json({ proposals: vault.getOwnerProposals() });
  });

  app.put("/custody/store/proposals", async (req, res) => {
    const body = req.body as { proposals?: unknown[] };
    if (!Array.isArray(body.proposals)) {
      res.status(400).json({ error: "proposals array required" });
      return;
    }
    await vault.setOwnerProposals(body.proposals);
    res.json({ ok: true, count: body.proposals.length });
  });

  app.get("/custody/store/attestations", (_req, res) => {
    res.json({
      entries: attestations.list(),
      signatures: attestations.signatures(),
      signerDid: attestations.signerDid(),
    });
  });

  // The backend adds the entry to the end of the record and returns it. This
  // is the path current shells use: the record's order is decided here.
  app.post("/custody/store/attestations/append", async (req, res) => {
    const body = req.body as {
      surfaceId?: string;
      action?: { id: string; kind: string; title: string; terms: Record<string, unknown> };
      decision?: "approved" | "declined";
    };
    try {
      const entry = await attestations.append({
        surfaceId: body.surfaceId as string,
        action: body.action as never,
        decision: body.decision as "approved" | "declined",
      });
      res.json({ entry });
    } catch (error) {
      const status = error instanceof AttestationError ? 400 : 500;
      res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Kept for older shells that upload the whole record. It is accepted only
  // when it verifies and extends what is stored; it can no longer replace it.
  app.put("/custody/store/attestations", async (req, res) => {
    const body = req.body as { entries?: unknown[] };
    if (!Array.isArray(body.entries)) {
      res.status(400).json({ error: "entries array required" });
      return;
    }
    const result = await attestations.replaceIfExtension(body.entries);
    if (!result.ok) {
      res.status(409).json({ error: result.reason });
      return;
    }
    res.json({ ok: true, count: result.count });
  });

  app.get("/custody/store/chat-feed", (req, res) => {
    const workspaceId =
      typeof req.query.workspaceId === "string" && req.query.workspaceId.trim()
        ? req.query.workspaceId.trim()
        : "personal";
    res.json({ feed: vault.getChatFeed(workspaceId) });
  });

  app.put("/custody/store/chat-feed", async (req, res) => {
    const body = req.body as { workspaceId?: string; feed?: unknown };
    const workspaceId = body.workspaceId?.trim() || "personal";
    if (!body.feed || typeof body.feed !== "object") {
      res.status(400).json({ error: "feed object required" });
      return;
    }
    await vault.setChatFeed(workspaceId, body.feed);
    res.json({ ok: true, workspaceId });
  });
}
