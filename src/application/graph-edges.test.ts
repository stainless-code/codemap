/**
 * Module-graph edge coverage for #271 (re-exports), #272 (dynamic imports),
 * #273 (CommonJS require). Each suite indexes a throwaway project end-to-end
 * and asserts through the same recipe engines the CLI / MCP / HTTP transports
 * dispatch, so the assertions cover the shipped surfaces, not just helpers.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import type { ReExportChainRow } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { executeAffectedTests } from "./affected-engine";
import type { StarRouteCacheStats } from "./bindings-engine";
import {
  resolveReExportChains,
  STAR_ROUTE_CACHE_LIMITS,
} from "./bindings-engine";
import { executeQuery } from "./query-engine";
import type { QueryBindValue } from "./query-engine";
import { getQueryRecipeSql } from "./query-recipes";
import { runCodemapIndex } from "./run-index";
import type { RunIndexOptions } from "./run-index";

let projectRoot: string;

function write(relPath: string, content: string): void {
  const absPath = join(projectRoot, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

async function indexProject(options: RunIndexOptions = { mode: "full" }) {
  const db = openDb();
  try {
    return await runCodemapIndex(db, { ...options, quiet: true });
  } finally {
    closeDb(db);
  }
}

function query<T>(sql: string, bindValues?: QueryBindValue[]): T[] {
  const payload = executeQuery({ sql, root: projectRoot, bindValues });
  if (!Array.isArray(payload)) {
    throw new Error(`query failed: ${JSON.stringify(payload)}`);
  }
  return payload as T[];
}

function affected(changedPaths: string[]): string[] {
  const result = executeAffectedTests({ root: projectRoot, changedPaths });
  if (!result.ok) throw new Error(`affected failed: ${result.error}`);
  return (result.rows as Array<{ test_path: string }>).map((r) => r.test_path);
}

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "graph-edges-")));
  writeFileSync(join(projectRoot, "package.json"), "{}");
  initCodemap(resolveCodemapConfig(projectRoot, {}));
  configureResolver(projectRoot, null);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("#272 resolved dynamic import() creates dependency edges", () => {
  beforeEach(() => {
    write("src/lazy-child.ts", "export const child = 1;\n");
    write(
      "src/lazy-parent.ts",
      'export const load = () => import("./lazy-child");\n',
    );
    write(
      "src/static-parent.ts",
      'import { child } from "./lazy-child";\nexport const value = child;\n',
    );
    write(
      "src/both-parent.ts",
      'import { child } from "./lazy-child";\nexport const lazy = () => import("./lazy-child");\nvoid child;\n',
    );
    write(
      "src/lazy.test.ts",
      'import { load } from "./lazy-parent";\nvoid load;\n',
    );
  });

  it("affected follows a resolved dynamic import", async () => {
    await indexProject();
    // No static edge from lazy-parent to lazy-child: only the dynamic edge
    // connects them, so a static-only graph returns [].
    expect(affected(["src/lazy-child.ts"])).toEqual(["src/lazy.test.ts"]);
  });

  it("marks dynamic edges so they are distinguishable from static ones", async () => {
    await indexProject();
    const rows = query<{ from_path: string; to_path: string; kind: string }>(
      `SELECT from_path, to_path, kind FROM dependencies
       WHERE to_path = 'src/lazy-child.ts'
       ORDER BY from_path`,
    );
    expect(rows).toEqual([
      {
        from_path: "src/both-parent.ts",
        to_path: "src/lazy-child.ts",
        kind: "static",
      },
      {
        from_path: "src/lazy-parent.ts",
        to_path: "src/lazy-child.ts",
        kind: "dynamic",
      },
      {
        from_path: "src/static-parent.ts",
        to_path: "src/lazy-child.ts",
        kind: "static",
      },
    ]);
  });

  it("fan-in counts dynamic edges (recipe docs claim matches behaviour)", async () => {
    await indexProject();
    const sql = getQueryRecipeSql("fan-in");
    expect(sql).toBeDefined();
    const rows = query<{
      to_path: string;
      fan_in: number;
      coverage_pct: number | null;
    }>(sql!, [0]);
    expect(rows.find((r) => r.to_path === "src/lazy-child.ts")).toEqual({
      to_path: "src/lazy-child.ts",
      fan_in: 3,
      coverage_pct: null,
    });
  });
});

describe("#273 static CommonJS require() is extracted", () => {
  beforeEach(() => {
    write("lib/helper.cjs", "exports.helper = () => 'helper';\n");
    write(
      "lib/cjs.cjs",
      'const h = require("./helper.cjs");\nmodule.exports = { h };\n',
    );
    write(
      "lib/expr.cjs",
      'const name = "./helper.cjs";\nconst h = require(name);\nmodule.exports = { h };\n',
    );
    write(
      "lib/template.cjs",
      "const name = './helper.cjs';\nconst h = require(`${name}`);\nmodule.exports = { h };\n",
    );
  });

  it("require('./helper.cjs') produces an imports row and a dependencies edge", async () => {
    await indexProject();
    const imports = query<{
      file_path: string;
      source: string;
      resolved_path: string | null;
      is_type_only: number;
    }>(
      `SELECT file_path, source, resolved_path, is_type_only FROM imports
       WHERE file_path = 'lib/cjs.cjs'`,
    );
    expect(imports).toEqual([
      {
        file_path: "lib/cjs.cjs",
        source: "./helper.cjs",
        resolved_path: "lib/helper.cjs",
        is_type_only: 0,
      },
    ]);
    const edges = query<{ from_path: string; to_path: string }>(
      "SELECT from_path, to_path FROM dependencies WHERE from_path = 'lib/cjs.cjs'",
    );
    expect(edges).toEqual([
      { from_path: "lib/cjs.cjs", to_path: "lib/helper.cjs" },
    ]);
  });

  it("uses require and import export conditions for the same package self-reference", async () => {
    write(
      "package.json",
      JSON.stringify({
        name: "graph-edges-fixture",
        exports: {
          "./sub": { import: "./lib/import.mjs", require: "./lib/require.cjs" },
        },
      }),
    );
    write("lib/import.mjs", "export function target() {}");
    write("lib/require.cjs", "exports.target = function target() {};");
    write(
      "lib/mixed.ts",
      'import { target } from "graph-edges-fixture/sub";\n' +
        'import * as NS from "graph-edges-fixture/sub";\n' +
        'const required = require("graph-edges-fixture/sub");\n' +
        "void [target, required];\nNS.target();",
    );
    await indexProject();
    expect(
      query(
        "SELECT resolved_path FROM imports WHERE file_path = 'lib/mixed.ts' ORDER BY line_number",
      ),
    ).toEqual([
      { resolved_path: "lib/import.mjs" },
      { resolved_path: "lib/import.mjs" },
      { resolved_path: "lib/require.cjs" },
    ]);
    expect(
      query(
        "SELECT to_path, kind FROM dependencies WHERE from_path = 'lib/mixed.ts' ORDER BY to_path",
      ),
    ).toEqual([
      { to_path: "lib/import.mjs", kind: "static" },
      { to_path: "lib/require.cjs", kind: "static" },
    ]);
    expect(
      query(
        `SELECT DISTINCT s.file_path FROM bindings b
         JOIN "references" r ON r.id = b.reference_id
         JOIN symbols s ON s.id = b.resolved_symbol_id
         WHERE r.file_path = 'lib/mixed.ts' AND r.name = 'target'`,
      ),
    ).toEqual([{ file_path: "lib/import.mjs" }]);
    expect(
      query(
        `SELECT s.file_path FROM calls c
         LEFT JOIN symbols s ON s.id = c.callee_symbol_id
         WHERE c.file_path = 'lib/mixed.ts' AND c.callee_name = 'NS.target'`,
      ),
    ).toEqual([{ file_path: "lib/import.mjs" }]);
  });

  it("skips non-literal require(expr) and template require()", async () => {
    await indexProject();
    const rows = query<{ file_path: string; source: string }>(
      "SELECT file_path, source FROM imports WHERE file_path LIKE 'lib/%.cjs' ORDER BY file_path",
    );
    expect(rows).toEqual([
      { file_path: "lib/cjs.cjs", source: "./helper.cjs" },
    ]);
  });
});

describe("#271 barrel re-exports create dependency edges", () => {
  beforeEach(() => {
    write("src/a.ts", "export const a = 1;\n");
    write("src/thing.ts", "export default function thing() { return 2; }\n");
    write("src/star-barrel.ts", 'export * from "./a";\n');
    write("src/nested-barrel.ts", 'export * from "./star-barrel";\n');
    write(
      "src/named-barrel.ts",
      'export { a } from "./a";\nexport { default as Thing } from "./thing";\n',
    );
    write(
      "src/star.test.ts",
      'import { a } from "./nested-barrel";\nvoid a;\n',
    );
    write(
      "src/named.test.ts",
      'import { a, Thing } from "./named-barrel";\nvoid a;\nvoid Thing;\n',
    );
    write(
      "src/default-barrel.ts",
      'export { default as Thing } from "./thing";\n',
    );
  });

  it("affected follows named and star re-export edges", async () => {
    await indexProject();
    expect(affected(["src/a.ts"]).sort()).toEqual([
      "src/named.test.ts",
      "src/star.test.ts",
    ]);
  });

  it.each(["@local/a", "./a.js"])(
    "resolves star barrel chains and bindings for %s",
    async (source) => {
      write(
        "tsconfig.json",
        JSON.stringify({
          compilerOptions: {
            module: "NodeNext",
            paths: { "@local/*": ["./src/*"] },
          },
        }),
      );
      configureResolver(projectRoot, join(projectRoot, "tsconfig.json"));
      write("src/configured-barrel.ts", `export * from "${source}";`);
      write(
        "src/consumer.ts",
        'import { a } from "./configured-barrel"; void a;',
      );
      const expectResolved = () => {
        expect(
          query(
            "SELECT to_path FROM dependencies WHERE from_path = 'src/configured-barrel.ts'",
          ),
        ).toEqual([{ to_path: "src/a.ts" }]);
        expect(
          query(
            "SELECT from_name, to_file, to_name, truncated FROM re_export_chains WHERE from_file = 'src/configured-barrel.ts'",
          ),
        ).toEqual([
          { from_name: "a", to_file: "src/a.ts", to_name: "a", truncated: 0 },
        ]);
        expect(
          query(
            `SELECT DISTINCT s.file_path, b.is_external FROM bindings b
           JOIN "references" r ON r.id = b.reference_id
           LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
           WHERE r.file_path = 'src/consumer.ts' AND r.name = 'a'`,
          ),
        ).toEqual([{ file_path: "src/a.ts", is_external: 0 }]);
      };
      await indexProject();
      expectResolved();

      const db = openDb();
      try {
        rmSync(join(projectRoot, "src/a.ts"));
        await runCodemapIndex(db, {
          mode: "files",
          files: ["src/a.ts"],
          quiet: true,
        });
        expect(
          query(
            "SELECT from_name, truncated FROM re_export_chains WHERE from_file = 'src/configured-barrel.ts'",
          ),
        ).toEqual([{ from_name: "*", truncated: 1 }]);
        write("src/a.ts", "export const a = 2;");
        await runCodemapIndex(db, {
          mode: "files",
          files: ["src/a.ts"],
          quiet: true,
        });
        expectResolved();
      } finally {
        closeDb(db);
      }
    },
  );

  it("resolves reference bindings through star barrels with export precedence", async () => {
    write(
      "src/conflict.ts",
      'export * from "./a"; export * from "./override";',
    );
    write("src/override.ts", 'export const a = 2; export * from "./a";');
    write(
      "src/explicit.ts",
      'export { a } from "./a"; export * from "./override";',
    );
    write(
      "src/consumer.ts",
      'import { a as nested } from "./nested-barrel";\n' +
        'import { a as conflict } from "./conflict";\n' +
        'import { a as local } from "./override";\n' +
        'import { a as explicit } from "./explicit";\n' +
        "void [nested, conflict, local, explicit];",
    );
    await indexProject();
    expect(
      query(
        `SELECT DISTINCT r.name, s.file_path, b.is_external FROM bindings b
         JOIN "references" r ON r.id = b.reference_id
         LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
         WHERE r.file_path = 'src/consumer.ts'
           AND r.name IN ('conflict', 'explicit', 'local', 'nested')
         ORDER BY r.name`,
      ),
    ).toEqual([
      { name: "conflict", file_path: null, is_external: 1 },
      { name: "explicit", file_path: "src/a.ts", is_external: 0 },
      { name: "local", file_path: "src/override.ts", is_external: 0 },
      { name: "nested", file_path: "src/a.ts", is_external: 0 },
    ]);
  });

  it("keeps calls when an import and a re-export produce the same static edge", async () => {
    write("src/helper.ts", "export function helper() {}");
    write(
      "src/duplicate-edge.ts",
      'import { helper } from "./helper"; export { helper } from "./helper"; export function run() { helper(); }',
    );
    await indexProject();
    expect(
      query(
        "SELECT to_path, kind FROM dependencies WHERE from_path = 'src/duplicate-edge.ts'",
      ),
    ).toEqual([{ to_path: "src/helper.ts", kind: "static" }]);
    expect(
      query(
        "SELECT callee_name FROM calls WHERE file_path = 'src/duplicate-edge.ts'",
      ),
    ).toEqual([{ callee_name: "helper" }]);
  });

  it("resolves dotted specifiers literally in edges and chains", async () => {
    write("src/foo.ts", "export const x = 0;");
    write("src/foo.test.ts", "export const x = 1;");
    write("src/foo.default.ts", "export const x = 2;");
    write(
      "src/dotted.ts",
      'export { x } from "./foo.test"; export { x as y } from "./foo.default";',
    );
    await indexProject();
    expect(
      query(
        "SELECT to_path FROM dependencies WHERE from_path = 'src/dotted.ts' ORDER BY to_path",
      ),
    ).toEqual([
      { to_path: "src/foo.default.ts" },
      { to_path: "src/foo.test.ts" },
    ]);
    expect(
      query(
        "SELECT to_file, to_name FROM re_export_chains WHERE from_file = 'src/dotted.ts' ORDER BY from_name",
      ),
    ).toEqual([
      { to_file: "src/foo.test.ts", to_name: "x" },
      { to_file: "src/foo.default.ts", to_name: "x" },
    ]);
  });

  it("keeps local and explicit exports ahead of star exports", async () => {
    write("src/override.ts", 'export const a = 2; export * from "./a";');
    write(
      "src/explicit.ts",
      'export { a } from "./a"; export * from "./override";',
    );
    write("src/outer.ts", 'export * from "./override";');
    await indexProject();
    expect(
      query(
        "SELECT from_file, to_file FROM re_export_chains WHERE from_file IN ('src/override.ts', 'src/explicit.ts', 'src/outer.ts') ORDER BY from_file",
      ),
    ).toEqual([
      { from_file: "src/explicit.ts", to_file: "src/a.ts" },
      { from_file: "src/outer.ts", to_file: "src/override.ts" },
    ]);
  });

  it("omits distinct star bindings and keeps shared terminal bindings", async () => {
    write("src/b.ts", "export const a = 2;");
    write("src/other-path.ts", 'export { a } from "./a";');
    write("src/conflict.ts", 'export * from "./a"; export * from "./b";');
    write(
      "src/shared.ts",
      'export * from "./a"; export * from "./other-path";',
    );
    write(
      "src/upstream.ts",
      'export * from "./conflict"; export * from "./a";',
    );
    await indexProject();
    expect(
      query(
        "SELECT from_file, to_file, hops FROM re_export_chains WHERE from_file IN ('src/conflict.ts', 'src/shared.ts', 'src/upstream.ts') ORDER BY from_file",
      ),
    ).toEqual([{ from_file: "src/shared.ts", to_file: "src/a.ts", hops: 1 }]);
  });

  describe("star paths through aliases of the same declaration", () => {
    beforeEach(() => {
      write("src/alias-source.ts", "const x = 1; export { x, x as y };");
      write("src/left.ts", 'export { y as z } from "./alias-source";');
      write("src/right.ts", 'export { x as z } from "./alias-source";');
      write(
        "src/alias-barrel.ts",
        'export * from "./left"; export * from "./right";',
      );
      write(
        "src/alias-consumer.ts",
        'import { z } from "./alias-barrel"; void z;',
      );
    });

    it("indexes one re-export chain to the underlying declaration", async () => {
      await indexProject();
      expect(
        query(
          "SELECT to_file, to_name, hops, truncated FROM re_export_chains WHERE from_file = 'src/alias-barrel.ts' AND from_name = 'z'",
        ),
      ).toEqual([
        { to_file: "src/alias-source.ts", to_name: "x", hops: 2, truncated: 0 },
      ]);
    });

    it("keeps conflicting aliases of distinct declarations unresolved", async () => {
      write(
        "src/alias-source.ts",
        "const x = 1, other = 2; export { x, other as y };",
      );
      await indexProject();
      expect(
        query(
          "SELECT to_name FROM re_export_chains WHERE from_file = 'src/alias-barrel.ts' AND from_name = 'z'",
        ),
      ).toEqual([]);
      expect(
        query(
          `SELECT DISTINCT b.resolved_symbol_id, b.is_external
         FROM bindings b JOIN "references" r ON r.id = b.reference_id
         WHERE r.file_path = 'src/alias-consumer.ts' AND r.name = 'z'`,
        ),
      ).toEqual([{ resolved_symbol_id: null, is_external: 1 }]);
    });

    it("binds the consumer reference to the underlying declaration", async () => {
      await indexProject();
      expect(
        query(
          `SELECT DISTINCT s.file_path, s.name, b.resolution_kind, b.is_external
         FROM bindings b JOIN "references" r ON r.id = b.reference_id
         LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
         WHERE r.file_path = 'src/alias-consumer.ts' AND r.name = 'z'`,
        ),
      ).toEqual([
        {
          file_path: "src/alias-source.ts",
          name: "x",
          resolution_kind: "re-exported",
          is_external: 0,
        },
      ]);
    });
  });

  it("bounds name discovery over a 200-barrel chain", async () => {
    for (let i = 0; i < 200; i++) {
      write(`src/deep-${i}.ts`, `export * from "./deep-${i + 1}";`);
    }
    write("src/deep-200.ts", "export const leaf = 1;");
    await indexProject();
    expect(
      query<{ hops: number; truncated: number }>(
        "SELECT hops, truncated FROM re_export_chains WHERE from_file GLOB 'src/deep-*.ts' AND from_name = 'leaf' ORDER BY hops",
      ),
    ).toEqual(
      Array.from({ length: 10 }, (_, i) => ({ hops: i + 1, truncated: 0 })),
    );
  });

  it("resolves heritage through a renamed default re-export from a dotted path", async () => {
    write("src/base.default.ts", "export default class Base {}");
    write(
      "src/base-barrel.ts",
      'export { default as Renamed } from "./base.default";',
    );
    write(
      "src/child.ts",
      'import { Renamed } from "./base-barrel"; export class Child extends Renamed {}',
    );
    await indexProject();
    expect(
      query(
        "SELECT base_file_path, base_symbol_id IS NOT NULL AS resolved, resolution_kind FROM type_heritage WHERE child_file_path = 'src/child.ts'",
      ),
    ).toEqual([
      {
        base_file_path: "src/base.default.ts",
        resolved: 1,
        resolution_kind: "imported",
      },
    ]);
  });

  it("persists no qualifier for an unqualified base, so lexical resolution runs", async () => {
    write("src/base.ts", "export class Base {}\nexport interface Pet {}\n");
    write(
      "src/child.ts",
      [
        'import { Base, Pet } from "./base";',
        "export class Child extends Base implements Pet {}",
        "class LocalBase {}",
        "export class Local extends LocalBase {}",
        "",
      ].join("\n"),
    );
    await indexProject();
    // An unqualified base must record no qualifier: a dotless
    // `base_qualified_name` would route resolution to the qualified walker,
    // which rejects the name for having no member and never falls back to
    // lexical resolution.
    expect(
      query(
        `SELECT child_name, relation, base_simple_name, base_qualified_name,
                base_file_path, resolution_kind
         FROM type_heritage WHERE child_file_path = 'src/child.ts'
         ORDER BY child_name, relation`,
      ),
    ).toEqual([
      {
        child_name: "Child",
        relation: "extends",
        base_simple_name: "Base",
        base_qualified_name: null,
        base_file_path: "src/base.ts",
        resolution_kind: "imported",
      },
      {
        child_name: "Child",
        relation: "implements",
        base_simple_name: "Pet",
        base_qualified_name: null,
        base_file_path: "src/base.ts",
        resolution_kind: "imported",
      },
      {
        child_name: "Local",
        relation: "extends",
        base_simple_name: "LocalBase",
        base_qualified_name: null,
        base_file_path: "src/child.ts",
        resolution_kind: "same-file",
      },
    ]);
  });

  it("stores export * as `*` and default-as with a separate imported name", async () => {
    await indexProject();
    const star = query<{ name: string; re_export_source: string }>(
      "SELECT name, re_export_source FROM exports WHERE file_path = 'src/star-barrel.ts'",
    );
    expect(star).toEqual([{ name: "*", re_export_source: "./a" }]);

    const named = query(
      "SELECT name, re_export_source, re_export_imported_name FROM exports WHERE file_path = 'src/default-barrel.ts'",
    );
    expect(named).toEqual([
      {
        name: "Thing",
        re_export_source: "./thing",
        re_export_imported_name: "default",
      },
    ]);
  });

  it.each([
    ["function", "function thing() {}", ""],
    ["class", "class thing {}", "new "],
  ])(
    "binds a named default %s through direct and barrel imports",
    async (_kind, declaration, prefix) => {
      write("src/thing.ts", `export default ${declaration}\n`);
      write(
        "src/consumer.ts",
        `import def from "./thing";\nimport { Thing } from "./default-barrel";\n${prefix}def();\n${prefix}Thing();\n`,
      );
      await indexProject();
      expect(
        query(
          `SELECT DISTINCT r.name, s.name AS target FROM bindings b
         JOIN "references" r ON r.id = b.reference_id
         LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
         WHERE r.file_path = 'src/consumer.ts' ORDER BY r.name`,
        ),
      ).toEqual([
        { name: "Thing", target: "thing" },
        { name: "def", target: "thing" },
      ]);
      expect(
        query(
          `SELECT c.callee_name, s.name AS target FROM calls c
           LEFT JOIN symbols s ON s.id = c.callee_symbol_id
           WHERE c.file_path = 'src/consumer.ts' ORDER BY c.line_start`,
        ),
      ).toEqual([
        { callee_name: "def", target: "thing" },
        { callee_name: "Thing", target: "thing" },
      ]);
    },
  );

  it("re_export_chains resolves star barrels and default sources", async () => {
    await indexProject();
    const chains = query<{
      from_file: string;
      from_name: string;
      to_file: string;
      to_name: string;
      hops: number;
    }>(
      `SELECT from_file, from_name, to_file, to_name, hops
       FROM re_export_chains
       WHERE from_file IN ('src/star-barrel.ts', 'src/nested-barrel.ts', 'src/default-barrel.ts')
       ORDER BY from_file, from_name`,
    );
    expect(chains).toEqual([
      {
        from_file: "src/default-barrel.ts",
        from_name: "Thing",
        to_file: "src/thing.ts",
        to_name: "thing",
        hops: 1,
      },
      {
        from_file: "src/nested-barrel.ts",
        from_name: "a",
        to_file: "src/a.ts",
        to_name: "a",
        hops: 2,
      },
      {
        from_file: "src/star-barrel.ts",
        from_name: "a",
        to_file: "src/a.ts",
        to_name: "a",
        hops: 1,
      },
    ]);
  });
});

describe("#366 barrel and import aliases", () => {
  const commitFixture = () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: projectRoot });
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
  };
  // Edit one file, index it incrementally, and compare with a fresh full index.
  const matchesFreshFull = async (
    options: RunIndexOptions,
    edit: () => void,
    snapshot: () => unknown,
  ) => {
    if (options.mode === "incremental") commitFixture();
    await indexProject();
    edit();
    await indexProject(options);
    const after = snapshot();
    rmSync(join(projectRoot, ".codemap"), { recursive: true, force: true });
    await indexProject();
    expect(after).toEqual(snapshot());
    return after;
  };

  it.each([
    ["incremental", { mode: "incremental" }],
    ["files", { mode: "files", files: ["relay.ts"] }],
  ] satisfies [string, RunIndexOptions][])(
    "a relay edit matches a fresh full index (%s)",
    async (_variant, options) => {
      write("a.ts", "export function x() {}");
      write("relay.ts", "export function x() {}");
      write("other.ts", 'export * from "./a";');
      write("barrel.ts", 'export * from "./relay"; export * from "./other";');
      write("consumer.ts", 'import { x } from "./barrel"; x();');
      const after = await matchesFreshFull(
        options,
        () => write("relay.ts", 'import { x } from "./a"; export { x };'),
        () => ({
          chains: query(
            "SELECT from_file, to_file, to_name, truncated FROM re_export_chains WHERE from_file IN ('relay.ts', 'barrel.ts') ORDER BY from_file",
          ),
          calls: query(
            "SELECT s.file_path, s.name FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id WHERE c.file_path = 'consumer.ts'",
          ),
        }),
      );
      expect(after).toMatchObject({
        calls: [{ file_path: "a.ts", name: "x" }],
      });
    },
  );

  it.each([
    ["incremental", { mode: "incremental" }],
    ["files", { mode: "files", files: ["lib/mixed.ts"] }],
  ] satisfies [string, RunIndexOptions][])(
    "adding require() beside a namespace import matches a fresh full index (%s)",
    async (_variant, options) => {
      write(
        "package.json",
        JSON.stringify({
          name: "graph-edges-fixture",
          exports: {
            "./sub": {
              import: "./lib/import.mjs",
              require: "./lib/require.cjs",
            },
          },
        }),
      );
      write("lib/import.mjs", "export function target() {}");
      write("lib/require.cjs", "exports.target = function target() {};");
      write(
        "lib/mixed.ts",
        'import * as NS from "graph-edges-fixture/sub";\nNS.target();',
      );
      const after = await matchesFreshFull(
        options,
        () =>
          write(
            "lib/mixed.ts",
            'import * as NS from "graph-edges-fixture/sub";\n' +
              'const required = require("graph-edges-fixture/sub");\n' +
              "void required;\nNS.target();",
          ),
        () =>
          query(
            "SELECT s.file_path FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id WHERE c.file_path = 'lib/mixed.ts' AND c.callee_name = 'NS.target'",
          ),
      );
      expect(after).toEqual([{ file_path: "lib/import.mjs" }]);
    },
  );

  it.each([
    ["export function x() {}", 'import { x } from "./a"; export { x };', "x"],
    [
      "export default function implementation() {}",
      'import d from "./a"; export { d as x };',
      "implementation",
    ],
  ])(
    "resolves star paths through a relay to the same binding",
    async (source, relay, target) => {
      write("a.ts", source);
      write("relay.ts", relay);
      write(
        "other.ts",
        target === "x"
          ? 'export * from "./a";'
          : 'export { default as x } from "./a";',
      );
      write("barrel.ts", 'export * from "./relay"; export * from "./other";');
      write("consumer.ts", 'import { x } from "./barrel"; x();');
      await indexProject();
      expect(
        query(
          "SELECT to_file, to_name, truncated FROM re_export_chains WHERE from_file = 'relay.ts'",
        ),
      ).toEqual([{ to_file: "a.ts", to_name: target, truncated: 0 }]);
      expect(
        query(
          "SELECT to_file, to_name, truncated FROM re_export_chains WHERE from_file = 'barrel.ts'",
        ),
      ).toEqual([{ to_file: "a.ts", to_name: target, truncated: 0 }]);
      expect(
        query(
          "SELECT s.file_path, s.name FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id WHERE c.file_path = 'consumer.ts'",
        ),
      ).toEqual([{ file_path: "a.ts", name: target }]);
    },
  );

  it.each([
    ["incremental", { mode: "incremental" }],
    ["files", { mode: "files", files: ["lib.ts"] }],
    ["incremental without Git history", { mode: "incremental" }],
  ] satisfies [string, RunIndexOptions][])(
    "matches a fresh full index after deleting the preferred star target (%s)",
    async (variant, options) => {
      write("lib.ts", "export function x() {}");
      write("lib/index.ts", "export function x() {}");
      write("barrel.ts", 'export * from "./lib";');
      write("consumer.ts", 'import { x } from "./barrel"; x();');
      if (variant === "incremental") {
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: projectRoot });
        git("init", "-q");
        git("add", ".");
        git(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.com",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-qm",
          "fixture",
        );
      }
      const snapshot = () => ({
        edges: query(
          "SELECT to_path FROM dependencies WHERE from_path = 'barrel.ts'",
        ),
        chains: query(
          "SELECT to_file, truncated FROM re_export_chains WHERE from_file = 'barrel.ts'",
        ),
        calls: query(
          "SELECT s.file_path FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id WHERE c.file_path = 'consumer.ts'",
        ),
      });
      await indexProject();
      expect(snapshot()).toEqual({
        edges: [{ to_path: "lib.ts" }],
        chains: [{ to_file: "lib.ts", truncated: 0 }],
        calls: [{ file_path: "lib.ts" }],
      });
      rmSync(join(projectRoot, "lib.ts"));
      const result = await indexProject(options);
      expect(result.mode).toBe(options.mode);
      const updated = snapshot();
      await indexProject();
      expect(updated).toEqual(snapshot());
      expect(updated).toEqual({
        edges: [{ to_path: "lib/index.ts" }],
        chains: [{ to_file: "lib/index.ts", truncated: 0 }],
        calls: [{ file_path: "lib/index.ts" }],
      });
    },
  );

  it("resolves a star export reached through a cyclic alias", async () => {
    write("barrel.ts", 'export * from "./relay"; export * from "./branch";');
    write("relay.ts", 'export * from "./bridge";');
    write("bridge.ts", 'export { x as z } from "./cycle";');
    write("cycle.ts", 'export * from "./middle";');
    write("middle.ts", 'export * from "./next"; export * from "./leaf";');
    write("next.ts", 'export * from "./branch";');
    write(
      "branch.ts",
      'export { z as x } from "./cycle"; export * from "./empty";',
    );
    write("empty.ts", "export {};");
    write("leaf.ts", "function x() {} export { x as z };");
    write("consumer.ts", 'import { z } from "./barrel"; z();');

    await indexProject();
    expect(
      query(
        "SELECT to_file, to_name, hops, truncated FROM re_export_chains WHERE from_file = 'barrel.ts' AND from_name = 'z'",
      ),
    ).toEqual([{ to_file: "leaf.ts", to_name: "x", hops: 9, truncated: 0 }]);
    expect(
      query(
        "SELECT s.file_path, s.name FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id WHERE c.file_path = 'consumer.ts' AND c.callee_name = 'z'",
      ),
    ).toEqual([{ file_path: "leaf.ts", name: "x" }]);
  });

  it.each(["cyclic", "acyclic"])("matches unpruned %s walks", async (shape) => {
    interface Step {
      file: string;
      name: string;
      hops: number;
    }
    const expected = new Map<string, ReExportChainRow>();
    for (const seed of [13, 37, 83, 151, 197, 257]) {
      let state = seed;
      const pick = (count: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return (state >>> 16) % count;
      };
      const files = Array.from({ length: 12 }, (_, i) => `g${seed}-${i}`);
      const graph = new Map(
        files.map((file, i) => [
          file,
          shape === "acyclic"
            ? {
                stars: files
                  .slice(i + 1)
                  .filter((_, offset) => offset === 0 || pick(3) === 0),
                local: i % 2 === 0 ? `n${pick(5)}` : undefined,
                alias:
                  i + 2 < files.length
                    ? { file: files[i + 1], name: "missing" }
                    : undefined,
              }
            : {
                stars: [
                  ...new Set([
                    files[(i + 1) % files.length],
                    files[pick(files.length)],
                  ]),
                ],
                local: `n${pick(5)}`,
                alias: {
                  file: files[pick(files.length)],
                  name: ["a", "n0", "n1", "n2", "n3", "n4"][pick(6)],
                },
              },
        ]),
      );
      for (const [file, { stars, local, alias }] of graph) {
        write(
          `${file}.ts`,
          [
            ...stars.map((target) => `export * from "./${target}";`),
            ...(local ? [`export const ${local} = 1;`] : []),
            ...(alias
              ? [`export { ${alias.name} as a } from "./${alias.file}";`]
              : []),
          ].join("\n"),
        );
      }

      for (const [fromFile, { local }] of graph) {
        // Star barrels expose names declared within ten hops.
        const reachable = new Set([fromFile]);
        let frontier = [fromFile];
        for (let hops = 0; hops < 10; hops++) {
          frontier = frontier
            .flatMap((file) => graph.get(file)?.stars ?? [])
            .filter((file) => !reachable.has(file) && reachable.add(file));
        }
        const names = new Set<string>();
        for (const file of reachable) {
          const node = graph.get(file);
          if (node?.alias) names.add("a");
          if (node?.local && node.local !== local) names.add(node.local);
        }
        for (const fromName of names) {
          const queue: Step[] = [{ file: fromFile, name: fromName, hops: 0 }];
          const visited = new Set<string>();
          const terminals = new Map<string, Step>();
          let cutoff: Step | undefined;
          for (const step of queue) {
            const { file, name, hops } = step;
            const key = `${file}/${name}`;
            if (visited.has(key)) continue;
            visited.add(key);
            const node = graph.get(file);
            if (!node) throw new Error(`Unknown fixture node ${file}`);
            if (node.local === name) {
              terminals.set(key, step);
            } else {
              const alias = name === "a" ? node.alias : undefined;
              const targets = alias
                ? [alias]
                : node.stars.map((file) => ({ file, name }));
              if (hops < 10) {
                queue.push(
                  ...targets.map((target) => ({ ...target, hops: hops + 1 })),
                );
              } else if (targets.length > 0) {
                cutoff ??= step;
              }
            }
          }
          if (terminals.size > 1) continue;
          const terminal = terminals.values().next().value;
          const end = cutoff ?? terminal ?? queue.at(-1);
          if (!end) throw new Error("Empty reference walk");
          expected.set(`${fromFile}.ts/${fromName}`, {
            from_file: `${fromFile}.ts`,
            from_name: fromName,
            to_file: `${end.file}.ts`,
            to_name: end.name,
            hops: end.hops,
            truncated: cutoff || !terminal ? 1 : 0,
          });
        }
      }
    }
    await indexProject();
    const actual = query<ReExportChainRow>(
      "SELECT from_file, from_name, to_file, to_name, hops, truncated FROM re_export_chains",
    );
    expect(
      new Map(actual.map((row) => [`${row.from_file}/${row.from_name}`, row])),
    ).toEqual(expected);
  });

  it("resolves all 4,000 names in a wide barrel", async () => {
    const exports = [];
    for (let i = 0; i < 200; i++) {
      exports.push(`export * from "./target${i}";`);
      write(
        `target${i}.ts`,
        Array.from(
          { length: 20 },
          (_, j) => `export const n${i}_${j} = 1;`,
        ).join("\n"),
      );
    }
    write("wide.ts", exports.join("\n"));
    await indexProject();
    expect(
      query(
        "SELECT COUNT(*) AS count FROM re_export_chains WHERE from_file = 'wide.ts' AND truncated = 0",
      ),
    ).toEqual([{ count: 4_000 }]);
  });

  it("resolves a wide barrel of external re-exports without replaying each branch", async () => {
    const exports = [];
    for (let i = 0; i < 200; i++) {
      exports.push(`export * from "./external${i}";`);
      write(
        `external${i}.ts`,
        `export { ${Array.from({ length: 20 }, (_, j) => `n${i}_${j}`).join(", ")} } from "external-package";`,
      );
    }
    write("wide.ts", exports.join("\n"));
    await indexProject();

    const db = openDb();
    try {
      let queuedSteps = 0;
      const chains = resolveReExportChains(db, (steps) => {
        queuedSteps += steps;
      });
      expect(
        chains.filter((chain) => chain.from_file === "wide.ts"),
      ).toHaveLength(4_000);
      expect(chains.every((chain) => chain.truncated === 1)).toBe(true);
      expect(queuedSteps).toBe(12_000);
    } finally {
      closeDb(db);
    }
  });

  it("bounds the star-route cache for barrels with heavily overlapping exports", async () => {
    // Every relay stars the same two leaves, and both leaves export the same
    // 2,500 names, so every name has two branches and resolves as ambiguous.
    const names = Array.from({ length: 2_500 }, (_, i) => `n${i}`);
    const leafSource = names
      .map((name) => `export const ${name} = 1;`)
      .join("\n");
    write("leaf0.ts", leafSource);
    write("leaf1.ts", leafSource);
    for (let relay = 0; relay < 40; relay++) {
      write(
        `relay${relay}.ts`,
        'export * from "./leaf0";\nexport * from "./leaf1";',
      );
    }
    write(
      "root.ts",
      Array.from(
        { length: 40 },
        (_, relay) => `export * from "./relay${relay}";`,
      ).join("\n"),
    );
    await indexProject();

    const db = openDb();
    try {
      let stats: StarRouteCacheStats | undefined;
      const chains = resolveReExportChains(db, undefined, (reported) => {
        stats = reported;
      });
      // Overlapping branches make every name ambiguous, so the pass emits no
      // chains at all: every retained or recomputed route was pure overhead.
      expect(chains).toHaveLength(0);
      if (!stats) throw new Error("re-export pass reported no cache stats");
      expect(stats.materializedBranchRefs).toBeLessThanOrEqual(
        STAR_ROUTE_CACHE_LIMITS.totalBranchRefs,
      );
      expect(stats.onDemandReachEntries).toBeLessThanOrEqual(
        STAR_ROUTE_CACHE_LIMITS.totalReachEntries,
      );
      expect(stats.onDemandBarrels).toBeGreaterThan(0);
    } finally {
      closeDb(db);
    }
  });

  it("routes on-demand star barrels to the same chains as the materialised tables", async () => {
    // Resolvable, non-ambiguous chains: each name has one terminal binding, so
    // dropping a name changes the rows instead of only the intermediate walk.
    write("leafA.ts", "export const alpha = 1;\nexport const beta = 2;");
    write("leafB.ts", "export const gamma = 3;\nexport const delta = 4;");
    write("mid.ts", 'export * from "./leafA";\nexport * from "./leafB";');
    write("mirror.ts", 'export * from "./leafA";');
    write("both.ts", 'export * from "./mid";\nexport * from "./mirror";');
    write(
      "top.ts",
      'export * from "./both";\nexport { alpha as renamed } from "./leafA";',
    );
    // Two branches that reach *different* declarations of one name: dropping a
    // branch turns an omitted ambiguous name into a row.
    write("leafC.ts", "export const alpha = 99;");
    write("conflict.ts", 'export * from "./leafA";\nexport * from "./leafC";');
    // Two branches whose walks end at different unresolved files: the row keeps
    // the first branch, so reordering the branches rewrites it.
    write("ext1.ts", 'export { tau } from "pkg-one";');
    write("ext2.ts", 'export { tau } from "pkg-two";');
    write("ordered.ts", 'export * from "./ext1";\nexport * from "./ext2";');
    await indexProject();

    const db = openDb();
    try {
      const eager = resolveReExportChains(db);
      // Two star branches, one binding: the eager pass materialises real tables.
      expect(eager).toContainEqual({
        from_file: "both.ts",
        from_name: "alpha",
        to_file: "leafA.ts",
        to_name: "alpha",
        hops: 2,
        truncated: 0,
      });
      expect(eager).toContainEqual({
        from_file: "top.ts",
        from_name: "alpha",
        to_file: "leafA.ts",
        to_name: "alpha",
        hops: 3,
        truncated: 0,
      });
      // The ambiguous name stays out, and the unresolved walk keeps branch one.
      expect(
        eager.filter(
          (chain) =>
            chain.from_file === "conflict.ts" && chain.from_name === "alpha",
        ),
      ).toEqual([]);
      expect(eager).toContainEqual({
        from_file: "ordered.ts",
        from_name: "tau",
        to_file: "ext1.ts",
        to_name: "tau",
        hops: 1,
        truncated: 1,
      });

      // Both on-demand flavours: file-indexed lookups, and the reach rescan the
      // pass falls back to once the index budget is spent.
      for (const starRouteCache of [
        { totalBranchRefs: 0 },
        { totalBranchRefs: 0, totalReachEntries: 0 },
      ]) {
        let stats: StarRouteCacheStats | undefined;
        const onDemand = resolveReExportChains(
          db,
          undefined,
          (reported) => {
            stats = reported;
          },
          { starRouteCache },
        );
        if (!stats) throw new Error("re-export pass reported no cache stats");
        // The seam put every star barrel on the on-demand path without touching
        // the production budget.
        expect(stats.materializedBranchRefs).toBe(0);
        expect(stats.onDemandBarrels).toBeGreaterThan(0);
        if (starRouteCache.totalReachEntries === 0) {
          // No index budget: every lookup rescans the reach lists instead.
          expect(stats.onDemandReachEntries).toBe(0);
        } else {
          expect(stats.onDemandReachEntries).toBeGreaterThan(0);
        }
        expect(onDemand).toEqual(eager);
      }
    } finally {
      closeDb(db);
    }
  });

  it.each(["untested-and-dead", "coverage-confirmed-dead"])(
    "%s ignores import tokens and keeps reads before them",
    async (recipe) => {
      write(
        "work.ts",
        "export function work() {}\nexport function unused() {}",
      );
      write(
        "consumer.ts",
        'consume(work); import { work as alias, work, unused\nas unusedAlias } from "./work";',
      );
      await indexProject();
      const sql = getQueryRecipeSql(recipe);
      if (!sql) throw new Error(`Unknown recipe: ${recipe}`);
      expect(query<{ name: string }>(sql).map((row) => row.name)).toEqual([
        "unused",
      ]);
    },
  );
});

describe("#276 namespace member calls bind to their member symbol", () => {
  beforeEach(() => {
    write(
      "src/ns.ts",
      [
        "export namespace Outer {",
        "  export function helper() {}",
        "  export function never() {}",
        "}",
      ].join("\n"),
    );
    write(
      "src/consumer.ts",
      [
        'import { Outer } from "./ns";',
        "namespace Local {",
        "  export function called() {}",
        "  export function uncalled() {}",
        "}",
        "Outer.helper();",
        "Local.called();",
      ].join("\n"),
    );
  });

  it.each(["untested-and-dead", "coverage-confirmed-dead"])(
    "%s keeps called namespace members out of the dead list",
    async (recipe) => {
      await indexProject();
      const sql = getQueryRecipeSql(recipe);
      if (!sql) throw new Error(`Unknown recipe: ${recipe}`);
      expect(
        query<{ name: string }>(sql)
          .map((row) => row.name)
          .sort(),
      ).toEqual(["never", "uncalled"]);
    },
  );

  it("binds imported and same-file member calls to the member symbol", async () => {
    await indexProject();
    expect(
      query(`
        SELECT c.callee_name, c.callee_resolution_kind,
               s.name AS target_name, s.file_path AS target_file
        FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id
        WHERE c.file_path = 'src/consumer.ts'
        ORDER BY c.line_start
      `),
    ).toEqual([
      {
        callee_name: "Outer.helper",
        callee_resolution_kind: "imported",
        target_name: "helper",
        target_file: "src/ns.ts",
      },
      {
        callee_name: "Local.called",
        callee_resolution_kind: "same-file",
        target_name: "called",
        target_file: "src/consumer.ts",
      },
    ]);
  });
});
