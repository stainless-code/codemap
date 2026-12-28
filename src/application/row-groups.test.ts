import { expect, it } from "bun:test";

import { findIntroducedRows } from "./row-groups";

it("asks for renamed files only when an old row has no match", () => {
  const recipe = {
    id: "circular-imports",
    identity: ["file_path"],
    group: { column: "cycle_id", noun: "cycle" },
  };
  const row = (file_path: string) => ({ file_path, cycle_id: 1 });
  let asked = 0;
  const introduced = (before: string[], now: string[]) =>
    findIntroducedRows(before.map(row), now.map(row), recipe, () => {
      asked++;
      return new Map([["a.ts", "b.ts"]]);
    });

  expect(introduced(["a.ts"], ["a.ts", "b.ts"])).toEqual([row("b.ts")]);
  expect(introduced(["a.ts", "b.ts"], ["b.ts"])).toEqual([]);
  expect(asked).toBe(0);
  expect(introduced(["a.ts"], ["b.ts", "c.ts"])).toEqual([row("c.ts")]);
  expect(asked).toBe(1);
});
