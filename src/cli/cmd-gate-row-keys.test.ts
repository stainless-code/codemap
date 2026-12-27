import { expect, it } from "bun:test";

import { introducedGate } from "../test-helpers/introduced-gate";
import type { Files, Row } from "../test-helpers/introduced-gate";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();

const introducedRows = (
  gate: object,
  before: Files,
  after: Files,
  deleted: string[] = [],
): Row[] =>
  introducedGate(makeDir("codemap-gate-keys-"), gate, {
    before,
    after,
    deleted,
  }).rows;

const loadsInLoop = `export const start = (ids: string[]) => {
  ids.forEach(() => async () => {
    for (const id of ids) await load(id);
  });
};
const members = { run() { load("a"); } };
`;
const withFunctionOnTop = `const added = () => () => 1;\n${loadsInLoop}`;

it.each([
  ["find-await-in-loop", { recipe: "find-await-in-loop" }],
  [
    "find-call-sites",
    { recipe: "find-call-sites", params: { callee: "load" } },
  ],
  [
    "own SQL",
    { sql: "SELECT file_path, caller_scope, callee_name FROM calls" },
  ],
])(
  "%s: a function added on top doesn't make the calls below it new",
  (_, gate) => {
    expect(
      introducedRows(
        gate,
        { "src/a.ts": loadsInLoop },
        { "src/a.ts": withFunctionOnTop },
      ),
    ).toEqual([]);
  },
);

it("find-await-in-loop: the same await in another function is new", () => {
  const loop = (name: string) =>
    `export async function ${name}(ids: string[]) { for (const id of ids) await load(id); }\n`;
  const rows = introducedRows(
    { recipe: "find-await-in-loop" },
    { "src/a.ts": `${loop("first")}export async function second() {}\n` },
    { "src/a.ts": `export async function first() {}\n${loop("second")}` },
  );
  expect(rows.map((row) => row.caller_scope)).toEqual(["second.$anon_3"]);
});

it("visibility-tags: a changed signature doesn't make the tag new", () => {
  const tagged = (params: string) =>
    `/** @internal */\nexport function open(${params}) {}\n`;
  expect(
    introducedRows(
      { recipe: "visibility-tags" },
      { "src/a.ts": tagged("") },
      { "src/a.ts": tagged("path: string") },
    ),
  ).toEqual([]);
});

const functionOf = (name: string, statement: string) =>
  `export function ${name}(v: number) {\n${`  ${statement};\n`.repeat(6)}}\n`;
const loop = (name: string) => functionOf(name, "while (v) v--");
const branch = (name: string) => functionOf(name, "if (v) v++");
const fileNames = (rows: Row[]) => rows.map((row) => row.file_path);

it("duplicates: a copy that goes away doesn't make another one new", () => {
  const copies = Object.fromEntries(
    Array.from("abcdefghijkl", (name) => [`src/${name}.ts`, loop(name)]),
  );
  expect(
    introducedRows({ recipe: "duplicates" }, copies, {}, ["src/a.ts"]),
  ).toEqual([]);
});

it("duplicates: one more copy is one new row", () => {
  const rows = introducedRows(
    { recipe: "duplicates" },
    { "src/b.ts": loop("b"), "src/c.ts": loop("c") },
    { "src/a.ts": loop("a") },
  );
  expect(fileNames(rows)).toEqual(["src/a.ts"]);
});

it("duplicates: old copies changed in the same way aren't new", () => {
  expect(
    introducedRows(
      { recipe: "duplicates" },
      { "src/a.ts": loop("a"), "src/b.ts": loop("b") },
      { "src/a.ts": branch("a"), "src/b.ts": branch("b") },
    ),
  ).toEqual([]);
});
