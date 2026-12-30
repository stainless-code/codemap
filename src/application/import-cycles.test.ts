import { expect, it } from "bun:test";

import { compareCycles } from "./import-cycles";

const cycle = (...files: string[]) =>
  files.map((file_path) => ({
    cycle_id: 1,
    cycle_size: files.length,
    kind: "static",
    file_path,
    path: [...files, files[0]].join(" -> "),
  }));

it("asks for renamed files only when an old file is gone and a new one is there", () => {
  let asked = 0;
  const compare = (before: string[], now: string[]) =>
    compareCycles(cycle(...before), cycle(...now), () => {
      asked++;
      return new Map([["b.ts", "c.ts"]]);
    });
  const nothing = { added: [], grown: [] };

  expect(compare(["a.ts", "b.ts"], ["a.ts", "b.ts"])).toEqual(nothing);
  expect(compare(["a.ts", "b.ts", "c.ts"], ["a.ts", "b.ts"])).toEqual(nothing);
  expect(compare(["a.ts", "b.ts"], ["a.ts", "b.ts", "c.ts"]).grown).toEqual([
    { files_before: 2, files: 3, joined: ["c.ts"] },
  ]);
  expect(asked).toBe(0);
  expect(compare(["a.ts", "b.ts"], ["a.ts", "c.ts"])).toEqual(nothing);
  expect(asked).toBe(1);
});

it("doesn't say that a file joined when the rows leave it out", () => {
  const now = cycle("a.ts", "b.ts", "c.ts").filter(
    ({ file_path }) => file_path !== "c.ts",
  );
  expect(compareCycles(cycle("a.ts", "b.ts"), now, () => new Map())).toEqual({
    added: [],
    grown: [],
  });
});
