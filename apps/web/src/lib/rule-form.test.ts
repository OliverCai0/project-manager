import { CreateProfileRuleInput, UpdateProfileRuleInput } from "@pm/shared";
import { describe, expect, it } from "vitest";
import { toRuleInput, zodFieldErrors } from "./rule-form";

describe("rule form parsing", () => {
  it("omits position when blank (appends at the end)", () => {
    const input = toRuleInput({ profile: "small", position: "", label: "docs", riskLevel: "", appKey: "" });
    expect(input).toEqual({ profile: "small", label: "docs", riskLevel: null, appKey: null });
    expect(CreateProfileRuleInput.safeParse(input).success).toBe(true);
  });

  it("coerces position and passes through optional conditions as null when blank", () => {
    const input = toRuleInput({
      profile: "strong",
      position: "3",
      label: "",
      riskLevel: "high",
      appKey: "PM",
    });
    expect(input).toEqual({ profile: "strong", position: 3, label: null, riskLevel: "high", appKey: "PM" });
    expect(UpdateProfileRuleInput.safeParse(input).success).toBe(true);
  });

  it("reports field errors for a profile name that fails the pattern", () => {
    const r = CreateProfileRuleInput.safeParse(
      toRuleInput({ profile: "Not Valid!", position: "", label: "", riskLevel: "", appKey: "" }),
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(zodFieldErrors(r.error).profile).toBeTruthy();
  });
});
