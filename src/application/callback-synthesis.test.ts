import { describe, expect, it } from "bun:test";

import {
  closeDb,
  createSchema,
  insertCalls,
  insertComponents,
  insertEventedCalls,
  insertExports,
  insertFile,
  insertImportSpecifiers,
  insertImports,
  insertSymbols,
} from "../db";
import type { CodemapDatabase, EventedCallRow, SymbolRow } from "../db";
import type { ParsedJsxElement } from "../extractors/jsx";
import { openCodemapDatabase } from "../sqlite-db";
import { synthesizeCallbackCalls } from "./callback-synthesis";
import { persistJsxElementsAndAttributes } from "./jsx-persist";

function seedMinimalReactFile(db: CodemapDatabase) {
  insertFile(db, {
    path: "src/Parent.tsx",
    content_hash: "p",
    size: 1,
    line_count: 20,
    language: "tsx",
    last_modified: 0,
    indexed_at: 0,
  });
  insertFile(db, {
    path: "src/Child.tsx",
    content_hash: "c",
    size: 1,
    line_count: 10,
    language: "tsx",
    last_modified: 0,
    indexed_at: 0,
  });
  insertSymbols(db, [
    {
      file_path: "src/Parent.tsx",
      name: "Parent",
      kind: "function",
      line_start: 1,
      line_end: 15,
      signature: "function Parent()",
      is_exported: 1,
      is_default_export: 0,
      members: null,
      doc_comment: null,
      value: null,
      parent_name: null,
      visibility: null,
      complexity: null,
      name_column_start: 0,
      name_column_end: 0,
      scope_local_id: 0,
    },
  ]);
  insertComponents(db, [
    {
      file_path: "src/Parent.tsx",
      name: "Parent",
      props_type: null,
      hooks_used: "[]",
      is_default_export: 0,
    },
    {
      file_path: "src/Child.tsx",
      name: "Child",
      props_type: null,
      hooks_used: "[]",
      is_default_export: 0,
    },
  ]);
  const elements: ParsedJsxElement[] = [
    {
      file_path: "src/Parent.tsx",
      component_name: "Child",
      line_start: 5,
      line_end: 5,
      column_start: 10,
      column_end: 17,
      is_self_closing: 1,
      is_fragment: 0,
      namespace_prefix: null,
      children_count: 0,
      is_lowercase: 0,
      _local_id: 1,
      _parent_local_id: null,
    },
  ];
  persistJsxElementsAndAttributes(db, elements, []);
  insertImports(db, [
    {
      file_path: "src/Parent.tsx",
      source: "./Child",
      resolved_path: "src/Child.tsx",
      specifiers: '["Child"]',
      is_type_only: 0,
      line_number: 1,
    },
  ]);
}

describe("synthesizeCallbackCalls", () => {
  it("inserts JSX parent→child heuristic edge when enabled", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedMinimalReactFile(db);

      const astBefore = db
        .query<{ n: number }>("SELECT COUNT(*) AS n FROM calls")
        .get() as { n: number };
      expect(astBefore.n).toBe(0);

      const result = synthesizeCallbackCalls(db);
      expect(result.jsxEdges).toBe(1);

      const row = db
        .query<{
          provenance: string;
          caller_name: string;
          callee_name: string;
        }>("SELECT provenance, caller_name, callee_name FROM calls")
        .get() as {
        provenance: string;
        caller_name: string;
        callee_name: string;
      };
      expect(row.provenance).toBe("heuristic");
      expect(row.caller_name).toBe("Parent");
      expect(row.callee_name).toBe("Child");
    } finally {
      closeDb(db);
    }
  });

  it("does not duplicate an existing ast edge for the same caller/callee", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedMinimalReactFile(db);
      insertCalls(db, [
        {
          file_path: "src/Parent.tsx",
          caller_name: "Parent",
          caller_scope: "Parent",
          callee_name: "Child",
          line_start: 5,
          column_start: 10,
          column_end: 17,
          provenance: "ast",
        },
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.jsxEdges).toBe(0);
      expect(result.skippedDuplicate).toBe(1);
      expect(
        (
          db.query<{ n: number }>("SELECT COUNT(*) AS n FROM calls").get() as {
            n: number;
          }
        ).n,
      ).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("matches child component via import resolved_path, not homonyms elsewhere", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedMinimalReactFile(db);
      insertFile(db, {
        path: "src/OtherButton.tsx",
        content_hash: "o",
        size: 1,
        line_count: 5,
        language: "tsx",
        last_modified: 0,
        indexed_at: 0,
      });
      insertComponents(db, [
        {
          file_path: "src/OtherButton.tsx",
          name: "Child",
          props_type: null,
          hooks_used: "[]",
          is_default_export: 0,
        },
      ]);
      insertImports(db, [
        {
          file_path: "src/Parent.tsx",
          source: "./Child",
          resolved_path: "src/Child.tsx",
          specifiers: '["Child"]',
          is_type_only: 0,
          line_number: 1,
        },
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.jsxEdges).toBe(1);
      const row = db
        .query<{ callee_name: string }>(
          "SELECT callee_name FROM calls WHERE provenance = 'heuristic'",
        )
        .get() as { callee_name: string };
      expect(row.callee_name).toBe("Child");
    } finally {
      closeDb(db);
    }
  });

  it("clears prior heuristic rows on re-run for a scoped file", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedMinimalReactFile(db);
      synthesizeCallbackCalls(db);
      synthesizeCallbackCalls(db, { filePaths: ["src/Parent.tsx"] });
      expect(
        (
          db.query<{ n: number }>("SELECT COUNT(*) AS n FROM calls").get() as {
            n: number;
          }
        ).n,
      ).toBe(1);
    } finally {
      closeDb(db);
    }
  });
});

