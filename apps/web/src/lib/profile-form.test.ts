import { CreateAgentProfileInput, UpdateAgentProfileInput } from "@pm/shared";
import { describe, expect, it } from "vitest";
import { parseToolList, toProfileInput, zodFieldErrors } from "./profile-form";

describe("profile form parsing", () => {
  it("parses tool lists: trims, drops empties, dedupes", () => {
    expect(parseToolList(" WebFetch, Bash(rm:*) ,,WebFetch ")).toEqual(["WebFetch", "Bash(rm:*)"]);
  });

  it("create: includes the name and coerces maxAgentMinutes", () => {
    const input = toProfileInput(
      { name: "fast", model: "haiku", maxAgentMinutes: "30", reviewerModel: "", extraDisallowedTools: "" },
      "create",
    );
    expect(input).toEqual({
      name: "fast",
      model: "haiku",
      maxAgentMinutes: 30,
      reviewerModel: null,
      extraDisallowedTools: [],
      active: false,
    });
  });

  it("the checkbox's checked value takes priority over its hidden fallback", () => {
    const input = toProfileInput(
      { model: "sonnet", maxAgentMinutes: "", reviewerModel: "", extraDisallowedTools: "", active: "true" },
      "update",
    );
    expect(input.active).toBe(true);
    expect(CreateAgentProfileInput.omit({ name: true }).safeParse(input).success).toBe(true);
  });

  it("update: omits the immutable name field", () => {
    const input = toProfileInput(
      { name: "ignored", model: "opus", maxAgentMinutes: "", reviewerModel: "", extraDisallowedTools: "" },
      "update",
    );
    expect(input).not.toHaveProperty("name");
    expect(UpdateAgentProfileInput.safeParse(input).success).toBe(true);
  });

  it("reports field errors for an invalid name", () => {
    const r = CreateAgentProfileInput.safeParse(
      toProfileInput({ name: "Not Valid!", model: "sonnet" }, "create"),
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(zodFieldErrors(r.error).name).toBeTruthy();
  });
});
