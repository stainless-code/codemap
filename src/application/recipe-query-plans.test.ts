import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { createSchema, MODULE_OBJECT_USES_DDL } from "../db";
import type { CodemapDatabase } from "../db";
import { openCodemapDatabase } from "../sqlite-db";

function withSchema(run: (db: CodemapDatabase) => void): void {
  const db = openCodemapDatabase(":memory:");
  try {
    createSchema(db);
    db.run(MODULE_OBJECT_USES_DDL);
    run(db);
  } finally {
    db.close();
  }
}

function tableAccess(
  db: CodemapDatabase,
  recipe: string,
  params: number,
  alias: string,
): string[] {
  const sql = readFileSync(
    new URL(`../../templates/recipes/${recipe}.sql`, import.meta.url),
    "utf8",
  );
  const steps = db
    .query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...Array(params).fill(null))
    .map((row) => row.detail)
    .filter((detail) =>
      new RegExp(`^(SEARCH|SCAN) ${alias}( |$)`).test(detail),
    );
  return [...new Set(steps)];
}

it("rename-preview starts at the symbol, not at all imports or bindings", () => {
  withSchema((db) => {
    const access = (alias: string) =>
      tableAccess(db, "rename-preview", 8, alias);
    expect(access("isp")).toEqual([
      "SEARCH isp USING INDEX idx_import_specifiers_import (import_id=?)",
    ]);
    expect(access("i")).toEqual([
      "SEARCH i USING COVERING INDEX idx_imports_resolved (resolved_path=?)",
    ]);
    expect(access("b")).toEqual([
      "SEARCH b USING INDEX idx_bindings_resolved (resolved_symbol_id=?)",
    ]);
  });
});

it("type-descendants looks up each base by name and file on a large index", () => {
  withSchema((db) => {
    db.run("ANALYZE");
    db.run(
      "INSERT INTO sqlite_stat1 VALUES ('type_heritage', 'idx_type_heritage_base', '20711 7 7')",
    );
    db.run("ANALYZE sqlite_schema");
    expect(tableAccess(db, "type-descendants", 4, "th")).toEqual([
      "SEARCH th USING INDEX idx_type_heritage_base_symbol (base_symbol_id=?)",
      "SEARCH th USING INDEX idx_type_heritage_base (base_simple_name=? AND base_file_path=?)",
      "SEARCH th USING INDEX idx_type_heritage_base (base_simple_name=?)",
    ]);
  });
});

it("deprecated-symbols looks up unresolved imports by name", () => {
  withSchema((db) => {
    db.run("ANALYZE");
    db.run(
      "INSERT INTO sqlite_stat1 VALUES ('import_specifiers', 'idx_import_specifiers_imported', '244277 12 2')",
    );
    db.run(
      "INSERT INTO sqlite_stat1 VALUES ('imports', 'idx_imports_resolved', '147552 4 1')",
    );
    db.run("ANALYZE sqlite_schema");
    const access = tableAccess(db, "deprecated-symbols", 1, "isp");
    expect(access).toContain(
      "SEARCH isp USING INDEX idx_import_specifiers_imported (imported_name=?)",
    );
    expect(tableAccess(db, "deprecated-symbols", 1, "i")).toContain(
      "SEARCH i USING INTEGER PRIMARY KEY (rowid=?)",
    );
  });
});

it.each([
  ["unimported-exports", 5],
  ["exported-functions-without-callers", 2],
])("%s looks up the files of a framework folder by path", (recipe, params) => {
  withSchema((db) => {
    expect(tableAccess(db, recipe, params, "p")).toContain(
      "SEARCH p USING COVERING INDEX sqlite_autoindex_files_1 (path>? AND path<?)",
    );
  });
});

it("symbols-by-crap-score looks up the coverage of each function", () => {
  withSchema((db) => {
    db.run("ANALYZE");
    db.run(
      `INSERT INTO sqlite_stat1 VALUES
         ('symbols', 'idx_symbols_name_covering', '187435 5 4 2 1 1 1 1 1 1'),
         ('coverage', 'coverage', '12434 5 1 1')`,
    );
    db.run("ANALYZE sqlite_schema");
    expect(tableAccess(db, "symbols-by-crap-score", 4, "c")).toEqual([
      "SEARCH c USING PRIMARY KEY (file_path=? AND name=? AND line_start=?)",
    ]);
  });
});
