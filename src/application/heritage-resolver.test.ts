import { describe, expect, it } from "bun:test";

import {
  createIndexes,
  createTables,
  insertExports,
  insertFile,
  insertImportsWithSpecifiers,
  insertScopes,
  insertSymbols,
  insertTypeHeritage,
} from "../db";
import type { CodemapDatabase, SymbolRow } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import {
  expandHeritageResolveScope,
  persistTypeHeritageResolution,
  resolveTypeHeritage,
} from "./heritage-resolver";

function freshDb() {
  const db = openCodemapDatabase(":memory:");
  createTables(db);
  return db;
}

function sym(
  file_path: string,
  name: string,
  kind: string,
  idHint?: Partial<SymbolRow>,
): SymbolRow {
  return {
    file_path,
    name,
    kind,
    line_start: 1,
    line_end: 1,
    signature: name,
    is_exported: 1,
    is_default_export: 0,
    members: null,
    doc_comment: null,
    value: null,
    parent_name: null,
    visibility: null,
    scope_local_id: 0,
    ...idHint,
  };
}

describe("resolveTypeHeritage", () => {
  it("resolves same-file extends to module-level symbol", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        sym("src/a.ts", "Base", "interface"),
        sym("src/a.ts", "Derived", "interface", { line_start: 5 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Derived",
          child_kind: "interface",
          child_line_start: 5,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("same-file");
      expect(row?.base_file_path).toBe("src/a.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves imported type alias base", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/base.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        sym("src/base.ts", "Base", "type"),
        sym("src/child.ts", "Child", "interface"),
      ]);
      insertExports(db, [
        {
          file_path: "src/base.ts",
          name: "Base",
          kind: "type",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            resolved_path: "src/base.ts",
            specifiers: "Base",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            imported_name: "Base",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "interface",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/base.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("does not resolve expression heritage bases", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        sym("src/a.ts", "A", "interface"),
        sym("src/a.ts", "Weird", "interface", { line_start: 5 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Weird",
          child_kind: "interface",
          child_line_start: 5,
          relation: "extends",
          base_simple_name: "A",
          base_qualified_name: "(expression)",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("unresolved");
      expect(row?.base_file_path).toBeNull();
    } finally {
      db.close();
    }
  });

  it("leaves qualified-unresolved rows unchanged", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Child",
          child_kind: "interface",
          child_line_start: 1,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "pkg.Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("qualified-unresolved");
      expect(row?.base_file_path).toBeNull();
    } finally {
      db.close();
    }
  });

  it("prefers module-level symbol over nested homonym", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 10,
          owner_symbol_name: "Outer",
        },
      ]);
      insertSymbols(db, [
        sym("src/a.ts", "Base", "interface", { scope_local_id: 0 }),
        sym("src/a.ts", "Base", "interface", { scope_local_id: 2 }),
        sym("src/a.ts", "Derived", "interface", { line_start: 10 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Derived",
          child_kind: "interface",
          child_line_start: 10,
          child_scope_local_id: 0,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves a namespace base from a function nested in that namespace", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      // `namespace N { export class Base {}; export function f() { class C
      // extends Base {} } }` next to a module-level `class Base`. The child's
      // own scope is the function, not a namespace one, and the base it can see
      // is the one declared in N.
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 9,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 7,
          owner_symbol_name: "N",
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "class",
          parent_local_id: 1,
          line_start: 2,
          line_end: 2,
          owner_symbol_name: "Base",
        },
        {
          file_path: "src/a.ts",
          local_id: 3,
          kind: "function",
          parent_local_id: 1,
          line_start: 3,
          line_end: 6,
          owner_symbol_name: "f",
        },
        {
          file_path: "src/a.ts",
          local_id: 4,
          kind: "class",
          parent_local_id: 3,
          line_start: 4,
          line_end: 4,
          owner_symbol_name: "C",
        },
      ]);
      insertSymbols(db, [
        sym("src/a.ts", "N", "namespace", {
          line_start: 1,
          line_end: 7,
          scope_local_id: 0,
          is_exported: 0,
        }),
        sym("src/a.ts", "Base", "class", { scope_local_id: 1, line_start: 2 }),
        sym("src/a.ts", "f", "function", { scope_local_id: 1, line_start: 3 }),
        sym("src/a.ts", "C", "class", { scope_local_id: 3, line_start: 4 }),
        sym("src/a.ts", "Base", "class", {
          scope_local_id: 0,
          line_start: 8,
        }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "C",
          child_kind: "class",
          child_line_start: 4,
          child_scope_local_id: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      // N's `Base`, not the module-level homonym the lexical fallback used to
      // prefer.
      expect(row?.base_symbol_id).toBe(2);
      expect(row?.resolution_kind).toBe("same-file");
    } finally {
      db.close();
    }
  });

  it("does not use a namespace member as a module-level base", () => {
    const db = freshDb();
    try {
      for (const path of ["src/provider.ts", "src/consumer.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      insertScopes(db, [
        {
          file_path: "src/consumer.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 5,
          owner_symbol_name: null,
        },
        {
          file_path: "src/consumer.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 2,
          line_end: 4,
          owner_symbol_name: "Internal",
        },
      ]);
      insertSymbols(db, [
        sym("src/provider.ts", "Base", "class"),
        sym("src/consumer.ts", "Internal", "namespace", {
          line_start: 2,
          line_end: 4,
          scope_local_id: 0,
        }),
        sym("src/consumer.ts", "Base", "class", {
          scope_local_id: 1,
          line_start: 3,
        }),
        sym("src/consumer.ts", "Child", "class", { line_start: 5 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "Base",
          kind: "class",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            resolved_path: "src/provider.ts",
            specifiers: "Base",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            imported_name: "Base",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 5,
          child_scope_local_id: 0,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      // Module scope holds no `Base`; `Internal.Base` is not in module scope,
      // so the import is what the base names.
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/provider.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves a same-file value declaration as a base", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      // `const Base = class {}; class C extends Base {}` — the base is a value
      // declaration, not a class/interface/type row.
      insertSymbols(db, [
        sym("src/a.ts", "Base", "const", { line_start: 1 }),
        sym("src/a.ts", "C", "class", { line_start: 3 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "C",
          child_kind: "class",
          child_line_start: 3,
          child_scope_local_id: 0,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("same-file");
      expect(row?.base_file_path).toBe("src/a.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves a class extends base in value space over a same-named interface", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      // `interface Base {}` + `class Base {}`: one name, two declaration
      // spaces. A class's `extends` is an expression and names the value, an
      // interface's `extends` names the type.
      insertSymbols(db, [
        sym("src/a.ts", "Base", "interface", { line_start: 1 }),
        sym("src/a.ts", "Base", "class", { line_start: 2 }),
        sym("src/a.ts", "Child", "class", { line_start: 3 }),
        sym("src/a.ts", "IChild", "interface", { line_start: 4 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          child_scope_local_id: 0,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
        {
          child_file_path: "src/a.ts",
          child_name: "IChild",
          child_kind: "interface",
          child_line_start: 4,
          child_scope_local_id: 0,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const rows = resolveTypeHeritage(db);
      expect(rows.map((row) => [row.child_name, row.base_symbol_id])).toEqual([
        ["Child", 2],
        ["IChild", 1],
      ]);
    } finally {
      db.close();
    }
  });

  it("stops a qualified lookup at a shadowing declaration", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "API",
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "function",
          parent_local_id: 0,
          line_start: 4,
          line_end: 8,
          owner_symbol_name: "f",
        },
      ]);
      // `namespace API { export class Base {} }` at module scope, and a
      // function-local `const API = { Base: class {} }` that shadows it.
      insertSymbols(db, [
        sym("src/a.ts", "API", "namespace", { scope_local_id: 0 }),
        sym("src/a.ts", "Base", "class", { scope_local_id: 1 }),
        sym("src/a.ts", "API", "const", { scope_local_id: 2 }),
        sym("src/a.ts", "Child", "class", {
          scope_local_id: 2,
          line_start: 6,
        }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 6,
          child_scope_local_id: 2,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      // The shadowing value has no members the resolver can walk, so the edge
      // stays unresolved instead of linking the outer namespace's `Base`.
      expect(row?.resolution_kind).toBe("qualified-unresolved");
      expect(row?.base_symbol_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it("resolves a named import of a value declaration as a base", () => {
    const db = freshDb();
    try {
      for (const path of ["src/base.ts", "src/child.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      // `export const Base = class {}` in the provider, imported by name.
      insertSymbols(db, [
        sym("src/base.ts", "Base", "const"),
        sym("src/child.ts", "Child", "class"),
      ]);
      insertExports(db, [
        {
          file_path: "src/base.ts",
          name: "Base",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            resolved_path: "src/base.ts",
            specifiers: "Base",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            imported_name: "Base",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          child_scope_local_id: 0,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/base.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves a qualified base inside a function of the namespace that declares it", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      // `namespace Outer { export namespace API { export class Base {} }
      // export function make() { class C extends API.Base {} } }` — the
      // qualifier root sits on the child's lexical chain, not at module scope.
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 8,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 8,
          owner_symbol_name: "Outer",
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "namespace",
          parent_local_id: 1,
          line_start: 2,
          line_end: 4,
          owner_symbol_name: "API",
        },
        {
          file_path: "src/a.ts",
          local_id: 3,
          kind: "class",
          parent_local_id: 2,
          line_start: 3,
          line_end: 3,
          owner_symbol_name: "Base",
        },
        {
          file_path: "src/a.ts",
          local_id: 4,
          kind: "function",
          parent_local_id: 1,
          line_start: 5,
          line_end: 7,
          owner_symbol_name: "make",
        },
        {
          file_path: "src/a.ts",
          local_id: 5,
          kind: "class",
          parent_local_id: 4,
          line_start: 6,
          line_end: 6,
          owner_symbol_name: "C",
        },
      ]);
      insertSymbols(db, [
        sym("src/a.ts", "Outer", "namespace", {
          line_start: 1,
          line_end: 8,
          scope_local_id: 0,
        }),
        sym("src/a.ts", "API", "namespace", {
          line_start: 2,
          line_end: 4,
          scope_local_id: 1,
        }),
        sym("src/a.ts", "Base", "class", { line_start: 3, scope_local_id: 2 }),
        sym("src/a.ts", "make", "function", {
          line_start: 5,
          scope_local_id: 1,
        }),
        sym("src/a.ts", "C", "class", { line_start: 6, scope_local_id: 4 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "C",
          child_kind: "class",
          child_line_start: 6,
          child_scope_local_id: 4,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("same-file");
      expect(row?.base_file_path).toBe("src/a.ts");
      expect(row?.base_symbol_id).toBe(3);
    } finally {
      db.close();
    }
  });

  it("re-resolves consumer rows when scoped to changed base file only", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/base.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        sym("src/base.ts", "Base", "interface"),
        sym("src/child.ts", "Child", "interface"),
      ]);
      insertExports(db, [
        {
          file_path: "src/base.ts",
          name: "Base",
          kind: "interface",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            resolved_path: "src/base.ts",
            specifiers: "Base",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            imported_name: "Base",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "interface",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: "src/base.ts",
          base_symbol_id: null,
          resolution_kind: "imported",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db, ["src/base.ts"]);
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves default import base to default-export symbol", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/base.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        sym("src/base.ts", "Base", "interface", { is_default_export: 1 }),
        sym("src/child.ts", "Child", "interface"),
      ]);
      insertExports(db, [
        {
          file_path: "src/base.ts",
          name: "default",
          kind: "interface",
          is_default: 1,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            resolved_path: "src/base.ts",
            specifiers: "default",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            imported_name: "default",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "default",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "interface",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves a default import base to a non-type declaration", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/base.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      // `const Base = class {}; export default Base` plus `class Child
      // extends Base`: the default export is a value declaration, so a
      // value-space clause reaches it while a type-space clause would not.
      insertSymbols(db, [
        sym("src/base.ts", "Base", "const", { is_default_export: 1 }),
        sym("src/child.ts", "Child", "class"),
      ]);
      insertExports(db, [
        {
          file_path: "src/base.ts",
          name: "default",
          kind: "value",
          is_default: 1,
          re_export_source: null,
          re_export_imported_name: "Base",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 7,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            resolved_path: "src/base.ts",
            specifiers: "default",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            imported_name: "default",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "default",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/base.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resolves imported base through one-hop type re-export barrel", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/types/hierarchy.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/types/barrel.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h3",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        sym("src/types/hierarchy.ts", "Animal", "interface"),
        sym("src/child.ts", "Child", "interface"),
      ]);
      insertExports(db, [
        {
          file_path: "src/types/hierarchy.ts",
          name: "Animal",
          kind: "interface",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 6,
          is_re_export: 0,
        },
        {
          file_path: "src/types/barrel.ts",
          name: "Animal",
          kind: "interface",
          is_default: 0,
          re_export_source: "./hierarchy",
          re_export_resolved_path: "src/types/hierarchy.ts",
          re_export_imported_name: "Animal",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 6,
          is_re_export: 1,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./types/barrel",
            resolved_path: "src/types/barrel.ts",
            specifiers: "Animal",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./types/barrel",
            imported_name: "Animal",
            local_name: "Animal",
            line: 1,
            column_start: 0,
            column_end: 6,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "interface",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Animal",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/types/hierarchy.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });

  it("re-resolves a resolved qualified row instead of rebinding a homonym", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/ns.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/consumer.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/ns.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/ns.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "API",
        },
      ]);
      insertSymbols(db, [
        sym("src/ns.ts", "API", "namespace", { scope_local_id: 0 }),
        sym("src/ns.ts", "Base", "class", { scope_local_id: 1 }),
        // Module-level homonym that a simple-name lookup would pick.
        sym("src/ns.ts", "Base", "class", { scope_local_id: 0 }),
        sym("src/consumer.ts", "Child", "class", { scope_local_id: 0 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/ns.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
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
            specifiers: "API",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: "src/ns.ts",
          // Already resolved by a previous full pass: the scoped pass still
          // has to take the qualified path.
          base_symbol_id: 2,
          resolution_kind: "imported",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db, ["src/ns.ts"]);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/ns.ts");
      expect(row?.base_symbol_id).toBe(2);
    } finally {
      db.close();
    }
  });

  it.each([
    {
      label: "the provider stops exporting the namespace",
      apiExported: false,
      baseKind: "class",
      childKind: "class",
    },
    {
      label: "the namespace member stops being a type",
      apiExported: true,
      baseKind: "const",
      childKind: "interface",
    },
  ])("clears stale targets when $label", (variant) => {
    const { apiExported, baseKind, childKind } = variant;
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/ns.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/consumer.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/ns.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/ns.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "API",
        },
      ]);
      insertSymbols(db, [
        sym("src/ns.ts", "API", "namespace", { scope_local_id: 0 }),
        // A removed type member leaves the row behind as a non-type symbol,
        // so the previously resolved symbol id still satisfies the FK.
        sym("src/ns.ts", "Base", baseKind, {
          scope_local_id: 1,
        }),
        sym("src/consumer.ts", "Child", childKind, { scope_local_id: 0 }),
      ]);
      if (apiExported) {
        insertExports(db, [
          {
            file_path: "src/ns.ts",
            name: "API",
            kind: "value",
            is_default: 0,
            re_export_source: null,
            line_start: 1,
            line_end: 1,
            column_start: 0,
            column_end: 3,
            is_re_export: 0,
          },
        ]);
      }
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            resolved_path: "src/ns.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "Child",
          child_kind: childKind,
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          // Resolved by an earlier full pass; the provider then changed.
          base_file_path: "src/ns.ts",
          base_symbol_id: 2,
          resolution_kind: "imported",
          type_args: null,
        },
      ]);

      const [row] = resolveTypeHeritage(db, ["src/ns.ts"]);
      expect(row?.resolution_kind).toBe("qualified-unresolved");
      // The symbol is gone, so no target may survive; the provider file stays
      // recorded because the consumer's import still points at it and that is
      // what re-selects the row once the provider resolves again.
      expect(row?.base_file_path).toBe("src/ns.ts");
      expect(row?.base_symbol_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it("resolves a qualified constructor value over a same-named interface", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/ns.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/consumer.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/ns.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/ns.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "API",
        },
      ]);
      insertSymbols(db, [
        sym("src/ns.ts", "API", "namespace", { scope_local_id: 0 }),
        sym("src/ns.ts", "Base", "interface", { scope_local_id: 1 }),
        // `namespace API { export const Base = class {} }` — a constructor
        // value, which a class `extends` names and an interface `extends`
        // cannot use.
        sym("src/ns.ts", "Base", "const", {
          scope_local_id: 1,
          line_start: 3,
        }),
        sym("src/consumer.ts", "Child", "class", { scope_local_id: 0 }),
        sym("src/consumer.ts", "IChild", "interface", {
          scope_local_id: 0,
          line_start: 5,
        }),
      ]);
      insertExports(db, [
        {
          file_path: "src/ns.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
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
            specifiers: "API",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./ns",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
        {
          child_file_path: "src/consumer.ts",
          child_name: "IChild",
          child_kind: "interface",
          child_line_start: 5,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const rows = resolveTypeHeritage(db);
      // The class takes the constructor value; the interface keeps the type.
      expect(rows.map((row) => [row.child_name, row.base_symbol_id])).toEqual([
        ["Child", 3],
        ["IChild", 2],
      ]);
    } finally {
      db.close();
    }
  });

  it("clears a qualified target when a barrel's provider unexports the namespace", () => {
    const db = freshDb();
    try {
      for (const path of [
        "src/provider.ts",
        "src/barrel-near.ts",
        "src/barrel-far.ts",
        "src/consumer.ts",
      ]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      insertScopes(db, [
        {
          file_path: "src/provider.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/provider.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "API",
        },
      ]);
      // The provider dropped the `export` modifier on `namespace API` but kept
      // the declaration and its members. Both barrels still re-export the
      // name, so the consumer's import target and the whole chain look fine.
      insertSymbols(db, [
        sym("src/provider.ts", "API", "namespace", {
          scope_local_id: 0,
          is_exported: 0,
        }),
        sym("src/provider.ts", "Base", "class", { scope_local_id: 1 }),
        sym("src/consumer.ts", "Child", "class", { scope_local_id: 0 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/barrel-near.ts",
          name: "API",
          kind: "re-export",
          is_default: 0,
          re_export_source: "./provider",
          re_export_resolved_path: "src/provider.ts",
          re_export_imported_name: "API",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 7,
          is_re_export: 1,
        },
        {
          file_path: "src/barrel-far.ts",
          name: "API",
          kind: "re-export",
          is_default: 0,
          re_export_source: "./barrel-near",
          re_export_resolved_path: "src/barrel-near.ts",
          re_export_imported_name: "API",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 7,
          is_re_export: 1,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./barrel-far",
            resolved_path: "src/barrel-far.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./barrel-far",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          // Resolved by an earlier pass, when the provider still exported the
          // namespace.
          base_file_path: "src/provider.ts",
          base_symbol_id: 2,
          resolution_kind: "imported",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db, ["src/provider.ts"]);
      // The chain's terminal file no longer exports the qualifier root, so the
      // previously resolved target may not survive.
      expect(row?.resolution_kind).toBe("qualified-unresolved");
      expect(row?.base_symbol_id).toBeNull();
      // The provider file stays recorded: it is the edge that re-selects the
      // row once the export returns.
      expect(row?.base_file_path).toBe("src/provider.ts");
    } finally {
      db.close();
    }
  });

  // Recovery, not language behavior: TypeScript reports TS2395 for a mixed
  // merge ("Individual declarations in merged declaration 'API' must be all
  // exported or all local") and keeps only the exported declaration. Codemap
  // indexes one group anyway, so a half-exported merge still answers both
  // members. The valid all-exported merge is the next test.
  it("keeps a mixed-export namespace merge that TypeScript rejects (TS2395)", () => {
    const db = freshDb();
    try {
      for (const path of ["src/provider.ts", "src/consumer.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      insertScopes(db, [
        {
          file_path: "src/provider.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/provider.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 3,
          owner_symbol_name: "API",
        },
        {
          file_path: "src/provider.ts",
          local_id: 2,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 5,
          line_end: 7,
          owner_symbol_name: "API",
        },
      ]);
      // The provider declares the namespace twice and only the second
      // declaration carries the `export` modifier — TS2395 in TypeScript. The
      // recovery still merges the pair, so the file exports the whole group:
      // `API.A` is as reachable as `API.B`. The first declaration is the one a
      // bare name lookup returns.
      insertSymbols(db, [
        sym("src/provider.ts", "API", "namespace", {
          line_start: 1,
          line_end: 3,
          scope_local_id: 0,
          is_exported: 0,
        }),
        sym("src/provider.ts", "A", "class", {
          line_start: 2,
          scope_local_id: 1,
        }),
        sym("src/provider.ts", "API", "namespace", {
          line_start: 5,
          line_end: 7,
          scope_local_id: 0,
          is_exported: 1,
        }),
        sym("src/provider.ts", "B", "class", {
          line_start: 6,
          scope_local_id: 2,
        }),
        sym("src/consumer.ts", "ChildB", "class", { line_start: 3 }),
        sym("src/consumer.ts", "ChildA", "class", { line_start: 4 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          re_export_imported_name: null,
          line_start: 5,
          line_end: 5,
          column_start: 0,
          column_end: 3,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            resolved_path: "src/provider.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "ChildB",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "B",
          base_qualified_name: "API.B",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
        {
          child_file_path: "src/consumer.ts",
          child_name: "ChildA",
          child_kind: "class",
          child_line_start: 4,
          relation: "extends",
          base_simple_name: "A",
          base_qualified_name: "API.A",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
      ]);
      const rows = resolveTypeHeritage(db);
      const byChild = new Map(rows.map((row) => [row.child_name, row]));
      // `API.B` lives in the exported declaration, `API.A` in the unexported
      // one: the recovery group answers for both.
      expect(byChild.get("ChildB")?.resolution_kind).toBe("imported");
      expect(byChild.get("ChildB")?.base_file_path).toBe("src/provider.ts");
      expect(byChild.get("ChildB")?.base_symbol_id).toBe(4);
      expect(byChild.get("ChildA")?.resolution_kind).toBe("imported");
      expect(byChild.get("ChildA")?.base_file_path).toBe("src/provider.ts");
      expect(byChild.get("ChildA")?.base_symbol_id).toBe(2);
    } finally {
      db.close();
    }
  });

  it("resolves both declarations of an all-exported namespace merge", () => {
    const db = freshDb();
    try {
      for (const path of ["src/provider.ts", "src/consumer.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      insertScopes(db, [
        {
          file_path: "src/provider.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/provider.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 3,
          owner_symbol_name: "API",
        },
        {
          file_path: "src/provider.ts",
          local_id: 2,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 5,
          line_end: 7,
          owner_symbol_name: "API",
        },
      ]);
      // Valid TypeScript: both declarations carry `export`, so the compiler
      // merges them into one namespace that exports `A` and `B`.
      insertSymbols(db, [
        sym("src/provider.ts", "API", "namespace", {
          line_start: 1,
          line_end: 3,
          scope_local_id: 0,
          is_exported: 1,
        }),
        sym("src/provider.ts", "A", "class", {
          line_start: 2,
          scope_local_id: 1,
        }),
        sym("src/provider.ts", "API", "namespace", {
          line_start: 5,
          line_end: 7,
          scope_local_id: 0,
          is_exported: 1,
        }),
        sym("src/provider.ts", "B", "class", {
          line_start: 6,
          scope_local_id: 2,
        }),
        sym("src/consumer.ts", "ChildA", "class", { line_start: 3 }),
        sym("src/consumer.ts", "ChildB", "class", { line_start: 4 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          re_export_imported_name: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            resolved_path: "src/provider.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "ChildA",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "A",
          base_qualified_name: "API.A",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
        {
          child_file_path: "src/consumer.ts",
          child_name: "ChildB",
          child_kind: "class",
          child_line_start: 4,
          relation: "extends",
          base_simple_name: "B",
          base_qualified_name: "API.B",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
      ]);
      const rows = resolveTypeHeritage(db);
      const byChild = new Map(rows.map((row) => [row.child_name, row]));
      expect(byChild.get("ChildA")?.resolution_kind).toBe("imported");
      expect(byChild.get("ChildA")?.base_symbol_id).toBe(2);
      expect(byChild.get("ChildB")?.resolution_kind).toBe("imported");
      expect(byChild.get("ChildB")?.base_symbol_id).toBe(4);
    } finally {
      db.close();
    }
  });

  it("keeps a merged namespace unresolved when no declaration exports it", () => {
    const db = freshDb();
    try {
      for (const path of ["src/provider.ts", "src/consumer.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      insertScopes(db, [
        {
          file_path: "src/provider.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/provider.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 3,
          owner_symbol_name: "API",
        },
        {
          file_path: "src/provider.ts",
          local_id: 2,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 5,
          line_end: 7,
          owner_symbol_name: "API",
        },
      ]);
      // Every declaration of the merged group is unexported: the group is not
      // published, however many declarations it holds.
      insertSymbols(db, [
        sym("src/provider.ts", "API", "namespace", {
          line_start: 1,
          line_end: 3,
          scope_local_id: 0,
          is_exported: 0,
        }),
        sym("src/provider.ts", "A", "class", {
          line_start: 2,
          scope_local_id: 1,
        }),
        sym("src/provider.ts", "API", "namespace", {
          line_start: 5,
          line_end: 7,
          scope_local_id: 0,
          is_exported: 0,
        }),
        sym("src/provider.ts", "B", "class", {
          line_start: 6,
          scope_local_id: 2,
        }),
        sym("src/consumer.ts", "Child", "class", { line_start: 3 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          re_export_imported_name: null,
          line_start: 5,
          line_end: 5,
          column_start: 0,
          column_end: 3,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            resolved_path: "src/provider.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "B",
          base_qualified_name: "API.B",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("qualified-unresolved");
      expect(row?.base_symbol_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it("keeps a qualified base unresolved when the export list names an unexported namespace", () => {
    const db = freshDb();
    try {
      for (const path of ["src/provider.ts", "src/consumer.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      insertScopes(db, [
        {
          file_path: "src/provider.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/provider.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 3,
          owner_symbol_name: "API",
        },
      ]);
      // The export list still names `API`, but no declaration of the group is
      // exported: an export row is not a publication of its own, so the local
      // declaration is what decides. Compare the alias case below, where the
      // export publishes the declaration under a different name.
      insertSymbols(db, [
        sym("src/provider.ts", "API", "namespace", {
          line_start: 1,
          line_end: 3,
          scope_local_id: 0,
          is_exported: 0,
        }),
        sym("src/provider.ts", "Base", "class", {
          line_start: 2,
          scope_local_id: 1,
        }),
        sym("src/consumer.ts", "Child", "class", { line_start: 3 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          re_export_imported_name: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            resolved_path: "src/provider.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/consumer.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          // Resolved by an earlier pass; the provider then stopped exporting
          // the declaration while keeping it, and the export list entry.
          base_file_path: "src/provider.ts",
          base_symbol_id: 2,
          resolution_kind: "imported",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db, ["src/provider.ts"]);
      expect(row?.resolution_kind).toBe("qualified-unresolved");
      expect(row?.base_symbol_id).toBeNull();
      expect(row?.base_file_path).toBe("src/provider.ts");
    } finally {
      db.close();
    }
  });

  it("keeps same-named namespaces on one line in separate scopes", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "Outer",
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "namespace",
          parent_local_id: 1,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "Dup",
        },
        {
          file_path: "src/a.ts",
          local_id: 3,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "Dup",
        },
      ]);
      insertSymbols(db, [
        sym("src/a.ts", "Outer", "namespace", { scope_local_id: 0 }),
        sym("src/a.ts", "Dup", "namespace", { scope_local_id: 1 }),
        sym("src/a.ts", "Inner", "class", { scope_local_id: 2 }),
        sym("src/a.ts", "Dup", "namespace", { scope_local_id: 0 }),
        sym("src/a.ts", "Other", "class", { scope_local_id: 3 }),
        sym("src/a.ts", "Child", "class", { scope_local_id: 0 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 1,
          relation: "extends",
          base_simple_name: "Inner",
          base_qualified_name: "Outer.Dup.Inner",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("same-file");
      expect(row?.base_symbol_id).toBe(3);
    } finally {
      db.close();
    }
  });

  it("resolves an imported qualified base through a local export alias", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/internal.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/internal.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/internal.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "Internal",
        },
      ]);
      insertSymbols(db, [
        sym("src/internal.ts", "Internal", "namespace", {
          scope_local_id: 0,
          is_exported: 0,
        }),
        sym("src/internal.ts", "Base", "class", { scope_local_id: 1 }),
        sym("src/child.ts", "Child", "class", { scope_local_id: 0 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/internal.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          re_export_imported_name: "Internal",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./internal",
            resolved_path: "src/internal.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./internal",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/internal.ts");
      expect(row?.base_symbol_id).toBe(2);
    } finally {
      db.close();
    }
  });

  it("resolves an imported qualified base through a default export alias", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/internal.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertScopes(db, [
        {
          file_path: "src/internal.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: null,
        },
        {
          file_path: "src/internal.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 1,
          owner_symbol_name: "Internal",
        },
      ]);
      insertSymbols(db, [
        sym("src/internal.ts", "Internal", "namespace", {
          scope_local_id: 0,
          is_default_export: 1,
        }),
        sym("src/internal.ts", "Base", "class", { scope_local_id: 1 }),
        sym("src/child.ts", "Child", "class", { scope_local_id: 0 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/internal.ts",
          name: "default",
          kind: "value",
          is_default: 1,
          re_export_source: null,
          re_export_imported_name: "Internal",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 7,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./internal",
            resolved_path: "src/internal.ts",
            specifiers: "default",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./internal",
            imported_name: "default",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "default",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "qualified-unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/internal.ts");
      expect(row?.base_symbol_id).toBe(2);
    } finally {
      db.close();
    }
  });

  it("resolves an imported base through a local export alias", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/internal.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      // `export { InternalBase as API }`: the module exports the alias, the
      // declaration keeps its own name.
      insertSymbols(db, [
        sym("src/internal.ts", "InternalBase", "class"),
        sym("src/child.ts", "Child", "class"),
      ]);
      insertExports(db, [
        {
          file_path: "src/internal.ts",
          name: "API",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          re_export_imported_name: "InternalBase",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./internal",
            resolved_path: "src/internal.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./internal",
            imported_name: "API",
            local_name: "API",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "API",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const [row] = resolveTypeHeritage(db);
      expect(row?.resolution_kind).toBe("imported");
      expect(row?.base_file_path).toBe("src/internal.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("#276 review: heritage lookup spaces", () => {
  function addFile(db: ReturnType<typeof freshDb>, path: string) {
    insertFile(db, {
      path,
      content_hash: `h-${path}`,
      size: 1,
      line_count: 1,
      language: "ts",
      last_modified: 0,
      indexed_at: 0,
    });
  }

  function heritageRow(
    child_file_path: string,
    child_name: string,
    child_kind: string,
    base_simple_name: string,
    base_qualified_name: string | null,
    extra: Partial<Parameters<typeof insertTypeHeritage>[1][number]> = {},
  ) {
    return {
      child_file_path,
      child_name,
      child_kind,
      child_line_start: 5,
      child_scope_local_id: 0,
      relation: "extends" as const,
      base_simple_name,
      base_qualified_name,
      base_file_path: null,
      base_symbol_id: null,
      resolution_kind: "unresolved" as const,
      type_args: null,
      ...extra,
    };
  }

  function namedImport(
    file_path: string,
    specifier: string,
    local_name: string,
    resolved_path: string,
    imported_name = specifier,
  ) {
    return {
      importRow: {
        file_path,
        source: "./provider",
        resolved_path,
        specifiers: imported_name,
        is_type_only: 0,
        line_number: 1,
      },
      specifierRow: {
        file_path,
        source: "./provider",
        imported_name,
        local_name,
        line: 1,
        column_start: 0,
        column_end: local_name.length,
        kind: "named" as const,
        is_type_only: 0,
        import_index: 0,
      },
    };
  }

  it("ranks an imported declaration by the clause's lookup space", () => {
    const db = freshDb();
    try {
      addFile(db, "src/provider.ts");
      addFile(db, "src/consumer.ts");
      // The constructor-plus-type merge: `interface Base` + `const Base`.
      insertSymbols(db, [
        sym("src/provider.ts", "Base", "interface", { line_start: 1 }),
        sym("src/provider.ts", "Base", "const", { line_start: 2 }),
        sym("src/consumer.ts", "Child", "class", { line_start: 5 }),
        sym("src/consumer.ts", "IChild", "interface", { line_start: 6 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "Base",
          kind: "value",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 2,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
      ]);
      const named = namedImport(
        "src/consumer.ts",
        "Base",
        "Base",
        "src/provider.ts",
      );
      insertImportsWithSpecifiers(db, [named.importRow], [named.specifierRow]);
      insertTypeHeritage(db, [
        heritageRow("src/consumer.ts", "Child", "class", "Base", null),
        heritageRow("src/consumer.ts", "IChild", "interface", "Base", null),
      ]);
      const rows = resolveTypeHeritage(db);
      // `class Child extends Base` names the value; `interface IChild extends
      // Base` names the type. One name, two declarations, two targets.
      expect(rows.map((row) => [row.child_name, row.base_symbol_id])).toEqual([
        ["Child", 2],
        ["IChild", 1],
      ]);
    } finally {
      db.close();
    }
  });

  it("continues the lexical search past a declaration in the wrong space", () => {
    const db = freshDb();
    try {
      addFile(db, "src/a.ts");
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 9,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "function",
          parent_local_id: 0,
          line_start: 4,
          line_end: 8,
          owner_symbol_name: "f",
        },
      ]);
      // `class Base {}; function f() { interface Base {}; class Child extends
      // Base {} }`: the function-local interface has no value meaning, so it
      // does not answer — or stop — the value lookup.
      insertSymbols(db, [
        sym("src/a.ts", "Base", "class", { line_start: 1 }),
        sym("src/a.ts", "Base", "interface", {
          line_start: 5,
          scope_local_id: 1,
        }),
        sym("src/a.ts", "Child", "class", {
          line_start: 6,
          scope_local_id: 1,
        }),
      ]);
      insertTypeHeritage(db, [
        heritageRow("src/a.ts", "Child", "class", "Base", null, {
          child_line_start: 6,
          child_scope_local_id: 1,
        }),
      ]);
      const [row] = resolveTypeHeritage(db);
      expect([row?.base_symbol_id, row?.resolution_kind]).toEqual([
        1,
        "same-file",
      ]);
    } finally {
      db.close();
    }
  });

  it("never treats a namespace as a base", () => {
    const db = freshDb();
    try {
      addFile(db, "src/a.ts");
      insertScopes(db, [
        {
          file_path: "src/a.ts",
          local_id: 0,
          kind: "module",
          parent_local_id: null,
          line_start: 1,
          line_end: 6,
          owner_symbol_name: null,
        },
        {
          file_path: "src/a.ts",
          local_id: 1,
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 3,
          owner_symbol_name: "N",
        },
      ]);
      insertSymbols(db, [
        sym("src/a.ts", "N", "namespace", { line_start: 1 }),
        sym("src/a.ts", "Child", "class", { line_start: 5 }),
      ]);
      insertTypeHeritage(db, [
        heritageRow("src/a.ts", "Child", "class", "N", null),
      ]);
      const [row] = resolveTypeHeritage(db);
      // `class Child extends N` where `N` is a namespace is not a clause
      // TypeScript accepts, and the qualified path refuses the same candidate.
      expect([row?.base_symbol_id, row?.resolution_kind]).toEqual([
        null,
        "unresolved",
      ]);
    } finally {
      db.close();
    }
  });

  it("checks the terminal provider before linking a simple imported base", () => {
    const db = freshDb();
    try {
      addFile(db, "src/base.ts");
      addFile(db, "src/barrel.ts");
      addFile(db, "src/consumer.ts");
      // The barrel still re-exports `Base`, but its provider stopped exporting
      // it: the terminal file is the one that has to publish the name.
      insertSymbols(db, [
        sym("src/base.ts", "Base", "const", { is_exported: 0 }),
        sym("src/consumer.ts", "Child", "class", { line_start: 5 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/barrel.ts",
          name: "Base",
          kind: "const",
          is_default: 0,
          re_export_source: "./base",
          re_export_resolved_path: "src/base.ts",
          re_export_imported_name: "Base",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 1,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./barrel",
            resolved_path: "src/barrel.ts",
            specifiers: "Base",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./barrel",
            imported_name: "Base",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "named",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        heritageRow("src/consumer.ts", "Child", "class", "Base", null),
      ]);
      const [row] = resolveTypeHeritage(db);
      expect([row?.base_symbol_id, row?.base_file_path]).toEqual([
        null,
        "src/base.ts",
      ]);
    } finally {
      db.close();
    }
  });

  it.each([
    {
      label: "a local value shadows",
      shadow: true,
      expected: [null, "qualified-unresolved"],
    },
    {
      label: "nothing shades",
      shadow: false,
      expected: [2, "imported"],
    },
  ])(
    "resolves through the import when $label the qualifier",
    ({ shadow, expected }) => {
      const db = freshDb();
      try {
        for (const path of ["src/provider.ts", "src/consumer.ts"])
          addFile(db, path);
        insertScopes(db, [
          // The provider's own module and namespace scopes make the import a
          // reachable target: without them the resolver answers
          // `qualified-unresolved` whatever it does with the local shadow.
          {
            file_path: "src/provider.ts",
            local_id: 0,
            kind: "module",
            parent_local_id: null,
            line_start: 1,
            line_end: 9,
            owner_symbol_name: null,
          },
          {
            file_path: "src/provider.ts",
            local_id: 1,
            kind: "namespace",
            parent_local_id: 0,
            line_start: 1,
            line_end: 3,
            owner_symbol_name: "API",
          },
          {
            file_path: "src/consumer.ts",
            local_id: 0,
            kind: "module",
            parent_local_id: null,
            line_start: 1,
            line_end: 9,
            owner_symbol_name: null,
          },
          {
            file_path: "src/consumer.ts",
            local_id: 1,
            kind: "function",
            parent_local_id: 0,
            line_start: 4,
            line_end: 8,
            owner_symbol_name: "f",
          },
        ]);
        insertSymbols(db, [
          sym("src/provider.ts", "API", "namespace", { line_start: 1 }),
          sym("src/provider.ts", "Base", "class", {
            line_start: 2,
            scope_local_id: 1,
          }),
          ...(shadow
            ? [
                // `const API = { Base: class {} }` in the function shadows
                // the import.
                sym("src/consumer.ts", "API", "const", {
                  line_start: 5,
                  scope_local_id: 1,
                }),
              ]
            : []),
          sym("src/consumer.ts", "Child", "class", {
            line_start: 6,
            scope_local_id: 1,
          }),
        ]);
        insertExports(db, [
          {
            file_path: "src/provider.ts",
            name: "API",
            kind: "namespace",
            is_default: 0,
            re_export_source: null,
            line_start: 1,
            line_end: 3,
            column_start: 0,
            column_end: 3,
            is_re_export: 0,
          },
        ]);
        insertImportsWithSpecifiers(
          db,
          [
            {
              file_path: "src/consumer.ts",
              source: "./provider",
              resolved_path: "src/provider.ts",
              specifiers: "API",
              is_type_only: 0,
              line_number: 1,
            },
          ],
          [
            {
              file_path: "src/consumer.ts",
              source: "./provider",
              imported_name: "API",
              local_name: "API",
              line: 1,
              column_start: 0,
              column_end: 3,
              kind: "named",
              is_type_only: 0,
              import_index: 0,
            },
          ],
        );
        insertTypeHeritage(db, [
          heritageRow("src/consumer.ts", "Child", "class", "Base", "API.Base", {
            child_line_start: 6,
            child_scope_local_id: 1,
          }),
        ]);
        const [row] = resolveTypeHeritage(db);
        expect([row?.base_symbol_id, row?.resolution_kind]).toEqual([
          ...expected,
        ]);
      } finally {
        db.close();
      }
    },
  );

  it("does not let an interface hide a qualified value base", () => {
    const db = freshDb();
    try {
      addFile(db, "src/a.ts");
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
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 3,
          owner_symbol_name: "API",
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "function",
          parent_local_id: 0,
          line_start: 5,
          line_end: 9,
          owner_symbol_name: "f",
        },
      ]);
      insertSymbols(db, [
        sym("src/a.ts", "API", "namespace", {
          line_start: 1,
          line_end: 3,
        }),
        sym("src/a.ts", "Base", "class", {
          line_start: 2,
          scope_local_id: 1,
        }),
        // `interface API {}` in the function has no value meaning, so it does
        // not hide the namespace a class's `extends` reaches.
        sym("src/a.ts", "API", "interface", {
          line_start: 6,
          scope_local_id: 2,
        }),
        sym("src/a.ts", "Child", "class", {
          line_start: 7,
          scope_local_id: 2,
        }),
      ]);
      insertTypeHeritage(db, [
        heritageRow("src/a.ts", "Child", "class", "Base", "API.Base", {
          child_line_start: 7,
          child_scope_local_id: 2,
        }),
      ]);
      const [row] = resolveTypeHeritage(db);
      expect([row?.base_symbol_id, row?.resolution_kind]).toEqual([
        2,
        "same-file",
      ]);
    } finally {
      db.close();
    }
  });

  it.each([
    { label: "the augmentation first", localFirst: false },
    { label: "the local namespace first", localFirst: true },
  ])(
    "prefers a file-local namespace over a global augmentation with $label",
    ({ localFirst }) => {
      const db = freshDb();
      try {
        addFile(db, "src/a.ts");
        insertScopes(db, [
          {
            file_path: "src/a.ts",
            local_id: 0,
            kind: "module",
            parent_local_id: null,
            line_start: 1,
            line_end: 12,
            owner_symbol_name: null,
          },
          {
            file_path: "src/a.ts",
            local_id: 1,
            kind: "namespace",
            parent_local_id: 0,
            line_start: 1,
            line_end: 3,
            owner_symbol_name: "API",
          },
          {
            file_path: "src/a.ts",
            local_id: 2,
            kind: "namespace",
            parent_local_id: 0,
            line_start: 5,
            line_end: 7,
            owner_symbol_name: "API",
          },
        ]);
        // Both namespaces sit at module scope; only the signature tells the
        // `declare global` declaration space from the file's own. The pair
        // declared first in the file is also the pair inserted first, so a
        // resolver that always takes the first (or the last) candidate cannot
        // pass both variants: the file-local `Base` is the second pair's row
        // when the augmentation comes first and the first pair's row when the
        // local namespace does.
        const declaration = (
          augmentation: boolean,
          lineStart: number,
          scope: number,
        ) => [
          sym("src/a.ts", "API", "namespace", {
            line_start: lineStart,
            line_end: lineStart + 2,
            ...(augmentation ? { signature: "global namespace API" } : {}),
          }),
          sym("src/a.ts", "Base", "class", {
            line_start: lineStart + 1,
            scope_local_id: scope,
          }),
        ];
        insertSymbols(db, [
          ...declaration(!localFirst, 1, 1),
          ...declaration(localFirst, 5, 2),
          sym("src/a.ts", "Child", "class", { line_start: 9 }),
        ]);
        insertTypeHeritage(db, [
          heritageRow("src/a.ts", "Child", "class", "Base", "API.Base", {
            child_line_start: 9,
          }),
        ]);
        const [row] = resolveTypeHeritage(db);
        // The file-local `API` shadows the global one whatever order the two
        // declarations appear in.
        expect(row?.base_symbol_id).toBe(localFirst ? 2 : 4);
        expect(row?.resolution_kind).toBe("same-file");
      } finally {
        db.close();
      }
    },
  );

  it("resolves a namespace import's member as a module export", () => {
    const db = freshDb();
    try {
      for (const path of ["src/provider.ts", "src/consumer.ts"])
        addFile(db, path);
      insertSymbols(db, [
        sym("src/provider.ts", "Base", "class", { line_start: 1 }),
        sym("src/provider.ts", "Contract", "interface", { line_start: 2 }),
        sym("src/consumer.ts", "Child", "class", { line_start: 5 }),
        sym("src/consumer.ts", "IChild", "interface", { line_start: 6 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "Base",
          kind: "class",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
        {
          file_path: "src/provider.ts",
          name: "Contract",
          kind: "interface",
          is_default: 0,
          re_export_source: null,
          line_start: 2,
          line_end: 2,
          column_start: 0,
          column_end: 8,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            resolved_path: "src/provider.ts",
            specifiers: "* as api",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            imported_name: "*",
            local_name: "api",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "namespace",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        heritageRow("src/consumer.ts", "Child", "class", "Base", "api.Base"),
        heritageRow(
          "src/consumer.ts",
          "IChild",
          "interface",
          "Contract",
          "api.Contract",
        ),
      ]);
      const rows = resolveTypeHeritage(db);
      // `api.Base` names the module's export `Base`, not a member of a
      // namespace declaration in the provider.
      expect(rows.map((row) => [row.child_name, row.base_symbol_id])).toEqual([
        ["Child", 1],
        ["IChild", 2],
      ]);
    } finally {
      db.close();
    }
  });

  it("keeps a namespace import's missing export unresolved", () => {
    const db = freshDb();
    try {
      for (const path of ["src/provider.ts", "src/consumer.ts"])
        addFile(db, path);
      insertSymbols(db, [
        sym("src/provider.ts", "Base", "class", { line_start: 1 }),
        sym("src/consumer.ts", "Child", "class", { line_start: 5 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/provider.ts",
          name: "Base",
          kind: "class",
          is_default: 0,
          re_export_source: null,
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 0,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            resolved_path: "src/provider.ts",
            specifiers: "* as api",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./provider",
            imported_name: "*",
            local_name: "api",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "namespace",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        heritageRow(
          "src/consumer.ts",
          "Child",
          "class",
          "Missing",
          "api.Missing",
        ),
      ]);
      const [row] = resolveTypeHeritage(db);
      expect([row?.base_symbol_id, row?.base_file_path]).toEqual([
        null,
        "src/provider.ts",
      ]);
    } finally {
      db.close();
    }
  });
  it("binds no base for a type-space clause that names only a value", () => {
    const db = freshDb();
    try {
      addFile(db, "src/a.ts");
      // A function declaration holds no type: `interface IChild extends Foo`
      // has no base to bind, while a class's `extends` still names the value.
      insertSymbols(db, [
        sym("src/a.ts", "Foo", "function", { line_start: 1 }),
        sym("src/a.ts", "IChild", "interface", { line_start: 3 }),
        sym("src/a.ts", "Child", "class", { line_start: 4 }),
      ]);
      insertTypeHeritage(db, [
        heritageRow("src/a.ts", "IChild", "interface", "Foo", null, {
          child_line_start: 3,
        }),
        heritageRow("src/a.ts", "Child", "class", "Foo", null, {
          child_line_start: 4,
        }),
      ]);
      const rows = resolveTypeHeritage(db);
      expect(
        rows.map((row) => [
          row.child_name,
          row.base_symbol_id,
          row.resolution_kind,
        ]),
      ).toEqual([
        ["IChild", null, "unresolved"],
        ["Child", 1, "same-file"],
      ]);
    } finally {
      db.close();
    }
  });

  it("lets a qualified type base reach a namespace past an inner interface", () => {
    const db = freshDb();
    try {
      addFile(db, "src/a.ts");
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
          kind: "namespace",
          parent_local_id: 0,
          line_start: 1,
          line_end: 3,
          owner_symbol_name: "API",
        },
        {
          file_path: "src/a.ts",
          local_id: 2,
          kind: "function",
          parent_local_id: 0,
          line_start: 5,
          line_end: 9,
          owner_symbol_name: "f",
        },
      ]);
      insertSymbols(db, [
        sym("src/a.ts", "API", "namespace", {
          line_start: 1,
          line_end: 3,
        }),
        sym("src/a.ts", "Base", "interface", {
          line_start: 2,
          scope_local_id: 1,
        }),
        // A qualified type looks its root up in namespace space, so an inner
        // `interface API {}` is not what `API.Base` names.
        sym("src/a.ts", "API", "interface", {
          line_start: 6,
          scope_local_id: 2,
        }),
        sym("src/a.ts", "IChild", "interface", {
          line_start: 7,
          scope_local_id: 2,
        }),
      ]);
      insertTypeHeritage(db, [
        heritageRow("src/a.ts", "IChild", "interface", "Base", "API.Base", {
          child_line_start: 7,
          child_scope_local_id: 2,
        }),
      ]);
      const [row] = resolveTypeHeritage(db);
      expect([row?.base_symbol_id, row?.resolution_kind]).toEqual([
        2,
        "same-file",
      ]);
    } finally {
      db.close();
    }
  });

  it("keeps a broken re-export from publishing the barrel's own declaration", () => {
    const db = freshDb();
    try {
      addFile(db, "src/barrel.ts");
      addFile(db, "src/consumer.ts");
      // `export { Base } from "./provider"` whose provider no longer resolves:
      // the name is unpublished, so the barrel's private `class Base` is not
      // what the consumer imported.
      insertSymbols(db, [
        sym("src/barrel.ts", "Base", "class", {
          line_start: 1,
          is_exported: 0,
        }),
        sym("src/consumer.ts", "Child", "class", { line_start: 5 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/barrel.ts",
          name: "Base",
          kind: "re-export",
          is_default: 0,
          re_export_source: "./provider",
          re_export_resolved_path: null,
          re_export_imported_name: "Base",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 1,
        },
      ]);
      const named = namedImport(
        "src/consumer.ts",
        "Base",
        "Base",
        "src/barrel.ts",
      );
      insertImportsWithSpecifiers(db, [named.importRow], [named.specifierRow]);
      insertTypeHeritage(db, [
        heritageRow("src/consumer.ts", "Child", "class", "Base", null),
      ]);
      const [row] = resolveTypeHeritage(db);
      expect([row?.base_symbol_id, row?.resolution_kind]).toEqual([
        null,
        "imported",
      ]);
    } finally {
      db.close();
    }
  });

  it("keeps a broken re-export from standing in for a namespace import", () => {
    const db = freshDb();
    try {
      addFile(db, "src/barrel.ts");
      addFile(db, "src/consumer.ts");
      insertSymbols(db, [
        sym("src/barrel.ts", "Base", "class", {
          line_start: 1,
          is_exported: 0,
        }),
        sym("src/consumer.ts", "Child", "class", { line_start: 6 }),
      ]);
      insertExports(db, [
        {
          file_path: "src/barrel.ts",
          name: "Base",
          kind: "re-export",
          is_default: 0,
          re_export_source: "./provider",
          re_export_resolved_path: null,
          re_export_imported_name: "Base",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 4,
          is_re_export: 1,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/consumer.ts",
            source: "./barrel",
            resolved_path: "src/barrel.ts",
            specifiers: "*",
            is_type_only: 0,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/consumer.ts",
            source: "./barrel",
            imported_name: "*",
            local_name: "api",
            line: 1,
            column_start: 0,
            column_end: 3,
            kind: "namespace",
            is_type_only: 0,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        heritageRow("src/consumer.ts", "Child", "class", "Base", "api.Base", {
          child_line_start: 6,
        }),
      ]);
      const [row] = resolveTypeHeritage(db);
      expect([row?.base_symbol_id, row?.resolution_kind]).toEqual([
        null,
        "qualified-unresolved",
      ]);
    } finally {
      db.close();
    }
  });

  /**
   * Database wrapper that records how many parameters each statement binds.
   * `bun:sqlite`, which runs the tests, accepts far more than the
   * `better-sqlite3` build the CLI ships on, so a parameter-cap failure cannot
   * be provoked here; the bound each statement stays inside is what the test
   * can assert.
   */
  function countingDb(inner: CodemapDatabase) {
    const bound: number[] = [];
    const db: CodemapDatabase = {
      run: (sql, params) => inner.run(sql, params),
      query: <T>(sql: string) => ({
        get: (...params: unknown[]) => inner.query<T>(sql).get(...params),
        all: (...params: unknown[]) => {
          bound.push(params.length);
          return inner.query<T>(sql).all(...params);
        },
      }),
      transaction: <T>(fn: () => T) => inner.transaction(fn),
      close: () => inner.close(),
    };
    return { db, bound };
  }

  it("chunks a scoped pass's file lists under the adapter's parameter cap", () => {
    const inner = freshDb();
    try {
      addFile(inner, "src/a.ts");
      insertSymbols(inner, [
        sym("src/a.ts", "Base", "interface"),
        sym("src/a.ts", "Derived", "interface", { line_start: 5 }),
      ]);
      insertTypeHeritage(inner, [
        heritageRow("src/a.ts", "Derived", "interface", "Base", null),
      ]);
      // Two and a half chunks of paths: one statement would bind 2002
      // parameters for the heritage rows and 1001 for each scope query.
      const paths = ["src/a.ts"];
      for (let i = 0; paths.length <= 1000; i++)
        paths.push(`src/generated/file-${i}.ts`);
      const { db, bound } = countingDb(inner);
      const rows = resolveTypeHeritage(db, paths);
      expect(rows.map((row) => row.resolution_kind)).toEqual(["same-file"]);
      expect(expandHeritageResolveScope(db, paths)).toContain("src/a.ts");
      // 400-path chunks: the heritage query is the widest at two lists of 400.
      expect(Math.max(...bound)).toBeLessThanOrEqual(800);
    } finally {
      inner.close();
    }
  });
});

describe("persistTypeHeritageResolution", () => {
  it("updates base_file_path and base_symbol_id in the database", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        sym("src/a.ts", "Base", "interface"),
        sym("src/a.ts", "Derived", "interface", { line_start: 5 }),
      ]);
      insertTypeHeritage(db, [
        {
          child_file_path: "src/a.ts",
          child_name: "Derived",
          child_kind: "interface",
          child_line_start: 5,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        },
      ]);
      const rowId = db
        .query<{ id: number }>("SELECT id FROM type_heritage LIMIT 1")
        .get()!.id;
      const resolved = resolveTypeHeritage(db);
      persistTypeHeritageResolution(db, resolved);
      const row = db
        .query<{
          base_file_path: string | null;
          base_symbol_id: number | null;
          resolution_kind: string;
        }>(
          "SELECT base_file_path, base_symbol_id, resolution_kind FROM type_heritage WHERE id = ?",
        )
        .get(rowId);
      expect(row?.resolution_kind).toBe("same-file");
      expect(row?.base_file_path).toBe("src/a.ts");
      expect(row?.base_symbol_id).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("expandHeritageResolveScope", () => {
  it("includes importers and consumers of changed base files", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/base.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            resolved_path: "src/base.ts",
            specifiers: "Base",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./base",
            imported_name: "Base",
            local_name: "Base",
            line: 1,
            column_start: 0,
            column_end: 4,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "src/child.ts",
          child_name: "Child",
          child_kind: "interface",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: null,
          base_file_path: "src/base.ts",
          base_symbol_id: null,
          resolution_kind: "imported",
          type_args: null,
        },
      ]);
      const scope = expandHeritageResolveScope(db, ["src/base.ts"]);
      expect(scope.sort()).toEqual(["src/base.ts", "src/child.ts"]);
    } finally {
      db.close();
    }
  });

  it("includes importers of barrels re-exporting from changed base files", () => {
    const db = freshDb();
    try {
      insertFile(db, {
        path: "src/types/hierarchy.ts",
        content_hash: "h1",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/types/barrel.ts",
        content_hash: "h2",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertFile(db, {
        path: "src/child.ts",
        content_hash: "h3",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertExports(db, [
        {
          file_path: "src/types/barrel.ts",
          name: "Animal",
          kind: "interface",
          is_default: 0,
          re_export_source: "./hierarchy",
          re_export_resolved_path: "src/types/hierarchy.ts",
          re_export_imported_name: "Animal",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 6,
          is_re_export: 1,
        },
      ]);
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "src/child.ts",
            source: "./types/barrel",
            resolved_path: "src/types/barrel.ts",
            specifiers: "Animal",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [
          {
            file_path: "src/child.ts",
            source: "./types/barrel",
            imported_name: "Animal",
            local_name: "Animal",
            line: 1,
            column_start: 0,
            column_end: 6,
            kind: "named",
            is_type_only: 1,
            import_index: 0,
          },
        ],
      );
      const scope = expandHeritageResolveScope(db, ["src/types/hierarchy.ts"]);
      // The barrel itself is in scope too: its own heritage rows re-resolve
      // against the file it re-exports from.
      expect(scope.sort()).toEqual([
        "src/child.ts",
        "src/types/barrel.ts",
        "src/types/hierarchy.ts",
      ]);
    } finally {
      db.close();
    }
  });

  it("walks the whole re-export chain when an intermediate barrel changes", () => {
    const db = freshDb();
    try {
      // provider <- near <- mid <- far <- consumer. Only `near` is edited, so
      // the consumer's recorded provider (`provider`) is untouched and the only
      // way to select it is to follow the chain to `far`.
      for (const path of [
        "provider.ts",
        "near.ts",
        "mid.ts",
        "far.ts",
        "consumer.ts",
      ]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      insertImportsWithSpecifiers(
        db,
        [
          {
            file_path: "consumer.ts",
            source: "./far",
            resolved_path: "far.ts",
            specifiers: "API",
            is_type_only: 1,
            line_number: 1,
          },
        ],
        [],
      );
      insertTypeHeritage(db, [
        {
          child_file_path: "consumer.ts",
          child_name: "Child",
          child_kind: "class",
          child_line_start: 3,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "API.Base",
          base_file_path: "provider.ts",
          base_symbol_id: null,
          resolution_kind: "imported",
          type_args: null,
        },
      ]);
      insertExports(db, [
        {
          file_path: "near.ts",
          name: "API",
          kind: "re-export",
          is_default: 0,
          re_export_source: "./provider",
          re_export_resolved_path: "provider.ts",
          re_export_imported_name: "API",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
          is_re_export: 1,
        },
        {
          file_path: "mid.ts",
          name: "API",
          kind: "re-export",
          is_default: 0,
          re_export_source: "./near",
          re_export_resolved_path: "near.ts",
          re_export_imported_name: "API",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
          is_re_export: 1,
        },
        {
          file_path: "far.ts",
          name: "API",
          kind: "re-export",
          is_default: 0,
          re_export_source: "./mid",
          re_export_resolved_path: "mid.ts",
          re_export_imported_name: "API",
          line_start: 1,
          line_end: 1,
          column_start: 0,
          column_end: 3,
          is_re_export: 1,
        },
      ]);
      const scope = expandHeritageResolveScope(db, ["near.ts"]);
      // `consumer.ts` imports `far.ts` and recorded `provider.ts` as its base
      // file: only the barrel chain explains why the edit reaches it.
      expect(scope.sort()).toEqual([
        "consumer.ts",
        "far.ts",
        "mid.ts",
        "near.ts",
      ]);
    } finally {
      db.close();
    }
  });
});

describe("symbols read by resolveTypeHeritage", () => {
  const files = Array.from({ length: 300 }, (_, i) => `src/${i}.ts`);

  function plansOfSymbolReads(filePaths?: readonly string[]): string[] {
    const db = freshDb();
    try {
      createIndexes(db);
      for (const path of files) {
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
      insertTypeHeritage(
        db,
        files.map((path) => ({
          child_file_path: path,
          child_name: "Derived",
          child_kind: "class",
          child_line_start: 1,
          relation: "extends",
          base_simple_name: "Base",
          base_qualified_name: "Base",
          base_file_path: null,
          base_symbol_id: null,
          resolution_kind: "unresolved",
          type_args: null,
        })),
      );
      const reads = new Set<string>();
      const query = db.query.bind(db);
      db.query = ((sql: string) => {
        if (/FROM symbols\b.*'interface'/.test(sql)) reads.add(sql);
        return query(sql);
      }) as typeof db.query;
      resolveTypeHeritage(db, filePaths);
      return [...reads].flatMap((sql) =>
        query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array(sql.split("?").length - 1).fill("src/0.ts"))
          .map((row) => row.detail),
      );
    } finally {
      db.close();
    }
  }

  it("scans the table once for the whole index", () => {
    expect(plansOfSymbolReads()).toEqual(["SCAN symbols"]);
  });

  it("looks up the files of a scoped pass, however many", () => {
    expect(plansOfSymbolReads(files)).toEqual([
      "SEARCH symbols USING INDEX idx_symbols_file (file_path=?)",
    ]);
  });
});
