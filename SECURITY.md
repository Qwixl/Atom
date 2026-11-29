# Security model (shipped surface)

Production deployments (`atom.qwixl.com`, npm `@qwixl/*`) are treated as production environments. This document describes controls and residual risks.

## Trust boundaries

```text
┌─────────────────────────────────────────────────────────┐
│  Owner-controlled shell (your host)                     │
│  ┌─────────────┐  ┌──────────────┐  ┌─────────────────┐ │
│  │ Catalog +   │  │ Shell chrome │  │ OwnerStore +    │ │
│  │ resolver    │  │ (confirm,    │  │ attestation log │ │
│  │             │  │  data req)   │  │ (local)         │ │
│  └──────┬──────┘  └──────────────┘  └─────────────────┘ │
│         │ cross-origin iframe (sandbox: allow-scripts)  │
│  ┌──────▼──────┐                                         │
│  │ Module      │  no parent DOM / storage access         │
│  │ bundles     │  (separate registry origin in prod)    │
│  └─────────────┘                                         │
└─────────────────────────────────────────────────────────┘
```

## Production shell controls

| Control | Implementation |
|---|---|
| Module isolation | `sandbox="allow-scripts"` only — **no** `allow-same-origin` |
| Cross-origin modules | Registry pinned to `https://atom.registry.qwixl.com` |
| Init bridge | Props via `postMessage` with origin validation — not URL hash |
| CSP + HSTS | `apps/shell/vercel.json` security headers |
| Browser LLM keys | **Disabled** on `import.meta.env.PROD` builds |
| Secrets | Session memory only (`createProductionSecretStore`); legacy `localStorage` credentials purged on startup |
| Connector custody | Encrypted agent vault for connector secrets (e.g. WebCal feed URLs); shell never receives raw feed URLs after save; passkey required for consequential approvals (WebAuthn); owner store + attestations sync to backend when agent connected |
| Registry trust | Integrity required; URL/policy not user-editable in production |
| Curator auto-accept | Default **off** |
| Agent images | `core/image` accepts **https** public URLs only |

## Registry install checks (runtime)

1. Index entry exists and semver matches
2. Not on revocation list
3. Manifest bytes match index `integrity`
4. Owner trust policy (`requireIntegrity` default **true**)
5. Sigstore bundle shape + in-toto subject digest match when `signatureUrl` present (required on production)
6. Bundle bytes match `bundleIntegrity`
7. `syncRevocations()` evicts installed modules when list updates

Optional owner policy (self-hosted / dev Settings only):

| Field | Effect |
|---|---|
| `requireSignature` | Refuse install when manifest has no valid Sigstore bundle |
| `trustedPublishers` | Allowlist of publisher DIDs; manifests from other publishers are rejected |
| `blockedIds` | Owner denylist of module ids (also editable in Settings → Registry) |

Curated-store CI (`pnpm registry:verify`) requires publisher DIDs on the allowlist and a valid `signatureUrl` (digest-anchored Sigstore shape) on every listing; `registry:verify:strict` adds Fulcio/Rekor crypto (`--fulcio`). Precedent: npm `only-allow` publisher allowlists + browser extension store curation.

## Custom agent / SLM posture (M-TS-06)

Self-host and local-SLM owners choose their own model; Atom does not claim token-level filtering of every reply. Hosted fleet may set:

| Env | Effect |
|---|---|
| `ATOM_SAFETY_PREFIX` | Prepended to AG-UI system prompt |
| `ATOM_MODEL_ALLOWLIST` | Comma-separated model ids; rejects turns outside the list |

Shell chrome (catalog composition, consequential approval, D031 quarantine) remains the structural backstop. Full note: `docs/04-security/07-custom-agent-slm-posture.md` (private working tree).

## Module sandbox (web v1)

- iframe `sandbox="allow-scripts"` — opaque origin; cannot read parent `localStorage`
- Init: shell sends `{ type: "init", props }` after `{ type: "ready" }` from module
- Outbound events validated against manifest `events` list
- Modules hosted on registry origin in production (cross-origin from shell)

## Secret storage

| Priority | Backend | Production |
|---|---|---|
| 1 | Host `SecretStore` / `window.__QWIXL_SECRET_STORE__` | Recommended for embedders |
| 2 | Memory (session) | **Default on deployed shell** |
| 3 | localStorage | **Dev only** — never for API keys in production |

LLM connection metadata on production uses `sessionStorage` (tab-scoped); keys stay in memory.

## AG-UI reference server

- Binds `127.0.0.1` by default
- CORS limited to localhost shell/embed origins
- **Not deployed** — do not expose without authentication

## Approval enforcement

Corrected in the November 2026 security release. Earlier versions described approval more strongly than the
backend enforced it; see "What changed" below.

