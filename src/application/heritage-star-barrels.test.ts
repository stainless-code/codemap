import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import type { CodemapDatabase } from "../sqlite-db";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();

type Files = Record<string, string>;
type Edges = Record<string, string | null>;

let root: string;
let db: CodemapDatabase;

function write(files: Files) {
  for (const [path, source] of Object.entries(files)) {
    writeFileSync(join(root, path), source);
  }
}

async function indexFull(target = db) {
  await runCodemapIndex(target, { mode: "full", quiet: true });
}

function heritageRows(target = db) {
  return target
    .query<{
      child: string;
      target: string | null;
      base_file_path: string | null;
      resolution_kind: string;
    }>(
      `SELECT h.child_name || ' ' || h.relation AS child,
              s.file_path || ':' || s.line_start AS target,
              h.base_file_path, h.resolution_kind
       FROM type_heritage h LEFT JOIN symbols s ON s.id = h.base_symbol_id
       WHERE h.child_file_path = 'child.ts'
       ORDER BY h.child_line_start, h.relation, h.base_simple_name`,
    )
    .all();
}

function edges(): Edges {
  return Object.fromEntries(
    heritageRows().map((row) => [row.child, row.target]),
  );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "heritage-star-")));
  write({ "package.json": "{}" });
  initCodemap(resolveCodemapConfig(root, {}));
  configureResolver(root, null);
  db = openCodemapDatabase(":memory:");
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const PROVIDER = `export class Base {}
export interface Shape {}
export namespace API {
  export class Base {}
  export interface Shape {}
}
export default class Fallback {}
`;
const SIMPLE_CHILD = `import { Base, Shape } from "./barrel";
class Child extends Base implements Shape {}
interface Wide extends Shape {}
`;
const SIMPLE_EDGES = {
  "Child extends": "provider.ts:1",
  "Child implements": "provider.ts:2",
  "Wide extends": "provider.ts:2",
};
const BASE_CHILD = `import { Base } from "./barrel";
class Child extends Base {}
`;
const NAMESPACE_CHILD = `import * as NS from "./barrel";
class Child extends NS.Base implements NS.API.Shape {}
interface Wide extends NS.Shape {}
class Default extends NS.default {}
`;

