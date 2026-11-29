---
"@qwixl/agent-backend": minor
"@qwixl/shell-core": minor
"@qwixl/mcp-client": minor
---

Security: enforce approvals on the backend.

- Approval references are issued by the backend after a verified passkey response, stored, single-use and short-lived; passkey challenges are server-held and bound to the action. The development bypass needs `ATOM_ALLOW_DEV_APPROVAL_BYPASS=1` and is never available in production.
- The backend owns the approval record: it appends entries (`POST /custody/store/attestations/append`), verifies the chain, refuses rewrites and signs entries. Payment, transaction, reserve and qualify routes require a reference to an approved entry in that record. `/payments/hold` applies the spend policy.
- Transaction confirmations, captures, releases and receipts are accepted only from the counterpart. `/send` refuses `action:*` purposes.
- `AttestationLog` gains `remoteAppend`, `reload` and `adopt`; with a backend it mirrors the backend's record.
- **Behaviour change:** an empty MCP tool allowlist now allows no tools; list `"*"` to allow all.

Upgrade the backend and the shell together. See SECURITY.md, "Approval enforcement".
