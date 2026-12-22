import { describe, expect, it } from "bun:test";

import {
  createTables,
  insertFile,
  insertReferences,
  insertScopes,
  insertSymbols,
} from "../db";
import type { CodemapDatabase, ScopeRow, SymbolRow } from "../db";
import { extractFileData } from "../parser";
import { openCodemapDatabase } from "../sqlite-db";
import {
  persistBindings,
  rebuildBindings,
  resolveBindings,
} from "./bindings-engine";

function freshDb() {
  const db = openCodemapDatabase(":memory:");
  createTables(db);
  return db;
}

function file(db: ReturnType<typeof freshDb>, path: string) {
  insertFile(db, {
    path,
    content_hash: "h",
    size: 1,
    line_count: 1,
    language: "ts",
    last_modified: 0,
    indexed_at: 0,
  });
}

function sym(
  name: string,
  kind: string,
  extra: Partial<SymbolRow> = {},
): SymbolRow {
  return {
    file_path: "src/a.ts",
    name,
    kind,
    line_start: 1,
    line_end: 1,
    signature: kind === "namespace" ? `namespace ${name}` : name,
    is_exported: 1,
    is_default_export: 0,
    members: null,
    doc_comment: null,
    value: null,
    parent_name: null,
    visibility: null,
    scope_local_id: 0,
    ...extra,
  };
}

function scope(
  local_id: number,
  kind: ScopeRow["kind"],
  parent_local_id: number | null,
  owner_symbol_name: string | null = null,
  line_start = 1,
): ScopeRow {
  return {
    file_path: "src/a.ts",
    local_id,
    kind,
    parent_local_id,
    line_start,
    line_end: 1,
    owner_symbol_name,
  };
}

function bindingFor(db: ReturnType<typeof freshDb>, name: string) {
  const [row] = resolveBindings(db).filter((binding) => {
    const ref = db
      .query<{ name: string }>('SELECT name FROM "references" WHERE id = ?')
      .get(binding.reference_id);
    return ref?.name === name;
  });
  return row;
}

/** Database wrapper that records every statement a pass issues. */
function recordingDb(inner: CodemapDatabase) {
  const statements: { sql: string; params: number }[] = [];
  const db: CodemapDatabase = {
    run: (sql, params) => inner.run(sql, params),
    query: <T>(sql: string) => ({
      get: (...params: unknown[]) => inner.query<T>(sql).get(...params),
      all: (...params: unknown[]) => {
        statements.push({ sql, params: params.length });
        return inner.query<T>(sql).all(...params);
      },
    }),
    transaction: <T>(fn: () => T) => inner.transaction(fn),
    close: () => inner.close(),
  };
  return { db, statements };
}

