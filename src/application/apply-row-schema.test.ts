import { describe, expect, it } from "bun:test";

import { applyRowSchema, applyRowsError } from "./apply-row-schema";

describe("applyRowSchema", () => {
  it("keeps extra recipe columns on a flattened surface row", () => {
    const row = {
      file_path: "a.ts",
      line_start: 1,
      before_pattern: "foo",
      after_pattern: "bar",
      name: "foo",
      signal_id: "sig_0123456789abcdef0123456789abcdef",
    };
    expect(applyRowSchema.parse(row)).toMatchObject({ name: "foo" });
    expect(applyRowsError([row])).toBeUndefined();
  });
});
