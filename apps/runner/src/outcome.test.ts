import { describe, expect, it } from "vitest";
import { isInfraError } from "./outcome";

describe("isInfraError (PM-46)", () => {
  it("classifies the incident's recorded error strings as infrastructure", () => {
    expect(isInfraError("claude exited 143 without a result: some tail of output that trailed off")).toBe(
      true,
    );
    expect(isInfraError("agent error: API Error: Connection closed mid-response")).toBe(true);
    expect(isInfraError("agent error: Response stalled mid-stream")).toBe(true);
    expect(isInfraError("claude auth error: Not logged in · Please run /login")).toBe(true);
  });

  it("classifies transport, rate-limit/usage-limit and 5xx errors as infrastructure", () => {
    expect(isInfraError("agent error: 529 overloaded_error: the API is overloaded")).toBe(true);
    expect(isInfraError("agent error: socket hang up")).toBe(true);
    expect(isInfraError("agent error: ECONNRESET")).toBe(true);
    expect(isInfraError("agent error: 503 service unavailable")).toBe(true);
    expect(isInfraError("agent error: rate_limit_error: usage limit reached, try again later")).toBe(true);
    expect(isInfraError("agent error: 429 too many requests")).toBe(true);
  });

  it("classifies stall/hard-cap kills as infrastructure", () => {
    expect(isInfraError("claude stalled: no output for 15m (exited 143)")).toBe(true);
    expect(isInfraError("claude exceeded its 120m hard cap (exited 143)")).toBe(true);
  });

  it("does not classify genuine agent failures as infrastructure", () => {
    expect(isInfraError("reviewer requested changes: missing test for ranking")).toBe(false);
    expect(isInfraError("validation failed: pnpm validate (exit 1)")).toBe(false);
    expect(isInfraError("agent made no changes")).toBe(false);
    expect(isInfraError("agent error: ran out of turns")).toBe(false);
    expect(isInfraError("protected paths modified without the allow-protected label: .github/x")).toBe(false);
    expect(isInfraError('refusing to use API key source "ANTHROPIC_API_KEY"')).toBe(false);
  });

  it("requires an HTTP-status context for bare 3-digit numbers starting with 5 (PM-47)", () => {
    expect(isInfraError("expected 500 got 200 in test")).toBe(false);
    expect(isInfraError("test failed: assertion 503 !== 200")).toBe(false);
    expect(isInfraError("agent error: API Error: 529 overloaded")).toBe(true);
    expect(isInfraError("agent error: HTTP 503")).toBe(true);
    expect(isInfraError("agent error: status 500")).toBe(true);
    expect(isInfraError("agent error: 500 Internal Server Error")).toBe(true);
  });
});