function seedSourceFile(db: CodemapDatabase, path: string) {
  insertFile(db, {
    path,
    content_hash: path,
    size: 1,
    line_count: 20,
    language: "ts",
    last_modified: 0,
    indexed_at: 0,
  });
}

function symbolRow(
  path: string,
  name: string,
  overrides: Partial<SymbolRow> = {},
): SymbolRow {
  return {
    file_path: path,
    name,
    kind: "function",
    line_start: 1,
    line_end: 1,
    signature: `function ${name}()`,
    is_exported: 0,
    is_default_export: 0,
    members: null,
    doc_comment: null,
    value: null,
    parent_name: null,
    visibility: null,
    complexity: null,
    name_column_start: 0,
    name_column_end: 0,
    scope_local_id: 0,
    ...overrides,
  };
}

function eventedRow(
  row: Pick<
    EventedCallRow,
    "file_path" | "method" | "receiver" | "event_name" | "caller_name"
  > &
    Partial<EventedCallRow>,
): EventedCallRow {
  return {
    handler_name: null,
    handler_kind: null,
    receiver_key: row.receiver,
    receiver_import: null,
    caller_scope: row.caller_name,
    line_start: 1,
    column_start: 0,
    column_end: 1,
    scope_local_id: 1,
    ...row,
  };
}

function registrationRow(
  row: Pick<
    EventedCallRow,
    "file_path" | "receiver" | "event_name" | "caller_name"
  > &
    Partial<EventedCallRow>,
): EventedCallRow {
  return eventedRow({ method: "on", ...row });
}

function emitRow(
  row: Pick<
    EventedCallRow,
    "file_path" | "receiver" | "event_name" | "caller_name"
  > &
    Partial<EventedCallRow>,
): EventedCallRow {
  return eventedRow({
    method: "emit",
    handler_name: null,
    handler_kind: null,
    ...row,
  });
}

function seedNamedImport(
  db: CodemapDatabase,
  filePath: string,
  source: string,
  resolvedPath: string,
  importedName: string,
  localName = importedName,
) {
  insertImports(db, [
    {
      file_path: filePath,
      source,
      resolved_path: resolvedPath,
      specifiers: JSON.stringify([importedName]),
      is_type_only: 0,
      line_number: 1,
    },
  ]);
  const importRow = db
    .query<{ id: number }>(
      "SELECT id FROM imports WHERE file_path = ? AND source = ?",
    )
    .get(filePath, source);
  insertImportSpecifiers(db, [
    {
      file_path: filePath,
      import_id: importRow!.id,
      source,
      line: 1,
      column_start: 9,
      column_end: 9 + localName.length,
      imported_name: importedName,
      local_name: localName,
      kind: "named",
      is_type_only: 0,
      import_index: 0,
    },
  ]);
}