| Control | Implementation |
|---|---|
| Passkey approval of an action | `/custody/approval/options` issues a WebAuthn challenge derived from the action's hash. `/custody/approval/verify` verifies only against that server-held challenge, then issues an approval reference |
| Approval references (`approvalRef`) | Issued by the backend, held in memory, valid for five minutes, accepted once. A string that merely looks like a reference is refused |
| Development bypass | Off unless `ATOM_ALLOW_DEV_APPROVAL_BYPASS=1`, and never available when `NODE_ENV=production` |
| Approval record (attestations) | Kept by the agent backend. The backend appends each entry, verifies the hash chain, refuses any upload that rewrites or shortens stored history, and signs each entry with the agent's identity key |
| Payment and commitment routes | `/payments/hold`, `/payments/capture`, `/transactions/offer`, `/transactions/confirm`, `/actions/reserve` and `/qualify/present` require an `attestationRef` naming an approved entry in the stored record, for the same transaction where the approved terms name one, used once for each purpose |
| Spend policy | Applied to `/payments/hold` as well as `/transactions/offer` |
| Counterparty messages | A confirmation, capture, release or receipt for a transaction is accepted only from that transaction's counterpart, and a confirmation must state the counterpart's own role |
| `/send` | Refuses `action:*` purposes; those are sent only by their own routes |
| External tools (MCP) | An empty allowlist allows no tools. List `"*"` to allow every tool on a server |
| External AG-UI "brain" | The shell sends a backend token only to the owner's own agent backend, never to an external endpoint |
| Passkey origin | Set `ATOM_WEBAUTHN_ORIGIN` and `ATOM_WEBAUTHN_RP_ID` in production so the origin is not taken from the request |

### What changed

Before this release:

- any string beginning `passkey:` was accepted as an approval reference, and `dev-bypass:` was accepted in any
  build that was not production;
- passkey responses were verified against a challenge supplied by the client;
- payment, transaction, reserve and qualify routes accepted any non-empty `attestationRef`;
- the approval record was kept by the browser and replaced wholesale on upload, unsigned;
- a payment could be captured on a confirmation from a party other than the payee, and a peer could send a
  "payer" confirmation in the owner's place;
- an MCP server added with an empty allowlist exposed every tool;
- the shell could send a backend token to an external AG-UI endpoint.

Upgrade the agent backend and the shell together: the backend now refuses payment references that are not in its
own approval record, and only the updated shell records approvals there.

### Known limits

These are how Atom is built. They are stated here so that nobody relies on a stronger property than exists.

| Limit | Detail |
|---|---|
| Message keys live on the agent backend | The agent's identity key, MLS session state and received messages are held by the backend process, on disk, unencrypted. "End-to-end" means between agent backends, not between people's devices. Whoever operates a backend can read that owner's messages. Self-host if that matters to you |
| Approved terms are only partly bound | A route checks that an approval exists, was given, and is for the same transaction. It does not yet compare every approved term (for example the amount) with the request |
| Approval state is in memory | Outstanding approval references are cancelled by a restart. Which approval-record entries have been used is also forgotten on restart |
| Record signatures use a key on the same server | They show the record was not altered by someone without that key. They are not proof against the server's operator |
| Coordination routes | Scheduling, RSVP, lists, location sharing and similar routes act on the owner's direct action in the shell and need a valid session, but no separate approval |
| Session scope is broad | The `owner:runtime` session scope opens most backend routes |
| Per-contact disclosure ticks | Saved with a contact but not consulted when data is disclosed. The shell labels them as a note |
| Disclosure after approval | Once the owner approves giving guarded records to their model, nothing on the backend limits what the model then sends to a peer |
| Push notifications | Notification title and body pass through the push provider |
| Encryption library | Session encryption uses `ts-mls`, which states that it has had no formal security audit |

## Residual risks

| Risk | Mitigation path |
|---|---|
| Sigstore browser install check | Digest + DSSE statement match; full Rekor/x509 at registry ingress (`atom-registry verify --signatures`, enforced in CI/deploy) |
| Public registry CORS `*` | Client trust policy; optional origin allowlist for private registries |
| Agent prompt injection | Composition validation + catalog-only resolution; user confirms consequential actions |
| XSS in shell bundle | CSP, dependency audit, no `dangerouslySetInnerHTML` |
| Hosted signup / fleet abuse | M21.2 rate limits + `/provision` lockdown on control plane |
| Plain HTTP or localhost agent URLs in production | M21.3 fleet HTTPS invariants; shell `productionGuard.ts` blocks localhost fetches |
| Admin bearer token in browser | High blast radius if XSS/phishing; M21.4 documents rotation/proxy path |
| Public open rooms | Intentional exposure; M21.5 defaults new rooms to `invite` |
| Untrusted AG-UI backends | M21.6 production warn/block for non-HTTPS endpoints |