describe("heritage through export * barrels", () => {
  const cases: { label: string; files: Files; expected: Edges }[] = [
    {
      label: "one star",
      files: {
        "barrel.ts": `export * from "./provider";`,
        "child.ts": SIMPLE_CHILD,
      },
      expected: SIMPLE_EDGES,
    },
    {
      label: "several levels, a cycle and two paths to one declaration",
      files: {
        "barrel.ts": `export * from "./left";\nexport * from "./right";`,
        "left.ts": `export * from "./barrel";\nexport * from "./provider";`,
        "right.ts": `export * from "./left";\nexport * from "./provider";`,
        "child.ts": SIMPLE_CHILD,
      },
      expected: SIMPLE_EDGES,
    },
    {
      label: "a cycle that never reaches a declaration",
      files: {
        "barrel.ts": `export * from "./left";`,
        "left.ts": `export * from "./barrel";`,
        "child.ts": BASE_CHILD,
      },
      expected: { "Child extends": null },
    },
    {
      label: "type-only stars",
      files: {
        "barrel.ts": `export type * from "./provider";`,
        "child.ts": `import type { Shape } from "./barrel";\nclass Child implements Shape {}`,
      },
      expected: { "Child implements": "provider.ts:2" },
    },
    {
      label: "a renamed export behind a star",
      files: {
        "barrel.ts": `export { Renamed as Base } from "./mid";`,
        "mid.ts": `export * from "./alias";`,
        "alias.ts": `class Internal {}\nexport { Internal as Renamed };`,
        "child.ts": BASE_CHILD,
      },
      expected: { "Child extends": "alias.ts:1" },
    },
    {
      label: "an explicit export over a star",
      files: {
        "barrel.ts": `export * from "./provider";\nexport class Base {}`,
        "child.ts": BASE_CHILD,
      },
      expected: { "Child extends": "barrel.ts:2" },
    },
    {
      label: "an explicit re-export over a star",
      files: {
        "barrel.ts": `export * from "./provider";\nexport { Base } from "./other";`,
        "other.ts": `\nexport class Base {}`,
        "child.ts": BASE_CHILD,
      },
      expected: { "Child extends": "other.ts:2" },
    },
    {
      label: "a broken explicit re-export next to a star",
      files: {
        "barrel.ts": `export * from "./provider";\nexport { Base } from "./missing";`,
        "child.ts": BASE_CHILD,
      },
      expected: { "Child extends": null },
    },
    {
      label: "one name from two stars",
      files: {
        "barrel.ts": `export * from "./provider";\nexport * from "./other";`,
        "other.ts": `export class Base {}\nexport namespace API { export class Base {} }`,
        "child.ts": `import { API, Base } from "./barrel";
import * as NS from "./barrel";
class Child extends Base {}
class Qualified extends API.Base {}
class Namespaced extends NS.Base {}
`,
      },
      expected: {
        "Child extends": null,
        "Qualified extends": null,
        "Namespaced extends": null,
      },
    },
    {
      label: "a default export behind a star",
      files: {
        "barrel.ts": `export * from "./provider";`,
        "child.ts": `import Fallback, { default as Named } from "./barrel";
class Child extends Fallback {}
class Other extends Named {}
`,
      },
      expected: { "Child extends": null, "Other extends": null },
    },
    {
      label: "a qualified base",
      files: {
        "barrel.ts": `export * from "./mid";`,
        "mid.ts": `export * from "./provider";`,
        "child.ts": `import { API } from "./barrel";
class Child extends API.Base implements API.Shape {}
interface Wide extends API.Shape {}
`,
      },
      expected: {
        "Child extends": "provider.ts:4",
        "Child implements": "provider.ts:5",
        "Wide extends": "provider.ts:5",
      },
    },
    {
      label: "import * as NS of the provider",
      files: {
        "child.ts": NAMESPACE_CHILD.replace("./barrel", "./provider"),
      },
      expected: {
        "Child extends": "provider.ts:1",
        "Child implements": "provider.ts:5",
        "Wide extends": "provider.ts:2",
        "Default extends": "provider.ts:7",
      },
    },
    {
      label: "import * as NS of a star barrel",
      files: {
        "barrel.ts": `export * from "./provider";`,
        "child.ts": NAMESPACE_CHILD,
      },
      expected: {
        "Child extends": "provider.ts:1",
        "Child implements": "provider.ts:5",
        "Wide extends": "provider.ts:2",
        "Default extends": null,
      },
    },
    {
      label: "export * as NS, direct, behind a star and nested",
      files: {
        "barrel.ts": `export * from "./left";\nexport * from "./right";`,
        "left.ts": `export * as API from "./inner";`,
        "right.ts": `export * as API from "./inner";`,
        "inner.ts": `export * from "./provider";\nexport * as Deep from "./provider";`,
        "child.ts": `import { API } from "./barrel";
import { API as Direct } from "./left";
import * as NS from "./barrel";
class Child extends API.Base {}
class Other extends Direct.Base {}
class Nested extends NS.API.Deep.API.Base {}
class Module extends API {}
`,
      },
      expected: {
        "Child extends": "provider.ts:1",
        "Other extends": "provider.ts:1",
        "Nested extends": "provider.ts:4",
        "Module extends": null,
      },
    },
    {
      label: "a re-exported default, plain and renamed",
      files: {
        "default.ts": `export default class Main {}`,
        "barrel.ts": `export { default } from "./default";\nexport { default as Named } from "./default";`,
        "child.ts": `import Main, { Named } from "./barrel";\nclass Child extends Main {}\nclass Other extends Named {}`,
      },
      expected: {
        "Child extends": "default.ts:1",
        "Other extends": "default.ts:1",
      },
    },
    {
      label: "different modules under one export * as name",
      files: {
        "barrel.ts": `export * from "./left";\nexport * from "./right";`,
        "left.ts": `export * as API from "./provider";`,
        "right.ts": `export * as API from "./other";`,
        "other.ts": `export class Base {}`,
        "child.ts": `import { API } from "./barrel";\nclass Child extends API.Base {}`,
      },
      expected: { "Child extends": null },
    },
  ];

  it.each(cases)("$label", async ({ files, expected }) => {
    write({ "provider.ts": PROVIDER, ...files });
    await indexFull();
    expect(edges()).toEqual(expected);
  });

  it("does not point a failed star lookup at a private declaration", async () => {
    write({
      "provider.ts": `class Base {}\nexport const other = Base;`,
      "mid.ts": `export * from "./provider";`,
      "barrel.ts": `export { Base } from "./mid";`,
      "child.ts": BASE_CHILD,
    });
    await indexFull();
    expect(heritageRows()).toEqual([
      {
        child: "Child extends",
        target: null,
        base_file_path: null,
        resolution_kind: "unresolved",
      },
    ]);
  });
});

