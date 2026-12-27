import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, openDb } from "../db";
import { initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { markFullCoverage } from "./index-coverage";
import { assertSingleQueryStatement, enrichQueryError } from "./query-errors";
import {
  handleQuery,
  handleQueryRecipe,
  withPreparedQuery,
} from "./tool-handlers";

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
    hint: "There is no index. Run `codemap --full`.",
    built: false,
  },
  {
    name: "unknown column",
    sql: "SELECT paht FROM files",
    hint: "path",
    built: true,
  },
  {
    name: "removed column",
    sql: "SELECT s.TYPE_NAME FROM symbols s",
    hint: "This column was removed: `value_type`",
    built: true,
  },
  {
    name: "name of a removed column in another table",
    sql: "SELECT type_name FROM files",
    hint: "type_name. Use `codemap schema` to list columns.",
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
    name: "removed table jsdoc_tags",
    sql: "SELECT * FROM jsdoc_tags",
    hint: "`symbols.doc_comment`",
    built: true,
  },
  {
    name: "removed table source_fts",
    sql: "SELECT * FROM source_fts",
    hint: "the table `hits`",
    built: true,
  },
  {
    name: "removed table file_churn_ingest",
    sql: "SELECT * FROM file_churn_ingest",
    hint: "the setting `churn.file`",
    built: true,
  },
  {
    name: "removed table unresolved_calls",
    sql: "SELECT * FROM unresolved_calls",
    hint: "callee_resolution_kind = 'unresolved' AND is_method_call = 0",
    built: true,
  },
  {
    name: "removed table evented_calls, schema-qualified",
    sql: "SELECT * FROM main.Evented_Calls",
    hint: "no longer guesses calls",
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
    name: "dash banner over unknown column",
    sql: `--${"-".repeat(5000)}\nSELECT nosuchcolumn FROM files`,
    hint: "no such column",
    built: true,
  },
  {
    name: "unknown recipe",
    recipe: "exported-functions-without-caller",
    hint: "exported-functions-without-callers",
    built: true,
  },
];
for (const c of cases) {
  it(`CLI JSON and query tool name the fix for ${c.name}`, async () => {
    if (c.built) {
      const db = openDb();
      createTables(db);
      markFullCoverage(db);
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
    const tool = () =>
      c.recipe
        ? handleQueryRecipe({ recipe: c.recipe }, root)
        : handleQuery({ sql: c.sql! }, root);
    if (!c.built) {
      initCodemap(resolveCodemapConfig(root, { autoIndex: false }));
    }
    const result = await (c.built ? tool() : withPreparedQuery(tool));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(payload.error);
  });
}

it("sends an index built before rule packs to `codemap` instead of `codemap schema`", async () => {
  const db = openDb();
  createTables(db);
  markFullCoverage(db);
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

  const result = await handleQueryRecipe({ recipe: "rule-violations" }, root);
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
  it(`allows one SQLite statement: ${sql}`, async () => {
    expect((await handleQuery({ sql }, root)).ok).toBe(true);
  });
}

it("allows a ;-containing $name(...) parameter token", async () => {
  expect(
    (await handleQuery({ sql: "SELECT $value(a;b) AS result" }, root)).ok,
  ).toBe(true);
});

for (const sql of [
  "SELECT 1; -- comment\n SELECT 2",
  "SELECT 1; /* ; */ SELECT 2",
  "SELECT 'a;b'; SELECT 2",
  "SELECT $value(a;b); SELECT 2",
]) {
  it(`rejects a second statement: ${sql}`, async () => {
    const result = await handleQuery({ sql }, root);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("query_batch");
  });
}

for (const sql of ["; SELECT 1", ";;"]) {
  it(`allows leading semicolons: ${sql}`, () => {
    expect(() => assertSingleQueryStatement(sql)).not.toThrow();
  });
}

for (const table of ["banned_import_rules", "banned_call_rules"]) {
  it(`sends a missing ${table} to a rebuild, not to schema`, () => {
    const db = openDb();
    try {
      createTables(db);
      const message = enrichQueryError(`no such table: ${table}`, db);
      expect(message).toContain("Run `codemap` to rebuild the index");
      expect(message).not.toContain("codemap schema");
    } finally {
      closeDb(db);
    }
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
  const WITH_WRITE = "WITH x AS (SELECT 1) DELETE FROM t";

  it("translates both drivers' write refusals for ad-hoc WITH writes", () => {
    for (const message of [
      "This statement does not return data. Use run() instead",
      "attempt to write a readonly database",
    ]) {
      expect(
        enrichQueryError(message, undefined, WITH_WRITE, { adHoc: true }),
      ).toContain("read-only");
    }
  });

  it("keeps the driver words for non-ad-hoc and non-WITH statements", () => {
    const msg = "attempt to write a readonly database";
    expect(enrichQueryError(msg, undefined, WITH_WRITE)).toBe(msg);
    expect(
      enrichQueryError(msg, undefined, "SELECT * FROM files", { adHoc: true }),
    ).toBe(msg);
  });

  it("keeps a real disk I/O error unchanged, including for PRAGMA reads", () => {
    expect(
      enrichQueryError("disk I/O error", undefined, "SELECT * FROM files", {
        adHoc: true,
      }),
    ).toBe("disk I/O error");
    expect(
      enrichQueryError(
        "disk I/O error",
        undefined,
        "PRAGMA table_info(files)",
        {
          adHoc: true,
        },
      ),
    ).toBe("disk I/O error");
    expect(
      enrichQueryError(
        "unable to open database file",
        undefined,
        "PRAGMA journal_mode = DELETE",
        { adHoc: true },
      ),
    ).toBe("unable to open database file");
  });

  it("answers at once under a long dash-banner comment", () => {
    const sql = `--${"-".repeat(5000)}\nSELECT nosuchcolumn FROM files`;
    const start = Date.now();
    const out = enrichQueryError(
      "no such column: nosuchcolumn",
      undefined,
      sql,
      {
        adHoc: true,
      },
    );
    expect(Date.now() - start).toBeLessThan(1000);
    expect(out).toContain("no such column");
  });
});

it("too many values for a recipe's SQL say what each parameter needs", () => {
  const message = "Too many parameter values were provided";
  expect(enrichQueryError(message)).toStartWith(
    `${message}. The SQL needs one \`?\` for each parameter`,
  );
});
