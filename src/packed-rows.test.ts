import { describe, expect, it } from "bun:test";

import { packLargestTables, setCaller } from "./packed-rows";
import type { BindValues } from "./sqlite-db";

describe("setCaller", () => {
  it("the last value of a call is the caller's place in symbols[]", () => {
    const values: BindValues = ["a", 2];
    setCaller(values, [10, 20, 30]);
    expect(values).toEqual(["a", 30]);
  });

  it("ids that follow each other add to the first id", () => {
    const values: BindValues = ["a", 1, 2];
    setCaller(values, 40);
    expect(values).toEqual(["a", 1, 42]);
  });

  it("replaces the caller's place with null when there is no such id", () => {
    const values: BindValues = ["a", 9];
    setCaller(values, [10, 20]);
    expect(values).toEqual(["a", null]);
  });
});

describe("packLargestTables", () => {
  it("hands references and calls over as packed rows", () => {
    const files = [
      {
        references: [
          {
            name: "x",
            line_start: 1,
            column_start: 0,
            column_end: 1,
            kind: "read",
            scope_local_id: null,
            is_write: 0,
          },
        ],
        calls: [],
      },
    ] as never[];
    packLargestTables(files);
    const file = files[0] as {
      references?: unknown;
      packedReferences?: { width: number; values: BindValues };
    };
    expect(file.references).toBeUndefined();
    expect(file.packedReferences?.width).toBe(11);
    expect(file.packedReferences?.values[0]).toBe("x");
  });
});