## Admin bearer token (hosted agents)

Each hosted agent receives a bearer token at signup. It is equivalent to **root access on that owner's agent** (inbox, MLS, connectors, export, business data).

| Threat | Control today | Planned (M21.4) |
|---|---|---|
| XSS on shell origin | CSP, no `dangerouslySetInnerHTML`, dependency review | Periodic audit (M21.9) |
| Phishing ("paste your token") | User-facing copy avoids exposing token after setup | — |
| Token in browser storage | Encrypted vault after passkey setup; session-scoped LLM metadata only | Optional control-plane proxy with httpOnly session |
| Leaked signup JSON | Same-origin only; XSS is the main path | Rate limits on signup (M21.2) |
| Chat / connector blast radius | Short-lived session bearers (`owner:runtime`, `chat:agui`, `connector:read`); hosted connect returns `sessionToken` only — root admin stays in control-plane secrets | Optional httpOnly BFF if still required |

**Operator rule:** treat `ATOM_ADMIN_TOKEN` and signup responses like production root credentials. Rotate on compromise via re-provision or export→self-host.

## Hosted control plane (local stub)

This repo’s `apps/control-plane` is a **local stub** for `pnpm dev:hosting` only. It does not orchestrate remote agent fleets. Operators who run their own hosting stack should keep provision secrets and fleet tooling outside this Apache-2.0 tree.

| Env (local stub) | Purpose |
|---|---|
| `HOSTED_STUB_AGENT_URL` / `HOSTED_STUB_AGENT_TOKEN` | Stub agent credentials returned by `/signup` |
| `ATOM_PROVISION_SECRET` | When set, privileged routes require `Authorization: Bearer` |
| `ATOM_SHELL_ORIGINS` | CORS allowlist for shell origins |

Rate limits (M21.2): `/signup` 5 per 15 min per IP; `/handles/check` 30 per min per IP.

## Registry publisher hygiene (M21.7)

- Sigstore signing keys and npm publish tokens live in CI secrets only — never in the repo.
- Run `pnpm registry:verify --require-integrity --signatures` before registry deploy.
- Compromise of publisher keys is the supply-chain threat integrity hashes cannot fix alone.

## Hardening queue (M21)

Public operational priority: shell production guards → control-plane rate limits → room admission defaults.

## Reporting

Security issues: [GitHub security advisories](https://github.com/Qwixl/Atom/security/advisories) on `Qwixl/Atom`.

**Abuse / LE contact (curated store & hosted fleet):**

| Channel | Use |
|---|---|
| Settings → Registry / Messages → **Report** | Queued control-plane intake (`/module-abuse-report`, `/comms-abuse-report`) |
| Email | `abuse@qwixl.dev` (same as AUP) |
| GitHub | Security advisories for vulnerability reports |

**SLA (curated reference registry / managed hosting):** `csam` and malware/phishing → same-day triage goal; illegal-content / scam → within a few business days; spam/other → best-effort queue. Federated third-party indexes remain owner-controlled — Atom cannot globally revoke them (Q23). Law-enforcement requests against hosted agents: metadata + suspend history only (no MLS plaintext).

**Module / registry abuse (M-TS-04):** owners can **Report** a catalog listing from Settings → Registry. Control plane logs `POST /module-abuse-report`. Operators follow `docs/04-security/06-registry-revocation-runbook.md` (update `revocations.json`, redeploy; shells evict via `syncRevocations()`).

**Comms / contact abuse (M-TS-08):** Messages → Contact → **Report** (or room member menu). Control plane logs `POST /comms-abuse-report` (metadata only — no MLS plaintext). Block/Mute already enforced on agent backends. Operators follow `docs/04-security/08-comms-abuse-runbook.md`; hosted peers may escalate to suspend.

**Module ratings (M-TS-11):** Settings → Registry stars from `ratings.json`; `POST /module-feedback` queues curator updates — see `docs/04-security/09-module-ratings-feedback-runbook.md`.

**Sigstore (M-TS-03):** CI `pnpm registry:verify` requires `signatureUrl` on every curated listing (digest-anchored DSSE via `atom-registry sign` / `pnpm registry:sign-all`). Fulcio/Rekor keyless signing: `atom-registry sign --fulcio` (OIDC / `SIGSTORE_ID_TOKEN` / GitHub Actions `id-token`) and weekly smoke `.github/workflows/registry-fulcio-smoke.yml`. `registry:verify:strict` / `--fulcio` verify crypto when bundles are Fulcio-signed.

## References

- [SECRET-STORE.md](./documents/ops/SECRET-STORE.md)
- [API-v1.md](./documents/reference/API-v1.md)
