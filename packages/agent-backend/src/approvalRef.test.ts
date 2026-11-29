import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPROVAL_TTL_MS,
  allowDevBypassApproval,
  isValidApprovalRef,
  issueApprovalRef,
  requireApprovalRef,
  resetApprovalRefsForTests,
} from "./approvalRef.js";

describe("approvalRef", () => {
  const env = { ...process.env };

  beforeEach(() => {
    resetApprovalRefsForTests();
  });

  afterEach(() => {
    process.env.NODE_ENV = env.NODE_ENV;
    if (env.ATOM_ALLOW_DEV_APPROVAL_BYPASS === undefined) {
      delete process.env.ATOM_ALLOW_DEV_APPROVAL_BYPASS;
    } else {
      process.env.ATOM_ALLOW_DEV_APPROVAL_BYPASS = env.ATOM_ALLOW_DEV_APPROVAL_BYPASS;
    }
  });

  it("rejects a reference that only looks right", () => {
    // Before this fix, any "passkey:" string longer than 16 characters passed.
    expect(isValidApprovalRef("passkey:action-1:deadbeefdeadbeef")).toBe(false);
    expect(() => requireApprovalRef("passkey:action-1:deadbeefdeadbeef")).toThrow(
      /approvalRef required/,
    );
  });

  it("accepts a reference this process issued, once", () => {
    const ref = issueApprovalRef({ actionId: "action-1", actionHash: "h1" });
    expect(ref.startsWith("passkey:action-1:")).toBe(true);
    expect(isValidApprovalRef(ref)).toBe(true);
    expect(requireApprovalRef(ref)).toBe(ref);
    expect(isValidApprovalRef(ref)).toBe(false);
    expect(() => requireApprovalRef(ref)).toThrow(/approvalRef required/);
  });

  it("rejects an issued reference after its lifetime", () => {
    const issuedAt = 1_000_000;
    const ref = issueApprovalRef({ actionId: "action-2", actionHash: "h2" }, issuedAt);
    expect(isValidApprovalRef(ref, { now: issuedAt + APPROVAL_TTL_MS - 1 })).toBe(true);
    expect(() => requireApprovalRef(ref, { now: issuedAt + APPROVAL_TTL_MS })).toThrow(/expired/);
    // An expired reference is used up as well: it cannot be retried.
    expect(() => requireApprovalRef(ref, { now: issuedAt })).toThrow(/approvalRef required/);
  });

  it("rejects missing refs", () => {
    expect(isValidApprovalRef(undefined)).toBe(false);
    expect(() => requireApprovalRef(undefined)).toThrow(/approvalRef required/);
    expect(() => requireApprovalRef("   ")).toThrow(/approvalRef required/);
  });

  it("keeps the dev bypass off unless explicitly enabled outside production", () => {
    process.env.NODE_ENV = "development";
    delete process.env.ATOM_ALLOW_DEV_APPROVAL_BYPASS;
    expect(allowDevBypassApproval()).toBe(false);

    process.env.ATOM_ALLOW_DEV_APPROVAL_BYPASS = "1";
    expect(allowDevBypassApproval()).toBe(true);
    expect(requireApprovalRef("dev-bypass:abc", { allowDevBypass: true })).toBe("dev-bypass:abc");

    process.env.NODE_ENV = "production";
    expect(allowDevBypassApproval()).toBe(false);
    expect(isValidApprovalRef("dev-bypass:abc", { allowDevBypass: false })).toBe(false);
    expect(() => requireApprovalRef("dev-bypass:abc", { allowDevBypass: false })).toThrow(
      /approvalRef required/,
    );
  });
});
