import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, openDb } from "../db";
import { initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { enrichQueryError } from "./query-errors";
import { handleQuery, handleQueryRecipe } from "./tool-handlers";

installCodemapTestTeardown();
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "query-errors-"));
  initCodemap(resolveCodemapConfig(root, undefined));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cases = [
  {
    name: "missing index",
    sql: "SELECT * FROM files",
    hint: "Run `codemap`",
    built: false,
  },
  {
    name: "unknown column",
    sql: "SELECT paht FROM files",
    hint: "path",
    built: true,
  },
  {
    name: "unknown column in a schema-qualified table",
    sql: "SELECT paht FROM main.files",
    hint: "path",
    built: true,
  },
  {
    name: "unknown column in a comma join",
    sql: "SELECT naem FROM files, symbols",
    hint: "name",
    built: true,
  },
  {
    name: "unknown column in a JOIN without aliases",
    sql: "SELECT naem FROM files JOIN symbols",
    hint: "name",
    built: true,
  },
  {
    name: "unknown table",
    sql: "SELECT * FROM symbls",
    hint: "symbols",
    built: true,
  },
  {
    name: "multiple statements",
    sql: "SELECT 1; SELECT 2",
    hint: "query_batch",
    built: true,
  },
  {
    name: "CTE that writes",
    sql: "WITH x AS (SELECT 1) INSERT INTO files(path) SELECT * FROM x",
    hint: "read-only",
    built: true,
  },
  {
    name: "writing pragma assignment",
    sql: "PRAGMA user_version = 9",
    hint: "read-only",
    built: true,
  },
  {
    name: "writing pragma journal_mode",
    sql: "PRAGMA journal_mode = DELETE",
    hint: "read-only",
    built: true,
  },
  {
    name: "writing pragma setter form",
    sql: "PRAGMA journal_mode(DELETE)",
    hint: "read-only",
    built: true,
  },
  {
    name: "unknown recipe",
    recipe: "untested-and-dea",
    hint: "untested-and-dead",
    built: true,
  },
];
for (const c of cases) {
  it(`CLI JSON and query tool name the fix for ${c.name}`, async () => {
    if (c.built) {
      const db = openDb();
      createTables(db);
      closeDb(db);
    }
    const args = c.recipe ? ["--recipe", c.recipe] : [c.sql!];
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../index.ts"),
        "query",
        "--no-auto-index",
        "--json",
        ...args,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, CODEMAP_ROOT: root },
      },
    );
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(1);
    const payload = JSON.parse(out);
    expect(payload.error).toContain(c.hint);
    if (c.name === "multiple statements")
      expect(payload.error).toContain("codemap query batch --stdin");
    if (c.name === "unknown column")
      expect(payload.error).not.toContain("build the index");
    if (c.recipe) expect(payload.error).toContain("codemap recipes <term>");
    const result = c.recipe
      ? handleQueryRecipe({ recipe: c.recipe }, root)
      : handleQuery({ sql: c.sql! }, root);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(payload.error);
  });
}

it("sends an index built before rule packs to `codemap` instead of `codemap schema`", async () => {
  const db = openDb();
  createTables(db);
  // Same SCHEMA_VERSION, no rule-pack tables: `schemaNeedsRebuild` says the
  // index is current, so `--no-auto-index` reads it as-is.
  db.run("DROP TABLE banned_import_rules");
  db.run("DROP TABLE banned_call_rules");
  closeDb(db);

  const proc = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../index.ts"),
      "query",
      "--no-auto-index",
      "--json",
      "--recipe",
      "rule-violations",
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CODEMAP_ROOT: root },
    },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(1);
  const payload = JSON.parse(out);
  expect(payload.error).toContain("no such table: banned_");
  expect(payload.error).toContain("Run `codemap` to rebuild the index");
  expect(payload.error).not.toContain("codemap schema");

  const result = handleQueryRecipe({ recipe: "rule-violations" }, root);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBe(payload.error);
});

for (const sql of [
  "SELECT 1;",
  "SELECT 1; -- trailing ; comment",
  "SELECT 1; /* trailing ; comment */ ",
  "SELECT 'a;b'",
  'SELECT 1 AS "a;b"',
  "SELECT 1 -- ; SELECT 2",
  "SELECT /* ; SELECT 2 */ 1",
  "SELECT 'it''s;a'",
  "SELECT 1 AS [a;b]",
  "SELECT 1 AS `a;b`",
  "SELECT 1; -- comment\rstill a comment",
]) {
  it(`allows one SQLite statement: ${sql}`, () => {
    expect(handleQuery({ sql }, root).ok).toBe(true);
  });
}

it("allows a ;-containing $name(...) parameter token", () => {
  expect(handleQuery({ sql: "SELECT $value(a;b) AS result" }, root).ok).toBe(
    true,
  );
});

for (const sql of [
  "SELECT 1; -- comment\n SELECT 2",
  "SELECT 1; /* ; */ SELECT 2",
  "SELECT 'a;b'; SELECT 2",
  "SELECT $value(a;b); SELECT 2",
]) {
  it(`rejects a second statement: ${sql}`, () => {
    const result = handleQuery({ sql }, root);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("query_batch");
  });
}

for (const [args, json] of [
  [["--json", "--format", "text", "--recipe", "nope"], false],
  [["--format", "json", "--recipe", "nope"], true],
  [["--json", "--recipe", "nope"], true],
] as const) {
  it(`unknown-recipe error format follows output precedence: ${args.join(" ")}`, async () => {
    const proc = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "../index.ts"),
        "--root",
        root,
        "query",
        ...args,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err] = [
      await new Response(proc.stdout).text(),
      await new Response(proc.stderr).text(),
    ];
    await proc.exited;
    if (json) expect(JSON.parse(out)).toHaveProperty("error");
    else {
      expect(out.trim()).toBe("");
      expect(err).toContain("unknown recipe");
    }
  });
}

describe("read-only driver-error translation", () => {
  it("translates both drivers' write refusals", () => {
    for (const message of [
      "This statement does not return data. Use run() instead",
      "attempt to write a readonly database",
    ]) {
      expect(
        enrichQueryError(
          message,
          undefined,
          "WITH x AS (SELECT 1) DELETE FROM t",
        ),
      ).toContain("read-only");
    }
  });

  it("translates pragma journal writes by either driver text", () => {
    for (const message of ["disk I/O error", "unable to open database file"]) {
      expect(
        enrichQueryError(message, undefined, "PRAGMA journal_mode = DELETE"),
      ).toContain("read-only");
    }
  });

  it("keeps a real disk I/O error of a SELECT unchanged", () => {
    expect(
      enrichQueryError("disk I/O error", undefined, "SELECT * FROM files"),
    ).toBe("disk I/O error");
    expect(
      enrichQueryError(
        "unable to open database file",
        undefined,
        "SELECT * FROM files",
      ),
    ).toBe("unable to open database file");
  });
});
