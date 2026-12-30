import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { extractCssData } from "./css-parser";

const CASES = join(import.meta.dir, "../rust/crates/codemap_css/tests/cases");

const withoutPath = (rows: readonly object[]) =>
  rows.map((row) => ({ ...row, file_path: undefined }));

test.each(readdirSync(CASES).filter((name) => name.endsWith(".css")))(
  "the Rust version has to read %s the same",
  (name) => {
    const path = join(CASES, name);
    const data = extractCssData(path, readFileSync(path, "utf8"), name);
    const rows = {
      variables: withoutPath(data.variables),
      classes: withoutPath(data.classes).map((row) => ({
        ...row,
        is_module: "is_module" in row && row.is_module === 1,
      })),
      keyframes: withoutPath(data.keyframes),
      imports: data.importSources,
    };
    const expected = path.replace(/\.css$/, ".json");
    if (process.env["UPDATE_CASES"]) {
      writeFileSync(expected, `${JSON.stringify(rows, null, 2)}\n`);
    }
    expect(JSON.parse(JSON.stringify(rows))).toEqual(
      JSON.parse(readFileSync(expected, "utf8")),
    );
  },
);
