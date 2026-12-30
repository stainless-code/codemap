import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import type { CodemapDatabase } from "../sqlite-db";
import { indexRows } from "../test-helpers/index-rows";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { getQueryRecipeSql } from "./query-recipes";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();
const makeFolder = tempDirs();

type Files = Record<string, string>;

let root: string;
let db: CodemapDatabase;

beforeEach(() => {
  root = realpathSync(makeFolder("codemap-type-and-value-"));
  write({ "package.json": "{}" });
  initCodemap(resolveCodemapConfig(root, {}));
  configureResolver(root, null);
  db = openCodemapDatabase(":memory:");
});

afterEach(() => db.close());

function write(files: Files): void {
  for (const [path, source] of Object.entries(files)) {
    writeFileSync(join(root, path), source);
  }
}

async function index(files: Files): Promise<void> {
  write(files);
  await runCodemapIndex(db, { mode: "full", quiet: true });
}

const texts = (sql: string): string[] =>
  db
    .query<{ text: string }>(sql)
    .all()
    .map(({ text }) => text);

const names = (): string[] =>
  texts(
    `SELECT r.line_start || ' ' || r.name || ' > ' || COALESCE(s.kind, 'nothing') AS text
     FROM "references" r JOIN bindings b ON b.reference_id = r.id
     LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
     WHERE r.file_path = 'use.tsx' AND r.unindexed_scope_local_id IS NULL
     ORDER BY r.line_start, r.column_start`,
  );

const calls = (): string[] =>
  texts(
    `SELECT c.callee_name || ' > ' || COALESCE(s.kind, 'nothing') AS text
     FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
     WHERE c.file_path IN ('use.tsx', 'use.cjs') AND c.callee_name != 'require'
     ORDER BY c.line_start, c.column_start`,
  );

const bases = (): string[] =>
  texts(
    `SELECT h.child_name || ' ' || h.relation || ' > ' || COALESCE(s.kind, 'nothing') AS text
     FROM type_heritage h LEFT JOIN symbols s ON s.id = h.base_symbol_id
     ORDER BY h.child_line_start, h.relation`,
  );

const TYPE = "export type Both = string;";
const VALUE = "export function Both() { return null; }";
const ORDERS = [
  { order: "the type first", both: `${TYPE}\n${VALUE}` },
  { order: "the value first", both: `${VALUE}\n${TYPE}` },
];
const USES = `Both();
let text: Both;
const element = <Both />;
type Whole = typeof Both;`;
const FOUND = [
  "2 Both > function",
  "3 Both > type",
  "4 Both > function",
  "5 Both > function",
];

describe.each(ORDERS)("an imported name with $order", ({ both }) => {
  it.each<{ route: string; files: Files }>([
    {
      route: "from the file itself",
      files: { "use.tsx": `import { Both } from "./both";\n${USES}` },
    },
    {
      route: "through export *",
      files: {
        "barrel.ts": `export * from "./both";`,
        "use.tsx": `import { Both } from "./barrel";\n${USES}`,
      },
    },
    {
      route: "through renamed exports",
      files: {
        "barrel.ts": `export { Both as Other } from "./both";`,
        "use.tsx": `import { Other as Both } from "./barrel";\n${USES}`,
      },
    },
    {
      route: "as the default export",
      files: {
        "both.ts": `${both.replaceAll("export ", "")}\nexport default Both;`,
        "use.tsx": `import Both from "./both";\n${USES}`,
      },
    },
    {
      route: "exported under another name",
      files: {
        "both.ts": `${both.replaceAll("export ", "").replaceAll("Both", "Own")}\nexport { Own as Both };`,
        "use.tsx": `import { Both } from "./both";\n${USES}`,
      },
    },
  ])("leads each use to its own declaration, $route", async ({ files }) => {
    await index({ "both.ts": both, ...files });
    expect(names().filter((row) => /^[2-5] Both/.test(row))).toEqual(FOUND);
    expect(calls()).toEqual(["Both > function"]);
  });

  it("follows import type and export type to the type", async () => {
    await index({
      "both.ts": both,
      "use.tsx": `import type { Both } from "./both";
import { type Both as Second } from "./both";
import { Both as Third } from "./both";
export type { Both };
export { type Second };
export { Third };`,
    });
    expect(names()).toEqual([
      "1 Both > type",
      "2 Second > type",
      "3 Third > function",
      "4 Both > type",
      "5 Second > type",
      "6 Third > function",
    ]);
  });

  it("follows a call on the whole module to the value", async () => {
    await index({
      "both.ts": both,
      "use.tsx": `import * as all from "./both";\nall.Both();`,
      "use.cjs": `const loaded = require("./both");\nloaded.Both();`,
    });
    expect(calls()).toEqual(["all.Both > function", "loaded.Both > function"]);
  });
});

it("keeps the only declaration for every use", async () => {
  await index({
    "one.ts": `export type OnlyType = string;\nexport const OnlyValue = 1;`,
    "use.tsx": `import { OnlyType } from "./one";
import type { OnlyValue } from "./one";
let a: OnlyType;
let b: typeof OnlyValue;
export { OnlyType };
export type { OnlyValue };`,
  });
  expect(names().filter((row) => row.includes("Only"))).toEqual([
    "1 OnlyType > type",
    "2 OnlyValue > const",
    "3 OnlyType > type",
    "4 OnlyValue > const",
    "5 OnlyType > type",
    "6 OnlyValue > const",
  ]);
});

