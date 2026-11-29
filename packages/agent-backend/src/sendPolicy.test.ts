import { describe, expect, it } from "vitest";
import { isCommitmentPurpose } from "./sendPolicy.js";

describe("sendPolicy", () => {
  it("treats every action purpose as a commitment", () => {
    for (const purpose of [
      "action:hold",
      "action:confirm",
      "action:capture",
      "action:release",
      "action:receipt",
      "action:reserve",
      "action:qualify",
      "ACTION:Confirm",
      "  action:hold ",
    ]) {
      expect(isCommitmentPurpose(purpose)).toBe(true);
    }
  });

  it("leaves messages and coordination alone", () => {
    for (const purpose of ["comms:message", "coordination:proposal", "contact:invite", "", undefined]) {
      expect(isCommitmentPurpose(purpose)).toBe(false);
    }
  });
});