describe("incremental heritage through export * barrels", () => {
  const start = {
    "provider.ts": PROVIDER,
    "other.ts": `export const unrelated = 1;`,
    "barrel.ts": `export * from "./mid";\nexport * from "./other";`,
    "mid.ts": `export * from "./provider";`,
    "child.ts": `import { API, Base } from "./barrel";
import * as NS from "./barrel";
class Child extends Base {}
class Qualified extends API.Base {}
class Namespaced extends NS.Base {}
`,
  };
  const linked = {
    "Child extends": "provider.ts:1",
    "Qualified extends": "provider.ts:4",
    "Namespaced extends": "provider.ts:1",
  };
  const unlinked = {
    "Child extends": null,
    "Qualified extends": null,
    "Namespaced extends": null,
  };
  const breakages: { label: string; path: string; broken: string }[] = [
    {
      label: "the provider",
      path: "provider.ts",
      broken: `class Base {}\nnamespace API { export class Base {} }`,
    },
    { label: "the outer barrel", path: "barrel.ts", broken: `export {};` },
    { label: "the inner barrel", path: "mid.ts", broken: `export {};` },
    {
      label: "a second star that makes the names ambiguous",
      path: "other.ts",
      broken: `export class Base {}\nexport namespace API { export class Base {} }`,
    },
  ];

  async function reindexAndCompare(path: string) {
    await runCodemapIndex(db, { mode: "files", files: [path], quiet: true });
    const fresh = openCodemapDatabase(":memory:");
    try {
      await indexFull(fresh);
      expect(heritageRows()).toEqual(heritageRows(fresh));
    } finally {
      fresh.close();
    }
  }

  async function editAndCompare(path: string, source: string) {
    write({ [path]: source });
    await reindexAndCompare(path);
  }

  it.each(breakages)("follows $label", async ({ path, broken }) => {
    write(start);
    await indexFull();
    expect(edges()).toEqual(linked);
    await editAndCompare(path, broken);
    expect(edges()).toEqual(unlinked);
    await editAndCompare(path, start[path as keyof typeof start]);
    expect(edges()).toEqual(linked);
  });

  it("follows a provider that is deleted and added again", async () => {
    write(start);
    await indexFull();
    rmSync(join(root, "provider.ts"));
    await reindexAndCompare("provider.ts");
    expect(edges()).toEqual(unlinked);
    await editAndCompare("provider.ts", PROVIDER);
    expect(edges()).toEqual(linked);
  });

  it("follows an edit of the child alone", async () => {
    write({ ...start, "child.ts": `export {};` });
    await indexFull();
    expect(edges()).toEqual({});
    await editAndCompare("child.ts", start["child.ts"]);
    expect(edges()).toEqual(linked);
  });
});

it("type-ancestors and type-descendants cross a star barrel in the CLI", () => {
  const codemap = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dir, "../index.ts"), "--root", root, ...args],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const recipe = (id: string, symbol: string) =>
    JSON.parse(
      codemap(
        "query",
        "--json",
        "--recipe",
        id,
        "--params",
        `symbol_name=${symbol}`,
      ),
    ) as Record<string, unknown>[];
  write({
    "provider.ts": PROVIDER,
    "barrel.ts": `export * from "./provider";`,
    "child.ts": BASE_CHILD,
  });
  codemap("--full");
  expect(recipe("type-ancestors", "Child")).toEqual([
    expect.objectContaining({
      ancestor_name: "Base",
      ancestor_file_path: "provider.ts",
      ancestor_line_start: 1,
    }),
  ]);
  expect(recipe("type-descendants", "Base")).toEqual([
    expect.objectContaining({
      descendant_name: "Child",
      descendant_file_path: "child.ts",
    }),
  ]);
}, 30_000);
