#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  loadBindingIndexContext,
  rebuildBindings,
} from "../../../src/application/bindings-engine";
import { resolveCalls } from "../../../src/application/call-resolver";
import {
  persistTypeHeritageResolution,
  resolveTypeHeritage,
} from "../../../src/application/heritage-resolver";
import { createExternalImportCheck } from "../../../src/application/resolution-coverage";
import type { CodemapDatabase } from "../../../src/db";
import { openCodemapDatabase } from "../../../src/sqlite-db";
import { indexRows } from "../../../src/test-helpers/index-rows";

const USAGE = `usage: bun rust/tasks/names/shake.ts <names program> <index.db> <folder> <first seed> <seconds>

Takes a few files of an index, changes their rows at random, and lets both
versions work out the names and calls. Code that nobody writes on purpose shows
differences that thousands of files don't. Exit code 1 if a row differs.`;

const [program, source, folder, firstSeed, seconds] = process.argv.slice(2);
if (seconds === undefined) {
  console.error(USAGE);
  process.exit(2);
}
const CLEAR = readFileSync(
  join(import.meta.dir, "../../crates/codemap_names/tests/clear.sql"),
  "utf8",
).replace("call_rows", "calls");
const FILES = 60;
const TABLES = ["bindings", "type_heritage", "calls", "call_sources"];