it("leads new to the class that an interface describes", async () => {
  await index({
    "both.ts": `export interface Router { find(): void }
export class Router { find() {} }`,
    "use.tsx": `import { Router } from "./both";
const router = new Router();
router.find();
class Own extends Router {}
class Other implements Router { find() {} }`,
  });
  expect(calls()).toEqual(["Router > class", "router.find > method"]);
  expect(bases()).toEqual([
    "Own extends > class",
    "Other implements > interface",
  ]);
});

it("leads the name in front of a dot to a namespace, not to a value", async () => {
  await index({
    "both.ts": `export namespace Early { export interface Part {} }
export function Early() {}
export const Late = 1;
export namespace Late { export interface Part {} }
export namespace Named { export interface Part {} }
export interface Named { size: number }`,
    "use.tsx": `import { Early, Late, Named } from "./both";
let a: Early.Part;
Early();
let b: Late.Part;
let c: typeof Late;
let d: Named.Part;
let e: Named;`,
  });
  expect(names().slice(3)).toEqual([
    "2 Early > namespace",
    "3 Early > function",
    "4 Late > namespace",
    "5 Late > const",
    "6 Named > namespace",
    "7 Named > interface",
  ]);
});

it("leads new to the class behind a namespace of types, and its functions still to the namespace", async () => {
  await index({
    "both.d.ts": `export declare namespace Linter { interface Part {} function make(): void; }
export declare class Linter { run(): void; static of(): void; }`,
    "use.tsx": `import { Linter } from "./both";
let a: Linter.Part;
let b: Linter;
const linter = new Linter();
linter.run();
Linter.of();
Linter.make();
Linter.missing();`,
  });
  expect(names().filter((row) => row.includes("Linter"))).toEqual([
    "1 Linter > class",
    "2 Linter > namespace",
    "3 Linter > class",
    "4 Linter > class",
    "6 Linter > class",
    "7 Linter > class",
    "8 Linter > class",
  ]);
  expect(calls()).toEqual([
    "Linter > class",
    "linter.run > method",
    "Linter.of > method",
    "Linter.make > function",
    "Linter.missing > nothing",
  ]);
});

it("an import type names what it brings, not a type of the file itself", async () => {
  await index({
    "one.ts":
      "export const rules = 1;\nexport namespace rules { export interface Part {} }",
    "use.tsx": `import type * as All from "library";
import type { rules } from "./one";
type All = typeof All;`,
  });
  expect(names().slice(0, 2)).toEqual(["1 All > nothing", "2 rules > const"]);
});

it.each([
  "interface Shape { a: number }\nconst Shape = {};\nexport default Shape;",
  "const Shape = {};\ninterface Shape { a: number }\nexport default Shape;",
  "export default interface Shape { a: number }\nexport default function Shape() {}",
  "export default function Shape() {}\nexport default interface Shape { a: number }",
])("finds the base behind a default export of both", async (both) => {
  await index({
    "both.ts": both,
    "use.tsx": `import Shape from "./both";\nclass Own implements Shape { a = 1 }`,
  });
  expect(bases()).toEqual(["Own implements > interface"]);
});

describe("the recipes about types", () => {
  const run = (recipe: string, params: (string | number | null)[]) =>
    db
      .query<{ descendant_name?: string; ancestor_name?: string }>(
        getQueryRecipeSql(recipe)!,
      )
      .all(...params);

  beforeEach(() =>
    index({
      "both.ts": `export class Root {}
export interface Router { find(): void }
export class Router extends Root { find() {} }`,
      "use.tsx": `import { Router } from "./both";
class Own extends Router {}
class Other implements Router { find() {} }`,
    }),
  );

  it("lists the descendants of the interface and of the class", () => {
    expect(
      run("type-descendants", ["Router", null, null, null])
        .map(({ descendant_name }) => descendant_name)
        .toSorted(),
    ).toEqual(["Other", "Own"]);
  });

  it.each([null, "class", "interface"])(
    "lists the ancestors when asked for the kind %p",
    (kind) => {
      expect(
        run("type-ancestors", ["Router", kind, null, null]).map(
          ({ ancestor_name }) => ancestor_name,
        ),
      ).toEqual(["Root"]);
    },
  );
});

it("an update finds the second declaration like a rebuild", async () => {
  await index({
    "both.ts": TYPE,
    "barrel.ts": `export * from "./both";`,
    "use.tsx": `import { Both } from "./barrel";\n${USES}\nimport type { Both as Again } from "./both";`,
  });
  const rebuilt = openCodemapDatabase(":memory:");
  try {
    for (const text of [
      `${TYPE}\n${VALUE}`,
      VALUE,
      `${VALUE}\n${TYPE}`,
      TYPE,
      `${VALUE}\n${TYPE}`,
      `${TYPE}\n${VALUE}`,
    ]) {
      write({ "both.ts": text });
      await runCodemapIndex(db, {
        mode: "files",
        files: ["both.ts"],
        quiet: true,
      });
      await runCodemapIndex(rebuilt, { mode: "full", quiet: true });
      expect(indexRows(db)).toEqual(indexRows(rebuilt));
    }
  } finally {
    rebuilt.close();
  }
});
