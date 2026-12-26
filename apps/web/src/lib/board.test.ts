import { describe, expect, it } from "vitest";
import { BOARD_COLUMNS, boardColumns, groupByState } from "./board";

describe("board helpers (PM-6)", () => {
  it("shows every state except cancelled by default", () => {
    expect(boardColumns()).toEqual(BOARD_COLUMNS);
    expect(boardColumns()).not.toContain("cancelled");
  });

  it("uses the state filter, in board order, including cancelled when asked", () => {
    expect(boardColumns(["done", "todo"])).toEqual(["todo", "done"]);
    expect(boardColumns(["cancelled"])).toEqual(["cancelled"]);
  });

  it("puts each issue in its column and drops hidden states", () => {
    const g = groupByState(
      [
        { ref: "A-1", state: "todo" as const },
        { ref: "A-2", state: "done" as const },
        { ref: "A-3", state: "cancelled" as const },
        { ref: "A-4", state: "todo" as const },
      ],
      BOARD_COLUMNS,
    );
    expect(g.todo.map((i) => i.ref)).toEqual(["A-1", "A-4"]);
    expect(g.done.map((i) => i.ref)).toEqual(["A-2"]);
    expect(g.backlog).toEqual([]);
    expect(Object.keys(g)).not.toContain("cancelled");
  });
});