/** The same numbers for the same seed. */
function createRandom(seed: number): (below: number) => number {
  let state = seed * 2_654_435_761 + 1;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** `$other` is another row of the table, `$file` any path, `$name` any name of the file. */
const CHANGES: readonly (readonly [table: string, change: string])[] = [
  ["symbols", "name = $name"],
  ["symbols", "name = $name, scope_local_id = 0"],
  ["symbols", "scope_local_id = 0, is_exported = 1"],
  ["symbols", "scope_local_id = $other.scope_local_id"],
  ["symbols", "is_exported = 1 - is_exported"],
  ["symbols", "is_default_export = 1 - is_default_export"],
  ["symbols", "kind = $other.kind"],
  ["symbols", "kind = 'class', name = $name"],
  ["symbols", "kind = 'interface', name = $name"],
  [
    "symbols",
    'kind = \'enum\', members = \'[{"name":"A","value":1.5},{"name":"b","value":"get"}]\'',
  ],
  ["symbols", "kind = 'function', body_line_count = NULL, scope_local_id = 0"],
  ["symbols", "kind = 'function', body_line_count = 3"],
  ["symbols", "kind = 'namespace', signature = 'declare global {'"],
  ["symbols", "kind = 'namespace', signature = 'declare module \"x\"'"],
  ["symbols", "kind = 'namespace', signature = 'namespace x'"],
  ["symbols", "kind = 'method', class_scope_id = $other.class_scope_id"],
  ["symbols", "kind = 'setter', name = $name"],
  ["symbols", "class_scope_id = $other.class_scope_id, name = $other.name"],
  ["symbols", "value_type = $other.value_type"],
  [
    "symbols",
    "value_type = $other.value_type, class_scope_id = $other.class_scope_id",
  ],
  [
    "symbols",
    'value_type = \'[{"type":"\' || $name || \'","without":["\' || $name || \'"]},"await"]\'',
  ],
  ["symbols", "value_type = '[\"' || $name || '\",\"new\"]'"],
  [
    "symbols",
    "value_type = '[\"' || $name || '\",[\"' || $name || '\"],\".' || $name || '\"]'",
  ],
  ["symbols", "value_type = '[{\"argument\":[\"' || $name || '\"]}]'"],
  ["symbols", "value_type = '[{\"constructs\":[\"' || $name || '\"]}]'"],
  [
    "symbols",
    "value_type = '{\"' || $name || '\":[\"' || $name || '\"],\"then\":\"' || $name || '\"}'",
  ],
  ["symbols", "value_type = '\"' || $name || '\"'"],
  ["scopes", "kind = 'namespace', owner_symbol_name = $name"],
  ["scopes", "parent_local_id = local_id / 2 WHERE local_id > 0"],
  ["imports", "resolved_path = $file"],
  ["imports", "resolved_path = NULL"],
  ["imports", "source = $other.source"],
  [
    "imports",
    "kind = 'require', specifiers = '[\"* as ' || $name || '\"]', resolved_path = $file",
  ],
  [
    "imports",
    "kind = 'require', specifiers = '[\"' || $name || '\"]', resolved_path = NULL",
  ],
  ["import_specifiers", "import_id = NULL"],
  ["import_specifiers", "local_name = $name"],
  ["import_specifiers", "imported_name = '*', kind = 'namespace'"],
  ["import_specifiers", "imported_name = 'default'"],
  [
    "import_specifiers",
    "imported_name = $other.imported_name, local_name = $name",
  ],
  ["import_specifiers", "is_type_only = 1"],
  ["exports", "is_type_only = 1 - is_type_only"],
  ["exports", "name = 'default'"],
  ["exports", "name = $name"],
  [
    "exports",
    "name = '*', is_re_export = 1, re_export_source = './x', re_export_resolved_path = $file",
  ],
  [
    "exports",
    "is_re_export = 1, re_export_source = './x', re_export_resolved_path = $file",
  ],
  [
    "exports",
    "is_re_export = 1, re_export_source = './x', re_export_resolved_path = $file, re_export_imported_name = $name",
  ],
  ["exports", "re_export_resolved_path = NULL"],
  ["references", "scope_local_id = $other.scope_local_id"],
  ["references", "unindexed_scope_local_id = scope_local_id"],
  ["references", "is_qualifier = 1"],
  ["references", "kind = 'type'"],
  ["references", "name = $name"],
  ["type_heritage", "base_simple_name = $name"],
  ["type_heritage", "base_simple_name = 'default'"],
  ["type_heritage", "base_qualified_name = $name || '.' || base_simple_name"],
  [
    "type_heritage",
    "base_qualified_name = $name || '.' || $name || '.' || base_simple_name",
  ],
  ["type_heritage", "relation = 'extends', child_kind = 'class'"],
  ["type_heritage", "child_scope_local_id = $other.child_scope_local_id"],
  ["type_heritage", "child_class_scope_id = $other.child_class_scope_id"],
  ["calls", "callee_name = $name || '.' || $name, is_method_call = 1"],
  [
    "calls",
    "callee_name = 'this.' || $name, is_method_call = 1, this_class_scope_id = $other.this_class_scope_id",
  ],
  [
    "calls",
    "callee_name = 'super.' || $name, is_method_call = 1, this_class_scope_id = $other.this_class_scope_id",
  ],
  [
    "calls",
    "callee_name = $name || '.' || $name || '.' || $name, is_method_call = 1",
  ],
  [
    "calls",
    "callee_name = $name || '[\"' || $name || '\"]', is_method_call = 1, receiver_type = '[\"' || $name || '\"]'",
  ],
  ["calls", "callee_name = $name || '[' || $name || ']', is_method_call = 1"],
  [
    "calls",
    "callee_name = $name || '[' || $name || '.' || $name || ']', is_method_call = 1",
  ],
  ["calls", "receiver_type = $other.receiver_type, is_method_call = 1"],
  ["calls", "this_is_static = 1 - this_is_static"],
  ["calls", "callee_name = $name"],
  ["calls", "scope_local_id = $other.scope_local_id"],
];

function takeFiles(db: CodemapDatabase, random: (below: number) => number) {
  const files = db
    .query<{ path: string }>("SELECT path FROM files ORDER BY path")
    .all()
    .map(({ path }) => path);
  // Neighbours import each other.
  const start = random(files.length);
  const kept = files.slice(start, start + FILES);
  db.run("CREATE TEMP TABLE kept AS SELECT value AS path FROM json_each(?)", [
    JSON.stringify(kept),
  ]);
  for (const { name, file } of db
    .query<{ name: string; file: string }>(
      `SELECT m.name, k."from" AS file FROM sqlite_master m, pragma_foreign_key_list(m.name) k
       WHERE m.type = 'table' AND k."table" = 'files'`,
    )
    .all()) {
    db.run(
      `DELETE FROM "${name}" WHERE ${file} NOT IN (SELECT path FROM temp.kept)`,
    );
  }
  db.run("DELETE FROM files WHERE path NOT IN (SELECT path FROM temp.kept)");
}

function shake(db: CodemapDatabase, random: (below: number) => number) {
  const pathColumn = (table: string) =>
    table === "type_heritage" ? "child_file_path" : "file_path";
  const rounds = 40 + random(400);
  for (let i = 0; i < rounds; i++) {
    const [table, change] = CHANGES[random(CHANGES.length)]!;
    const file = pathColumn(table);
    const count = db
      .query<{ c: number }>(`SELECT COUNT(*) AS c FROM "${table}"`)
      .get()!.c;
    if (count === 0) continue;
    const isScope = table === "scopes";
    const key = isScope ? "local_id" : "id";
    const row = db
      .query<{ key: number; file: string }>(
        `SELECT ${key} AS key, ${file} AS file FROM "${table}" ORDER BY ${file}, ${key} LIMIT 1 OFFSET ?`,
      )
      .get(random(count))!;
    const [set, condition] = change.split(" WHERE ");
    const sql = set!
      .replaceAll(
        /\$other\.(\w+)/g,
        (_, column: string) =>
          `(SELECT ${column} FROM "${table}" WHERE ${file} = :file AND ${column} IS NOT NULL ORDER BY ${key} LIMIT 1 OFFSET ${random(8)})`,
      )
      .replaceAll(
        "$file",
        () =>
          `(SELECT path FROM files ORDER BY path LIMIT 1 OFFSET ${random(FILES)})`,
      )
      .replaceAll(
        "$name",
        () =>
          `COALESCE((SELECT name FROM ${random(3) > 0 ? "symbols" : "exports"} WHERE ${random(4) > 0 ? "file_path = :file" : "1"} ORDER BY id LIMIT 1 OFFSET ${random(12)}), 'x')`,
      )
      .replaceAll(":file", `'${row.file.replaceAll("'", "''")}'`);
    try {
      db.run(
        `UPDATE "${table}" SET ${sql} WHERE ${key} = ${row.key} AND ${file} = '${row.file.replaceAll("'", "''")}'${condition ? ` AND ${condition}` : ""}`,
      );
    } catch (error) {
      // `NOT NULL`, where the file has no other row.
      if (!String(error).includes("NOT NULL")) throw error;
    }
  }
}

function link(db: CodemapDatabase): void {
  const index = loadBindingIndexContext(db);
  rebuildBindings(db, index);
  persistTypeHeritageResolution(db, resolveTypeHeritage(db));
  resolveCalls(db, { wholeIndex: index });
}

const only = (rows: Record<string, string[]>) =>
  TABLES.map((table) => rows[table]);

const isLibrary = createExternalImportCheck({ root: null, tsconfigPath: null });
const until = performance.now() + Number(seconds) * 1000;
const at = (name: string) => join(folder!, `${firstSeed}-${name}`);
let seed = Number(firstSeed);
let rows = 0;
let different = 0;
const kinds = new Map<string, number>();
const base = at("base.db");
copyFileSync(source!, base);

for (; performance.now() < until; seed++) {
  const random = createRandom(seed);
  const expected = at("expected.db");
  const actual = at("actual.db");
  for (const end of ["", "-wal", "-shm"]) {
    rmSync(expected + end, { force: true });
  }
  if ((seed - Number(firstSeed)) % 8 === 0) {
    // Taking files out of a large index is the slow part.
    rmSync(at("few.db"), { force: true });
    copyFileSync(base, at("few.db"));
    const few = openCodemapDatabase(at("few.db"));
    few.run("PRAGMA foreign_keys = OFF");
    few.run("PRAGMA journal_mode = DELETE");
    few.transaction(() => takeFiles(few, random))();
    few.run("VACUUM");
    few.close();
  }
  copyFileSync(at("few.db"), expected);
  const db = openCodemapDatabase(expected);
  db.run("PRAGMA foreign_keys = OFF");
  db.run("PRAGMA journal_mode = DELETE");
  db.transaction(() => {
    for (const sql of CLEAR.split(/;\s*$/m)) if (sql.trim()) db.run(sql);
    shake(db, random);
  })();
  link(db);
  const libraries = db
    .query<{ file_path: string; source: string }>(
      `SELECT file_path, source FROM imports
       UNION SELECT file_path, source FROM import_specifiers`,
    )
    .all()
    .filter((row) => isLibrary({ ...row, resolved_path: null }));
  writeFileSync(
    at("libraries.jsonl"),
    libraries
      .map(
        ({ file_path, source }) => `${JSON.stringify([file_path, source])}\n`,
      )
      .join(""),
  );
  for (const { kind, count } of db
    .query<{ kind: string; count: number }>(
      "SELECT callee_resolution_kind AS kind, COUNT(*) AS count FROM calls GROUP BY 1",
    )
    .all()) {
    kinds.set(kind, (kinds.get(kind) ?? 0) + count);
  }
  const should = only(indexRows(db));
  db.close();

  const run = spawnSync(program!, [expected, actual, at("libraries.jsonl")]);
  if (run.status !== 0) {
    console.log(`seed ${seed}: ${run.stderr.toString() || run.signal}`);
    different++;
    continue;
  }
  const other = openCodemapDatabase(actual, true);
  const is = only(indexRows(other));
  other.close();
  rows += should.reduce((sum, table) => sum + (table?.length ?? 0), 0);
  for (const [index, table] of TABLES.entries()) {
    const [a, b] = [should[index]!, is[index]!];
    const known = new Set(b);
    const missing = a.filter((row) => !known.has(row));
    if (missing.length === 0 && a.length === b.length) continue;
    different++;
    console.log(`seed ${seed}: ${table}, ${missing.length} rows`);
    const wanted = new Set(a);
    if (missing[0]) console.log(`  - ${missing[0].slice(0, 900)}`);
    const extra = b.find((row) => !wanted.has(row));
    if (extra) console.log(`  + ${extra.slice(0, 900)}`);
  }
  if (different > 5) break;
}
console.log(
  `seeds ${firstSeed} to ${seed - 1}: ${different} different, ${rows} rows, calls ${JSON.stringify(Object.fromEntries(kinds))}`,
);
process.exit(different > 0 ? 1 : 0);
