import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "./copies/corpus";
import { readLabels } from "./copies/labels";
import { applyEdits, renameLocals } from "./copies/syntax";

const FIXTURES = join(import.meta.dirname, "../fixtures/benchmark/copies");

it("has a yes or no and a reason for each finding that is not left to the judge", () => {
  const repositories = JSON.parse(
    readFileSync(join(FIXTURES, "repositories.json"), "utf8"),
  );
  const labels = readLabels();
  expect(labels.length).toBeGreaterThanOrEqual(300);
  for (const { repository, a, b, copy, why, judge, ember, gemini } of labels) {
    const { set } = repositories[repository];
    expect(repositories[repository].commit).toMatch(/^[0-9a-f]{40}$/);
    expect(a).toMatch(/^\S.*:\d+-\d+$/);
    expect(b).toMatch(/^\S.*:\d+-\d+$/);
    expect(judge).toMatch(/^(?:yes|no|\?)$/);
    if (set === "fresh") {
      expect(ember).toMatch(/^(?:yes|no)$/);
      expect(gemini).toMatch(/^(?:yes|no|unsure)$/);
      continue;
    }
    expect(copy).toMatch(/^(?:yes|no)$/);
    expect(why).not.toBe("");
  }
});

it("renames local names, but no members, keys or types", () => {
  const source =
    "function run({ order }) { const id: order = <order>order.order; save({ order, id: order.id }); }";
  const edits = renameLocals(parse("a.ts", source), new Set(["order"]));
  expect(applyEdits(source, edits)).toBe(
    "function run({ order: orderRenamed }) { const id: order = <order>orderRenamed.order; save({ order: orderRenamed, id: orderRenamed.id }); }",
  );
});

it("explains itself without a command", () => {
  const { status, stderr } = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "measure-copies.ts")],
    { encoding: "utf8" },
  );
  expect(status).toBe(2);
  expect(stderr).toStartWith("usage: bun scripts/measure-copies.ts <command>");
});

it("skips a file with an error, also when the parser fails to report it", () => {
  expect(parse("a.jsx", "<b />;")?.body).toHaveLength(1);
  expect(parse("a.jsx", "<b>;")).toBeUndefined();
  expect(parse("a.jsx", "<\\u{2F804} />;")).toBeUndefined();
});
