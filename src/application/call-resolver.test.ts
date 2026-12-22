import { describe, expect, it } from "bun:test";

import {
  createIndexes,
  createTables,
  getMeta,
  insertCalls,
  insertExports,
  insertFile,
  insertImportsWithSpecifiers,
  insertReferences,
  insertScopes,
  insertSymbols,
} from "../db";
import type { SymbolRow } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import {
  calleeBindingName,
  FILE_REFERENCES_SQL,
  META_UNRESOLVED_CALLS_RESIDUAL as META_KEY,
  resolveCalls,
  scopeLocalIdForLine,
} from "./call-resolver";

function freshDb() {
  const db = openCodemapDatabase(":memory:");
  createTables(db);
  return db;
}

function sym(
  file_path: string,
  name: string,
  kind: string,
  extra?: Partial<SymbolRow>,
): SymbolRow {
  return {
    file_path,
    name,
    kind,
    line_start: 1,
    line_end: 3,
    signature: name,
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

function seedFile(db: ReturnType<typeof freshDb>, path: string, hash = "h") {
  insertFile(db, {
    path,
    content_hash: hash,
    size: 1,
    line_count: 20,
    language: "ts",
    last_modified: 0,
    indexed_at: 0,
  });
}

describe("calleeBindingName", () => {
  it("returns simple identifiers unchanged", () => {
    expect(calleeBindingName("createClient")).toBe("createClient");
  });

  it("uses the terminal segment for member chains", () => {
    expect(calleeBindingName("target.ping")).toBe("ping");
    expect(calleeBindingName("this.run")).toBe("run");
  });
});

describe("resolveCalls", () => {
  it("resolves imported callees to module-level symbols", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/lib/util.ts");
      seedFile(db, "src/consumer.ts");
      insertSymbols(db, [sym("src/lib/util.ts", "helper", "function")]);
      insertExports(db, [
        {
          file_path: "src/lib/util.ts",
          name: "helper",
          kind: "function",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 3,
          column_start: 0,
          column_end: 0,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./lib/util",
            resolved_path: "src/lib/util.ts",
            specifiers: "helper",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./lib/util",
            imported_name: "helper",
            local_name: "helper",
            line: 1,
            column_start: 0,
            column_end: 6,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertScopes(db, [
        {
          file_path: "src/consumer.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 20,
          owner_symbol_name: null,
        },
        {
          file_path: "src/consumer.ts",
          local_id: 1,
          kind: "function",
          parent_local_id: 0,
          line_start: 5,
          line_end: 12,
          owner_symbol_name: "run",
        },
      ]);
      insertCalls(db, [
        {
          file_path: "src/consumer.ts",
          caller_name: "run",
          caller_scope: "run",
          callee_name: "helper",
          line_start: 8,
          column_start: 2,
          column_end: 8,
        },
      ]);

      const stats = resolveCalls(db);
      expect(stats).toEqual({ total: 1, resolved: 1, unresolved: 0 });
      expect(
        db
          .query<{
            callee_symbol_id: number | null;
            callee_resolution_kind: string;
          }>(
            "SELECT callee_symbol_id, callee_resolution_kind FROM calls WHERE id = 1",
          )
          .get(),
      ).toMatchObject({
        callee_resolution_kind: "imported",
      });
      expect(
        (
          db.query("SELECT COUNT(*) AS n FROM unresolved_calls").get() as {
            n: number;
          }
        ).n,
      ).toBe(0);
      expect(getMeta(db, META_KEY)).toBe("0");
    } finally {
      db.close();
    }
  });

  it("queues unresolved sites when callee has no binding", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/a.ts");
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "function",
          parent_local_id: 0,
          line_start: 2,
          line_end: 8,
          owner_symbol_name: "main",
        },
      ]);
      insertCalls(db, [
        {
          file_path: "src/a.ts",
          caller_name: "main",
          caller_scope: "main",
          callee_name: "missingFn",
          line_start: 5,
          column_start: 4,
          column_end: 13,
        },
      ]);

      const stats = resolveCalls(db);
      expect(stats).toEqual({ total: 1, resolved: 0, unresolved: 1 });
      const row = db
        .query<{ callee_resolution_kind: string }>(
          "SELECT callee_resolution_kind FROM calls",
        )
        .get();
      expect(row?.callee_resolution_kind).toBe("unresolved");
      expect(
        (
          db
            .query<{ callee_name: string }>(
              "SELECT callee_name FROM unresolved_calls",
            )
            .get() as { callee_name: string }
        ).callee_name,
      ).toBe("missingFn");
      expect(getMeta(db, META_KEY)).toBe("1");
    } finally {
      db.close();
    }
  });

  it("sets meta residual from global queue count after scoped pass", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/a.ts");
      seedFile(db, "src/b.ts");
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
        {
          file_path: "src/b.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
      ]);
      insertCalls(db, [
        {
          file_path: "src/a.ts",
          caller_name: "fn",
          caller_scope: "fn",
          callee_name: "missingA",
          line_start: 3,
          column_start: 0,
          column_end: 8,
        },
        {
          file_path: "src/b.ts",
          caller_name: "fn",
          caller_scope: "fn",
          callee_name: "missingB",
          line_start: 3,
          column_start: 0,
          column_end: 8,
        },
      ]);
      resolveCalls(db);
      expect(getMeta(db, META_KEY)).toBe("2");
      resolveCalls(db, { filePaths: ["src/a.ts"] });
      expect(getMeta(db, META_KEY)).toBe("2");
    } finally {
      db.close();
    }
  });

  it("keeps the earlier results when a pass fails", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/a.ts");
      insertSymbols(db, [sym("src/a.ts", "known", "function")]);
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
      ]);
      insertCalls(
        db,
        ["known", "missingFn"].map((callee_name, i) => ({
          file_path: "src/a.ts",
          caller_name: "fn",
          caller_scope: "fn",
          callee_name,
          line_start: 4 + i,
          column_start: 0,
          column_end: 8,
        })),
      );
      const stored = () => [
        db
          .query(
            "SELECT callee_name, callee_symbol_id, callee_resolution_kind FROM calls ORDER BY id",
          )
          .all(),
        db.query("SELECT callee_name FROM unresolved_calls").all(),
      ];
      resolveCalls(db);
      const before = stored();
      expect(before).toEqual([
        [
          {
            callee_name: "known",
            callee_symbol_id: expect.any(Number),
            callee_resolution_kind: "same-file",
          },
          {
            callee_name: "missingFn",
            callee_symbol_id: null,
            callee_resolution_kind: "unresolved",
          },
        ],
        [{ callee_name: "missingFn" }],
      ]);

      db.run(
        "CREATE TRIGGER fail_pass BEFORE INSERT ON unresolved_calls BEGIN SELECT RAISE(ABORT, 'stopped'); END",
      );
      expect(() => resolveCalls(db)).toThrow("stopped");

      expect(stored()).toEqual(before);
    } finally {
      db.close();
    }
  });

  it("skips method calls without queuing false import matches", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/a.ts");
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "function",
          parent_local_id: 0,
          line_start: 2,
          line_end: 8,
          owner_symbol_name: "run",
        },
      ]);
      insertCalls(db, [
        {
          file_path: "src/a.ts",
          caller_name: "run",
          caller_scope: "run",
          callee_name: "target.ping",
          line_start: 5,
          column_start: 0,
          column_end: 4,
          is_method_call: 1,
        },
      ]);
      resolveCalls(db);
      expect(
        (
          db
            .query<{ kind: string | null }>(
              "SELECT callee_resolution_kind AS kind FROM calls",
            )
            .get() as { kind: string | null }
        ).kind,
      ).toBeNull();
      expect(
        (
          db.query("SELECT COUNT(*) AS n FROM unresolved_calls").get() as {
            n: number;
          }
        ).n,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it("selects the namespace member implementation over its overloads", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/ns.ts");
      seedFile(db, "src/consumer.ts");
      insertScopes(db, [
        {
          file_path: "src/ns.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
        {
          file_path: "src/ns.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 2,
          line_end: 6,
          owner_symbol_name: "Calc",
        },
        {
          file_path: "src/consumer.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
      ]);
      insertSymbols(db, [
        sym("src/ns.ts", "Calc", "namespace", {
          line_start: 2,
          scope_local_id: 0,
        }),
        // Overload signatures expose no body; the implementation follows.
        sym("src/ns.ts", "parse", "function", {
          line_start: 3,
          scope_local_id: 1,
        }),
        sym("src/ns.ts", "parse", "function", {
          line_start: 5,
          scope_local_id: 1,
          body_line_count: 1,
        }),
      ]);
      insertExports(db, [
        {
          file_path: "src/ns.ts",
          name: "Calc",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          line_start: 2,
          line_end: 6,
          column_start: 17,
          column_end: 21,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            resolved_path: "src/ns.ts",
            specifiers: "Calc",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            imported_name: "Calc",
            local_name: "Calc",
            line: 1,
            column_start: 9,
            column_end: 13,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertCalls(db, [
        {
          file_path: "src/consumer.ts",
          caller_name: "run",
          caller_scope: "run",
          callee_name: "Calc.parse",
          line_start: 3,
          column_start: 0,
          column_end: 10,
          is_method_call: 1,
        },
      ]);

      resolveCalls(db);
      const resolved = db
        .query<{ callee_symbol_id: number | null }>(
          `SELECT c.callee_symbol_id FROM calls c`,
        )
        .get();
      const implementation = db
        .query<{ id: number }>(
          "SELECT id FROM symbols WHERE name = 'parse' AND body_line_count IS NOT NULL",
        )
        .get();
      expect(resolved?.callee_symbol_id).toBe(implementation?.id);
    } finally {
      db.close();
    }
  });

  it("keeps the namespace overload when no implementation is indexed", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/ns.ts");
      seedFile(db, "src/consumer.ts");
      insertScopes(db, [
        {
          file_path: "src/ns.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
        {
          file_path: "src/ns.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 2,
          line_end: 4,
          owner_symbol_name: "Calc",
        },
        {
          file_path: "src/consumer.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
      ]);
      insertSymbols(db, [
        sym("src/ns.ts", "Calc", "namespace", {
          line_start: 2,
          scope_local_id: 0,
        }),
        sym("src/ns.ts", "parse", "function", {
          line_start: 3,
          scope_local_id: 1,
        }),
      ]);
      insertExports(db, [
        {
          file_path: "src/ns.ts",
          name: "Calc",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          line_start: 2,
          line_end: 4,
          column_start: 17,
          column_end: 21,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            resolved_path: "src/ns.ts",
            specifiers: "Calc",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            imported_name: "Calc",
            local_name: "Calc",
            line: 1,
            column_start: 9,
            column_end: 13,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertCalls(db, [
        {
          file_path: "src/consumer.ts",
          caller_name: "run",
          caller_scope: "run",
          callee_name: "Calc.parse",
          line_start: 3,
          column_start: 0,
          column_end: 10,
          is_method_call: 1,
        },
      ]);

      resolveCalls(db);
      const resolved = db
        .query<{ callee_symbol_id: number | null }>(
          `SELECT c.callee_symbol_id FROM calls c`,
        )
        .get();
      const signature = db
        .query<{ id: number }>(
          "SELECT id FROM symbols WHERE name = 'parse' AND body_line_count IS NULL",
        )
        .get();
      expect(resolved?.callee_symbol_id).toBe(signature?.id);
    } finally {
      db.close();
    }
  });

  it("scoped resolve only touches listed files", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/a.ts");
      seedFile(db, "src/b.ts");
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
        {
          file_path: "src/b.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: null,
        },
      ]);
      insertCalls(db, [
        {
          file_path: "src/a.ts",
          caller_name: "fn",
          caller_scope: "fn",
          callee_name: "unknownA",
          line_start: 3,
          column_start: 0,
          column_end: 8,
        },
        {
          file_path: "src/b.ts",
          caller_name: "fn",
          caller_scope: "fn",
          callee_name: "unknownB",
          line_start: 3,
          column_start: 0,
          column_end: 8,
        },
      ]);
      resolveCalls(db);
      resolveCalls(db, { filePaths: ["src/a.ts"] });

      expect(
        (
          db
            .query<{ n: number }>(
              "SELECT COUNT(*) AS n FROM unresolved_calls WHERE file_path = 'src/a.ts'",
            )
            .get() as { n: number }
        ).n,
      ).toBe(1);
      expect(
        (
          db
            .query<{ callee_resolution_kind: string }>(
              "SELECT callee_resolution_kind FROM calls WHERE file_path = 'src/b.ts'",
            )
            .get() as { callee_resolution_kind: string }
        ).callee_resolution_kind,
      ).toBe("unresolved");
      expect(
        (
          db
            .query<{ n: number }>(
              "SELECT COUNT(*) AS n FROM unresolved_calls WHERE file_path = 'src/b.ts'",
            )
            .get() as { n: number }
        ).n,
      ).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("scopeLocalIdForLine", () => {
  it("picks the innermost scope containing the line", () => {
    const db = freshDb();
    try {
      seedFile(db, "src/a.ts");
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 20,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "function",
          parent_local_id: 0,
          line_start: 5,
          line_end: 15,
          owner_symbol_name: "inner",
        },
      ]);
      expect(scopeLocalIdForLine(db, "src/a.ts", 10)).toBe(2);
      expect(scopeLocalIdForLine(db, "src/a.ts", 1)).toBe(0);
    } finally {
      db.close();
    }
  });
});

it("reads a file's references by file on a database without statistics", () => {
  const db = freshDb();
  try {
    createIndexes(db);
    const plan = db
      .query<{ detail: string }>(`EXPLAIN QUERY PLAN ${FILE_REFERENCES_SQL}`)
      .all("a.ts");
    expect(plan[0]!.detail).toContain("idx_references_file (file_path=?");
  } finally {
    db.close();
  }
});

it("disambiguates same-line scopes by the call token's reference (minified layout)", () => {
  const db = freshDb();
  try {
    seedFile(db, "src/min.ts");
    // Two functions on one line, each with its own `helper` local; only the
    // reference at the call token's column says which scope a call is in.
    insertScopes(db, [
      {
        file_path: "src/min.ts",
        local_id: 0,
        kind: "module",
        parent_local_id: null,
        line_start: 1,
        line_end: 1,
        owner_symbol_name: null,
      },
      {
        file_path: "src/min.ts",
        local_id: 1,
        kind: "function",
        parent_local_id: 0,
        line_start: 1,
        line_end: 1,
        owner_symbol_name: "first",
      },
      {
        file_path: "src/min.ts",
        local_id: 2,
        kind: "function",
        parent_local_id: 0,
        line_start: 1,
        line_end: 1,
        owner_symbol_name: "second",
      },
    ]);
    insertSymbols(db, [
      sym("src/min.ts", "first", "function", { scope_local_id: 0 }),
      sym("src/min.ts", "second", "function", { scope_local_id: 0 }),
      sym("src/min.ts", "helper", "function", { scope_local_id: 1 }),
      sym("src/min.ts", "helper", "function", { scope_local_id: 2 }),
    ]);
    insertReferences(db, [
      {
        file_path: "src/min.ts",
        name: "helper",
        line_start: 1,
        column_start: 20,
        column_end: 26,
        kind: "value",
        scope_local_id: 1,
        is_write: 0,
      },
      {
        file_path: "src/min.ts",
        name: "helper",
        line_start: 1,
        column_start: 60,
        column_end: 66,
        kind: "value",
        scope_local_id: 2,
        is_write: 0,
      },
    ]);
    insertCalls(db, [
      {
        file_path: "src/min.ts",
        caller_name: "first",
        caller_scope: "first",
        callee_name: "helper",
        line_start: 1,
        column_start: 20,
        column_end: 26,
        is_method_call: 0,
      },
      {
        file_path: "src/min.ts",
        caller_name: "second",
        caller_scope: "second",
        callee_name: "helper",
        line_start: 1,
        column_start: 60,
        column_end: 66,
        is_method_call: 0,
      },
    ]);
    const stats = resolveCalls(db);
    expect(stats).toEqual({ total: 2, resolved: 2, unresolved: 0 });
    const rows = db
      .query<{ id: number; callee_symbol_id: number }>(
        "SELECT id, callee_symbol_id FROM calls ORDER BY id",
      )
      .all();
    const scopeOf = (id: number) =>
      (
        db
          .query<{ scope_local_id: number }>(
            "SELECT scope_local_id FROM symbols WHERE id = ?",
          )
          .get(id) as { scope_local_id: number }
      ).scope_local_id;
    expect(rows.map((r) => scopeOf(r.callee_symbol_id))).toEqual([1, 2]);
  } finally {
    db.close();
  }
});