describe("synthesizeCallbackCalls (EventEmitter)", () => {
  it("inserts a heuristic edge from a matching emit site to its handler", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertSymbols(db, [symbolRow("src/bus.ts", "onReady")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ready",
          handler_name: "onReady",
          handler_kind: "identifier",
          caller_name: "registerReady",
          line_start: 5,
          column_start: 12,
          column_end: 14,
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ready",
          caller_name: "publishReady",
          line_start: 9,
          column_start: 12,
          column_end: 16,
        }),
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.emitterEdges).toBe(1);
      expect(result.jsxEdges).toBe(0);

      const row = db
        .query<{
          file_path: string;
          caller_name: string;
          caller_scope: string;
          callee_name: string;
          line_start: number;
          column_start: number;
          provenance: string;
        }>("SELECT * FROM calls WHERE provenance = 'heuristic'")
        .get()!;
      expect(row).toMatchObject({
        file_path: "src/bus.ts",
        caller_name: "publishReady",
        caller_scope: "publishReady",
        callee_name: "onReady",
        line_start: 9,
        column_start: 12,
        provenance: "heuristic",
      });
    } finally {
      closeDb(db);
    }
  });

  it("matches addListener and once registrations", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertSymbols(db, [
        symbolRow("src/bus.ts", "onAdded"),
        symbolRow("src/bus.ts", "onOnce"),
      ]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          method: "addListener",
          receiver: "emitter",
          event_name: "added",
          handler_name: "onAdded",
          handler_kind: "identifier",
          caller_name: "registerAdded",
        }),
        registrationRow({
          file_path: "src/bus.ts",
          method: "once",
          receiver: "emitter",
          event_name: "once",
          handler_name: "onOnce",
          handler_kind: "identifier",
          caller_name: "registerOnce",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "added",
          caller_name: "publishAdded",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "once",
          caller_name: "publishOnce",
        }),
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.emitterEdges).toBe(2);
    } finally {
      closeDb(db);
    }
  });

  it("produces no edge for a different event name or receiver", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertSymbols(db, [symbolRow("src/bus.ts", "onReady")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ready",
          handler_name: "onReady",
          handler_kind: "identifier",
          caller_name: "registerReady",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "other",
          caller_name: "publishOther",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "otherEmitter",
          event_name: "ready",
          caller_name: "publishReady",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("attributes an inline handler to its enclosing caller and skips module-level inline handlers", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "inline",
          handler_kind: "inline",
          caller_name: "wireInline",
        }),
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "module-inline",
          handler_kind: "inline",
          caller_name: "<module>",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "inline",
          caller_name: "fireInline",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "module-inline",
          caller_name: "fireModuleInline",
        }),
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.emitterEdges).toBe(1);
      const row = db
        .query<{ callee_name: string }>(
          "SELECT callee_name FROM calls WHERE provenance = 'heuristic'",
        )
        .get()!;
      expect(row.callee_name).toBe("wireInline");
    } finally {
      closeDb(db);
    }
  });

  it("keeps a module-level identifier registration in the same file", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertSymbols(db, [symbolRow("src/bus.ts", "onReady")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ready",
          handler_name: "onReady",
          handler_kind: "identifier",
          caller_name: "<module>",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ready",
          caller_name: "publishReady",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(1);
      expect(heuristicEdges(db)).toEqual([
        {
          file_path: "src/bus.ts",
          caller_name: "publishReady",
          callee_name: "onReady",
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("keeps a module-level identifier registration across files", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSharedBus(db);
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [symbolRow("src/producer.ts", "onPing")]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "bus",
          receiver_key: "import:bus",
          receiver_import: "bus",
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "<module>",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_key: "import:bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(1);
      expect(heuristicEdges(db)).toEqual([
        {
          file_path: "src/consumer.ts",
          caller_name: "publishPing",
          callee_name: "onPing",
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("skips identifier handlers that do not resolve to a function symbol or import", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ghost",
          handler_name: "ghostHandler",
          handler_kind: "identifier",
          caller_name: "registerGhost",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ghost",
          caller_name: "publishGhost",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("matches the same imported emitter binding across files", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/events.ts");
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [
        symbolRow("src/events.ts", "bus", {
          kind: "const",
          is_exported: 1,
        }),
        symbolRow("src/producer.ts", "onPing"),
      ]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "registerPing",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
          line_start: 7,
        }),
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.emitterEdges).toBe(1);
      const row = db
        .query<{ file_path: string; caller_name: string; callee_name: string }>(
          "SELECT file_path, caller_name, callee_name FROM calls WHERE provenance = 'heuristic'",
        )
        .get()!;
      expect(row).toEqual({
        file_path: "src/consumer.ts",
        caller_name: "publishPing",
        callee_name: "onPing",
      });
    } finally {
      closeDb(db);
    }
  });

  it("matches aliased imports of the same binding across files", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/events.ts");
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [
        symbolRow("src/events.ts", "bus", { kind: "const", is_exported: 1 }),
        symbolRow("src/producer.ts", "onPing"),
      ]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events",
        "src/events.ts",
        "bus",
        "events",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "events",
          receiver_import: "events",
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "registerPing",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("does not match emitters imported from different modules", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/events-a.ts");
      seedSourceFile(db, "src/events-b.ts");
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [
        symbolRow("src/events-a.ts", "bus", {
          kind: "const",
          is_exported: 1,
        }),
        symbolRow("src/events-b.ts", "bus", {
          kind: "const",
          is_exported: 1,
        }),
        symbolRow("src/producer.ts", "onPing"),
      ]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events-a",
        "src/events-a.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events-b",
        "src/events-b.ts",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "registerPing",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("refreshes edges filed under an out-of-scope emitting file", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/events.ts");
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [
        symbolRow("src/events.ts", "bus", { kind: "const", is_exported: 1 }),
        symbolRow("src/producer.ts", "onPing"),
      ]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "registerPing",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
        }),
      ]);
      insertCalls(db, [
        {
          file_path: "src/consumer.ts",
          caller_name: "publishPing",
          caller_scope: "publishPing",
          callee_name: "staleHandler",
          line_start: 1,
          column_start: 0,
          column_end: 1,
          provenance: "heuristic",
        },
      ]);

      synthesizeCallbackCalls(db, { filePaths: ["src/producer.ts"] });

      const rows = db
        .query<{ callee_name: string }>(
          "SELECT callee_name FROM calls WHERE provenance = 'heuristic' ORDER BY callee_name",
        )
        .all();
      expect(rows.map((row) => row.callee_name)).toEqual(["onPing"]);
    } finally {
      closeDb(db);
    }
  });

  it("does not duplicate an existing ast edge for the same caller/callee", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertSymbols(db, [symbolRow("src/bus.ts", "onReady")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ready",
          handler_name: "onReady",
          handler_kind: "identifier",
          caller_name: "registerReady",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "ready",
          caller_name: "publishReady",
        }),
      ]);
      insertCalls(db, [
        {
          file_path: "src/bus.ts",
          caller_name: "publishReady",
          caller_scope: "publishReady",
          callee_name: "onReady",
          line_start: 9,
          column_start: 0,
          column_end: 1,
          provenance: "ast",
        },
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.emitterEdges).toBe(0);
      expect(result.skippedDuplicate).toBe(1);
    } finally {
      closeDb(db);
    }
  });
});