describe("resolveBindings declaration spaces", () => {
  it.each([
    { label: "the augmentation first", localFirst: false },
    { label: "the local namespace first", localFirst: true },
  ])(
    "prefers a file-local namespace over a global augmentation with $label",
    ({ localFirst }) => {
      const db = freshDb();
      try {
        file(db, "src/a.ts");
        // `declare global { namespace API {} }` and a file-local `namespace API`
        // both sit at module scope: the parser resets an augmentation body to 0,
        // so only the signature tells the two declaration spaces apart.
        insertSymbols(db, [
          localFirst
            ? sym("API", "namespace", { line_start: 1 })
            : sym("API", "namespace", {
                line_start: 1,
                signature: "global namespace API",
              }),
          localFirst
            ? sym("API", "namespace", {
                line_start: 4,
                signature: "global namespace API",
              })
            : sym("API", "namespace", { line_start: 4 }),
        ]);
        insertScopes(db, [scope(0, "module", null)]);
        insertReferences(db, [
          {
            file_path: "src/a.ts",
            name: "API",
            line_start: 6,
            column_start: 0,
            column_end: 3,
            kind: "value",
            scope_local_id: 0,
            is_write: 0,
          },
        ]);
        const localId = localFirst ? 1 : 2;
        expect(bindingFor(db, "API")?.resolved_symbol_id).toBe(localId);
      } finally {
        db.close();
      }
    },
  );

  it("keeps a namespace from winning a bare type lookup", () => {
    const db = freshDb();
    try {
      file(db, "src/a.ts");
      // `namespace Model { export interface Item {} }` + `interface Model {}`:
      // the annotation names the interface, not the namespace.
      insertSymbols(db, [
        sym("Model", "namespace", { line_start: 1 }),
        sym("Model", "interface", { line_start: 3 }),
      ]);
      insertScopes(db, [scope(0, "module", null)]);
      insertReferences(db, [
        {
          file_path: "src/a.ts",
          name: "Model",
          line_start: 5,
          column_start: 0,
          column_end: 5,
          kind: "type",
          scope_local_id: 0,
          is_write: 0,
        },
      ]);
      expect(bindingFor(db, "Model")?.resolved_symbol_id).toBe(2);
    } finally {
      db.close();
    }
  });

  it("does not bind a bare type reference to a namespace", () => {
    const db = freshDb();
    try {
      file(db, "src/a.ts");
      // `Model` names no type: a namespace creates a namespace name, and a
      // type reference looks in the type space only.
      const data = extractFileData(
        "/proj/src/a.ts",
        "namespace Model {\n  export interface Item {}\n}\ntype Alias = Model;\n",
        "src/a.ts",
      );
      insertSymbols(db, data.symbols);
      insertScopes(db, data.scopes);
      insertReferences(db, data.references);
      expect(bindingFor(db, "Model")).toMatchObject({
        resolved_symbol_id: null,
        resolution_kind: "unresolved",
      });
    } finally {
      db.close();
    }
  });

  it("binds the root of a qualified type name in the type space (#383)", () => {
    const db = freshDb();
    try {
      file(db, "src/a.ts");
      // `interface Model {}` + `namespace Model { export interface Item {} }`:
      // one lookup rule for both, so `Model.Item`'s root takes the interface
      // like a bare `Model` does. Telling the two apart is #383.
      const data = extractFileData(
        "/proj/src/a.ts",
        "interface Model {}\nnamespace Model {\n  export interface Item {}\n}\ntype Declared = Model;\ntype Qualified = Model.Item;\n",
        "src/a.ts",
      );
      insertSymbols(db, data.symbols);
      insertScopes(db, data.scopes);
      insertReferences(db, data.references);
      const bindings = resolveBindings(db);
      const refs = db
        .query<{ id: number; line_start: number }>(
          'SELECT id, line_start FROM "references" WHERE name = ?',
        )
        .all("Model");
      const kindAt = (line: number) => {
        const id = refs.find((ref) => ref.line_start === line)?.id;
        const symbolId = bindings.find(
          (binding) => binding.reference_id === id,
        )?.resolved_symbol_id;
        return db
          .query<{ kind: string }>("SELECT kind FROM symbols WHERE id = ?")
          .get(symbolId ?? 0)?.kind;
      };
      expect(kindAt(5)).toBe("interface");
      expect(kindAt(6)).toBe("interface");
    } finally {
      db.close();
    }
  });

  it("reads member references in the same statement as the reference rows", () => {
    const inner = freshDb();
    try {
      file(inner, "src/a.ts");
      insertSymbols(inner, [sym("Model", "namespace", { line_start: 1 })]);
      insertScopes(inner, [scope(0, "module", null)]);
      insertReferences(inner, [
        {
          file_path: "src/a.ts",
          name: "Model",
          line_start: 5,
          column_start: 0,
          column_end: 5,
          kind: "type",
          scope_local_id: 0,
          is_write: 0,
        },
        {
          file_path: "src/a.ts",
          name: "Item",
          line_start: 5,
          column_start: 6,
          column_end: 10,
          kind: "member",
          scope_local_id: 0,
          is_write: 0,
        },
      ]);
      const { db, statements } = recordingDb(inner);
      resolveBindings(db);
      // Member references are not bindings, so one statement reads the rows.
      expect(
        statements.filter((statement) =>
          statement.sql.includes('FROM "references"'),
        ),
      ).toHaveLength(1);
    } finally {
      inner.close();
    }
  });

  it("chunks the scoped file list instead of one statement per file", () => {
    const inner = freshDb();
    try {
      file(inner, "src/a.ts");
      insertSymbols(inner, [sym("Model", "namespace", { line_start: 1 })]);
      insertScopes(inner, [scope(0, "module", null)]);
      insertReferences(inner, [
        {
          file_path: "src/a.ts",
          name: "Model",
          line_start: 5,
          column_start: 0,
          column_end: 5,
          kind: "value",
          scope_local_id: 0,
          is_write: 0,
        },
      ]);
      // Two chunks plus one of paths: a per-file statement would issue more
      // than one query per path.
      const paths = ["src/a.ts"];
      for (let i = 0; paths.length <= 800; i++)
        paths.push(`src/generated/file-${i}.ts`);
      const { db, statements } = recordingDb(inner);
      expect(resolveBindings(db, paths)).toHaveLength(1);
      expect(statements.length).toBeLessThan(paths.length);
      expect(Math.max(...statements.map((s) => s.params))).toBeLessThanOrEqual(
        400,
      );
    } finally {
      inner.close();
    }
  });
});

describe("rebuildBindings", () => {
  it("stores the same rows in pages as in one pass", () => {
    const inner = freshDb();
    try {
      file(inner, "src/a.ts");
      insertSymbols(inner, [sym("f", "function"), sym("T", "interface")]);
      insertScopes(inner, [scope(0, "module", null)]);
      const names = ["f", "T", "missing", "f", "console", "T", "f"];
      insertReferences(
        inner,
        names.map((name, index) => ({
          file_path: "src/a.ts",
          name,
          line_start: index + 2,
          line_end: index + 2,
          column_start: 0,
          column_end: name.length,
          scope_local_id: 0,
          kind: index === 3 ? "member" : name === "T" ? "type" : "value",
          is_write: 0,
        })),
      );
      const stored = () =>
        inner.query("SELECT * FROM bindings ORDER BY reference_id").all();
      persistBindings(inner, resolveBindings(inner));
      const expected = stored();
      expect(expected).toHaveLength(6);

      for (const pageRows of [1, 2, 3, 6, 7, 100]) {
        const { db, statements } = recordingDb(inner);
        rebuildBindings(db, pageRows);
        expect(stored()).toEqual(expected);
        const reads = statements.filter(({ sql }) =>
          sql.includes('FROM "references"'),
        );
        expect(reads).toHaveLength(Math.ceil(6 / pageRows) + 1);
      }
    } finally {
      inner.close();
    }
  });
});
