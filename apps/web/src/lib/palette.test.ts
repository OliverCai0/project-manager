import { describe, expect, it } from "vitest";
import { buildResults, parseRef } from "./palette";

const apps = [{ key: "PM", name: "Project Manager" }];

describe("command palette results (PM-8)", () => {
  it("parses refs case-insensitively", () => {
    expect(parseRef("pm-12")).toBe("PM-12");
    expect(parseRef(" PM-007 ")).toBe("PM-7");
    expect(parseRef("board")).toBeNull();
  });

  it("puts an exact ref jump first", () => {
    const r = buildResults("pm-12", apps, []);
    expect(r[0]).toMatchObject({ kind: "issue", label: "Go to PM-12", href: "/issues/PM-12" });
  });

  it("uses the issue title for a ref that's in the results, without duplicating it", () => {
    const r = buildResults("PM-3", apps, [{ ref: "PM-3", title: "Detail page", state: "done" }]);
    expect(r.filter((x) => x.href === "/issues/PM-3")).toHaveLength(1);
    expect(r[0]?.label).toBe("Detail page");
  });

  it("lists matching issues, then a prefilled create, then matching nav", () => {
    const r = buildResults("board", apps, [{ ref: "PM-6", title: "Board view", state: "in_review" }]);
    expect(r.map((x) => x.kind)).toEqual(["issue", "create", "nav"]);
    expect(r[1]?.href).toBe("/apps/PM/issues/new?title=board");
    expect(r[2]?.href).toBe("/apps/PM/board");
  });

  it("an empty query shows create + every nav command", () => {
    const r = buildResults("", apps, []);
    expect(r[0]).toMatchObject({ kind: "create", href: "/apps/PM/issues/new" });
    expect(r.some((x) => x.href === "/digest")).toBe(true);
  });

  it("doesn't prefill the title with a ref", () => {
    const r = buildResults("PM-9", apps, []);
    expect(r.find((x) => x.kind === "create")?.href).toBe("/apps/PM/issues/new");
  });
});