function seedSharedBus(db: CodemapDatabase) {
  seedSourceFile(db, "src/events.ts");
  insertSymbols(db, [
    symbolRow("src/events.ts", "bus", { kind: "const", is_exported: 1 }),
  ]);
}

function heuristicEdges(db: CodemapDatabase) {
  return db
    .query<{ file_path: string; caller_name: string; callee_name: string }>(
      `SELECT file_path, caller_name, callee_name
       FROM calls WHERE provenance = 'heuristic'
       ORDER BY file_path, caller_name, callee_name`,
    )
    .all();
}

describe("synthesizeCallbackCalls (EventEmitter) — incremental parity", () => {
  it("keeps every edge of an emitting file when one registration file is re-indexed", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSharedBus(db);
      seedSourceFile(db, "src/producer-b.ts");
      seedSourceFile(db, "src/producer-c.ts");
      seedSourceFile(db, "src/consumer.ts");
      seedNamedImport(
        db,
        "src/producer-b.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/producer-c.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      insertSymbols(db, [
        symbolRow("src/producer-b.ts", "onB"),
        symbolRow("src/producer-c.ts", "onC"),
      ]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer-b.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "tick",
          handler_name: "onB",
          handler_kind: "identifier",
          caller_name: "registerB",
        }),
        registrationRow({
          file_path: "src/producer-c.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "tick",
          handler_name: "onC",
          handler_kind: "identifier",
          caller_name: "registerC",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "tick",
          caller_name: "publishTick",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(2);
      expect(heuristicEdges(db).map((row) => row.callee_name)).toEqual([
        "onB",
        "onC",
      ]);

      // Re-index of producer-b.ts: its handler is renamed, so the emitting
      // file is still reached through the surviving registration.
      db.run("DELETE FROM evented_calls WHERE file_path = 'src/producer-b.ts'");
      insertSymbols(db, [symbolRow("src/producer-b.ts", "onB2")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer-b.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "tick",
          handler_name: "onB2",
          handler_kind: "identifier",
          caller_name: "registerB",
        }),
      ]);
      synthesizeCallbackCalls(db, { filePaths: ["src/producer-b.ts"] });

      const incremental = heuristicEdges(db);
      expect(incremental.map((row) => row.callee_name)).toEqual([
        "onB2",
        "onC",
      ]);

      // The incremental result must equal a fresh full synthesis.
      synthesizeCallbackCalls(db);
      expect(heuristicEdges(db)).toEqual(incremental);
    } finally {
      closeDb(db);
    }
  });

  it("rebuilds same-file edges of an out-of-scope emitting file too", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSharedBus(db);
      seedSourceFile(db, "src/bus.ts");
      seedSourceFile(db, "src/other.ts");
      seedNamedImport(db, "src/bus.ts", "./events", "src/events.ts", "bus");
      seedNamedImport(db, "src/other.ts", "./events", "src/events.ts", "bus");
      insertSymbols(db, [
        symbolRow("src/bus.ts", "onLocal"),
        symbolRow("src/other.ts", "onShared"),
        symbolRow("src/other.ts", "onOther"),
      ]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "local",
          handler_name: "onLocal",
          handler_kind: "identifier",
          caller_name: "registerLocal",
        }),
        registrationRow({
          file_path: "src/other.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "shared",
          handler_name: "onShared",
          handler_kind: "identifier",
          caller_name: "registerShared",
        }),
        registrationRow({
          file_path: "src/other.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "other",
          handler_name: "onOther",
          handler_kind: "identifier",
          caller_name: "registerOther",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "emitter",
          event_name: "local",
          caller_name: "publishLocal",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "shared",
          caller_name: "publishShared",
        }),
        emitRow({
          file_path: "src/other.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "other",
          caller_name: "publishOther",
        }),
      ]);

      synthesizeCallbackCalls(db);
      expect(heuristicEdges(db).map((row) => row.callee_name)).toEqual([
        "onLocal",
        "onShared",
        "onOther",
      ]);

      // Re-index of other.ts rewrites its `shared` registration. bus.ts is out
      // of scope but reachable, so its same-file `local` edge must survive.
      db.run("DELETE FROM evented_calls WHERE file_path = 'src/other.ts'");
      insertSymbols(db, [symbolRow("src/other.ts", "onShared2")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/other.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "shared",
          handler_name: "onShared2",
          handler_kind: "identifier",
          caller_name: "registerShared",
        }),
      ]);
      synthesizeCallbackCalls(db, { filePaths: ["src/other.ts"] });

      expect(heuristicEdges(db).map((row) => row.callee_name)).toEqual([
        "onLocal",
        "onShared2",
      ]);
    } finally {
      closeDb(db);
    }
  });
});

describe("synthesizeCallbackCalls (EventEmitter) — receiver identity", () => {
  it("does not join receivers that bind to different declarations", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertSymbols(db, [symbolRow("src/bus.ts", "onTick")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "this.events",
          receiver_key: "this@class:2.events",
          event_name: "tick",
          handler_name: "onTick",
          handler_kind: "identifier",
          caller_name: "registerTick",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "this.events",
          receiver_key: "this@class:9.events",
          event_name: "tick",
          caller_name: "publishTick",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("joins receivers that bind to the same declaration in the same file", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertSymbols(db, [symbolRow("src/bus.ts", "onTick")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "this.events",
          receiver_key: "this@class:2.events",
          event_name: "tick",
          handler_name: "onTick",
          handler_kind: "identifier",
          caller_name: "registerTick",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "this.events",
          receiver_key: "this@class:2.events",
          event_name: "tick",
          caller_name: "publishTick",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("refuses cross-file joins when a receiver is not the imported binding", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSharedBus(db);
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [symbolRow("src/producer.ts", "onPing")]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "bus",
          // `bus` here is a parameter shadowing the import.
          receiver_import: null,
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "registerPing",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(0);
    } finally {
      closeDb(db);
    }
  });
});

describe("synthesizeCallbackCalls (EventEmitter) — exported emitters", () => {
  it("matches a default-exported shared emitter across files", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/events.ts");
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [
        symbolRow("src/events.ts", "bus", {
          kind: "const",
          is_exported: 1,
          is_default_export: 1,
        }),
        symbolRow("src/producer.ts", "onPing"),
      ]);
      insertExports(db, [
        {
          file_path: "src/events.ts",
          name: "default",
          kind: "value",
          is_default: 1,
          re_export_source: null,
          re_export_imported_name: "bus",
          line_start: 2,
          line_end: 2,
          column_start: 0,
          column_end: 7,
          local_line: 2,
          local_column: 15,
          is_re_export: 0,
        },
      ]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events",
        "src/events.ts",
        "default",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "default",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "registerPing",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("matches a shared emitter exported under a renamed local binding", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/events.ts");
      seedSourceFile(db, "src/producer.ts");
      seedSourceFile(db, "src/consumer.ts");
      insertSymbols(db, [
        symbolRow("src/events.ts", "local", { kind: "const", is_exported: 1 }),
        symbolRow("src/producer.ts", "onPing"),
      ]);
      insertExports(db, [
        {
          file_path: "src/events.ts",
          name: "bus",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          re_export_imported_name: "local",
          line_start: 3,
          line_end: 3,
          column_start: 9,
          column_end: 12,
          local_line: 3,
          local_column: 9,
          is_re_export: 0,
        },
      ]);
      seedNamedImport(
        db,
        "src/producer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      seedNamedImport(
        db,
        "src/consumer.ts",
        "./events",
        "src/events.ts",
        "bus",
      );
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/producer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          handler_name: "onPing",
          handler_kind: "identifier",
          caller_name: "registerPing",
        }),
        emitRow({
          file_path: "src/consumer.ts",
          receiver: "bus",
          receiver_import: "bus",
          event_name: "ping",
          caller_name: "publishPing",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(1);
    } finally {
      closeDb(db);
    }
  });
});

describe("synthesizeCallbackCalls (EventEmitter) — inline handler attribution", () => {
  it("attributes inline handlers registered inside an unnamed callback to the enclosing named function", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/ui.ts");
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/ui.ts",
          receiver: "bus",
          event_name: "resize",
          handler_kind: "inline",
          caller_name: "wireResize",
          caller_scope: "wireResize.$anon_1",
        }),
        emitRow({
          file_path: "src/ui.ts",
          receiver: "bus",
          event_name: "resize",
          caller_name: "publishResize",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(1);
      const row = db
        .query<{ caller_name: string; callee_name: string }>(
          "SELECT caller_name, callee_name FROM calls WHERE provenance = 'heuristic'",
        )
        .get() as { caller_name: string; callee_name: string };
      expect(row).toEqual({
        caller_name: "publishResize",
        callee_name: "wireResize",
      });
    } finally {
      closeDb(db);
    }
  });

  it("skips inline handlers registered at module scope", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/ui.ts");
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/ui.ts",
          receiver: "bus",
          event_name: "resize",
          handler_kind: "inline",
          caller_name: "<module>",
          caller_scope: "<module>",
        }),
        emitRow({
          file_path: "src/ui.ts",
          receiver: "bus",
          event_name: "resize",
          caller_name: "publishResize",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("skips the self-loop when the registrar emits the same event", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedSourceFile(db, "src/bus.ts");
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/bus.ts",
          receiver: "bus",
          event_name: "tick",
          handler_kind: "inline",
          caller_name: "wireTick",
        }),
        emitRow({
          file_path: "src/bus.ts",
          receiver: "bus",
          event_name: "tick",
          caller_name: "wireTick",
        }),
      ]);

      expect(synthesizeCallbackCalls(db).emitterEdges).toBe(0);
    } finally {
      closeDb(db);
    }
  });
});

describe("synthesizeCallbackCalls — shared dedupe", () => {
  it("dedupes an emitter edge against the JSX edge with the same key", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      seedMinimalReactFile(db);
      insertSymbols(db, [symbolRow("src/Parent.tsx", "Child")]);
      insertEventedCalls(db, [
        registrationRow({
          file_path: "src/Parent.tsx",
          receiver: "emitter",
          event_name: "pick",
          handler_name: "Child",
          handler_kind: "identifier",
          caller_name: "Parent",
        }),
        emitRow({
          file_path: "src/Parent.tsx",
          receiver: "emitter",
          event_name: "pick",
          caller_name: "Parent",
        }),
      ]);

      const result = synthesizeCallbackCalls(db);
      expect(result.jsxEdges).toBe(1);
      expect(result.emitterEdges).toBe(0);
      expect(result.skippedDuplicate).toBe(1);
      expect(
        (
          db
            .query<{ n: number }>(
              "SELECT COUNT(*) AS n FROM calls WHERE provenance = 'heuristic'",
            )
            .get() as { n: number }
        ).n,
      ).toBe(1);
    } finally {
      closeDb(db);
    }
  });
});
