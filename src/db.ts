import { existsSync } from "node:fs";

import type { ResolvedCodemapConfig, ResolvedRulePack } from "./config";
import { pushCall, pushReference, setCaller } from "./packed-rows";
import type { PackedRows, SymbolIds } from "./packed-rows";
import { REMOVED_TABLE_HINTS } from "./renames";
import { getCodemapConfig, getDatabasePath, isEphemeralMode } from "./runtime";
import { SCRIPT_PART_KINDS } from "./script-parts";
import { openCodemapDatabase } from "./sqlite-db";
import type { CodemapDatabase, BindValues } from "./sqlite-db";
import type { ValueType } from "./value-type";

/**
 * Raise it when an index of a released version would be wrong for this code.
 * See `docs/architecture.md` § Schema Versioning.
 */
export const SCHEMA_VERSION = 70;

export const CALLS_AST_ONLY_SQL = "(provenance IS NULL OR provenance = 'ast')";

export const META_CLONES_ENABLED_KEY = "clones_enabled";

export type { CodemapDatabase };

let ephemeralHandle: {
  config: ResolvedCodemapConfig;
  db: CodemapDatabase;
  built: boolean;
} | null = null;

export function getEphemeralDatabase(): CodemapDatabase {
  const config = getCodemapConfig();
  if (config.ephemeral !== true) {
    throw new Error(
      "Codemap: in-memory database requested outside ephemeral mode — pass --ephemeral or createCodemap({ ephemeral: true })",
    );
  }
  if (ephemeralHandle?.config === config) return ephemeralHandle.db;
  closeEphemeralDatabase();
  ephemeralHandle = {
    config,
    db: openCodemapDatabase(":memory:"),
    built: false,
  };
  return ephemeralHandle.db;
}

export function peekEphemeralDatabase(): CodemapDatabase | null {
  return ephemeralHandle?.db ?? null;
}

export function isEphemeralDatabase(db: CodemapDatabase): boolean {
  return ephemeralHandle?.db === db;
}

export function isEphemeralIndexBuilt(): boolean {
  if (!isEphemeralMode()) return false;
  const held = ephemeralHandle;
  if (held === null || held.config !== getCodemapConfig()) return false;
  return held.built;
}

export const EPHEMERAL_NOT_BUILT_MESSAGE =
  "Codemap: the ephemeral index is not built yet; use queryAsync() in ephemeral mode, or call index() first.";

export const EPHEMERAL_NO_AUTO_INDEX_MESSAGE =
  "codemap: --ephemeral always builds its index in memory, so --no-auto-index contradicts it — drop one of the two.";

export function markEphemeralIndexBuilt(db: CodemapDatabase): void {
  if (ephemeralHandle?.db !== db) return;
  ephemeralHandle.built = true;
}

export function clearEphemeralIndexBuilt(db: CodemapDatabase): void {
  if (ephemeralHandle?.db !== db) return;
  ephemeralHandle.built = false;
}

export function closeEphemeralDatabase(): Error | null {
  const held = ephemeralHandle;
  ephemeralHandle = null;
  if (held === null) return null;
  try {
    held.db.close();
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

export function openDb(): CodemapDatabase {
  if (!isEphemeralMode()) return openCodemapDatabase();
  const db = getEphemeralDatabase();
  db.run("PRAGMA query_only = 0");
  return db;
}

export const HITS_DDL = `CREATE TEMP TABLE hits (
  -- Only in a query with a text to search for: --text, or texts over MCP and HTTP. One row per line, never stored.
  file_path TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL, -- of the first place in the line, from 0
  text TEXT NOT NULL, -- the whole line
  section TEXT NOT NULL, -- code, tests or other
  symbol_name TEXT, -- the innermost function, class or test around the line
  symbol_id INTEGER -- symbols.id, for a function without a row there the id of the one around it, or NULL for a test and in a file that isn't indexed
) STRICT`;

export const FILE_MENTIONS_DDL = `CREATE TEMP TABLE file_mentions (
  -- Only in a query that reads it: the texts that name a file of unlinked_files. Never stored.
  path TEXT NOT NULL, -- the file of unlinked_files
  named_in TEXT NOT NULL, -- the file with the text, of any kind
  line_start INTEGER NOT NULL,
  is_note INTEGER NOT NULL, -- 1 in documentation or a comment, which loads nothing
  is_string INTEGER NOT NULL -- 1 where code only has the path in a string, so nobody knows what it does with it
) STRICT`;

export const UNCERTAIN_USES_DDL = `CREATE TEMP TABLE uncertain_uses (
  -- Only in a query that reads it: things that no code uses, but that something else may use. Never stored.
  file_path TEXT NOT NULL,
  name TEXT NOT NULL, -- * is the whole file, and 'export *' only a line such as export * from './a'
  used TEXT NOT NULL, -- possibly or unknown
  why TEXT NOT NULL, -- named_in_text, has_decorator and so on, see the recipe unimported-exports
  seen_at TEXT, -- the place that says so, as file:line
  PRIMARY KEY (file_path, name)
) STRICT`;

export const ENV_FILE_VARIABLES_DDL = `CREATE TEMP TABLE env_file_variables (
  -- Only in a query that reads it: the names in files such as .env.example, without the values. Never stored.
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  line_start INTEGER NOT NULL
) STRICT`;

export const MODULE_OBJECT_USES_DDL = `CREATE TEMP TABLE module_object_uses (
  -- Only in a query that reads it: what code takes from a module that it has as an object (import * as x, import(), require()). Never stored.
  module TEXT NOT NULL, -- the file that is imported
  name TEXT NOT NULL, -- the export that is taken, or '*' where the code hands on the whole object, so it can use any value in it
  file_path TEXT NOT NULL,
  line_start INTEGER NOT NULL -- of the first such place in the file
) STRICT`;

const QUERY_TABLES = [
  "hits",
  "file_mentions",
  "unlinked_files",
  "module_object_uses",
];

export function dropTempTable(db: CodemapDatabase, table: string): void {
  db.run(`DROP TABLE IF EXISTS temp.${table}`);
}

export function changeTempTables<T>(db: CodemapDatabase, change: () => T): T {
  const before = db
    .query<{ query_only: number }>("PRAGMA query_only")
    .get()?.query_only;
  db.run("PRAGMA query_only = 0");
  try {
    return change();
  } finally {
    db.run(`PRAGMA query_only = ${before}`);
  }
}

let sharedReadonlyDb: CodemapDatabase | undefined;

export function shareReadonlyDb<T>(read: (db: CodemapDatabase) => T): T {
  const db = openReadonlyDb();
  sharedReadonlyDb = db;
  try {
    return read(db);
  } finally {
    sharedReadonlyDb = undefined;
    closeDb(db, { readonly: true });
  }
}

export function openReadonlyDb(): CodemapDatabase {
  if (sharedReadonlyDb !== undefined) return sharedReadonlyDb;
  if (isEphemeralMode()) {
    const db = getEphemeralDatabase();
    if (!isEphemeralIndexBuilt()) throw new Error(EPHEMERAL_NOT_BUILT_MESSAGE);
    db.run("PRAGMA query_only = 1");
    return db;
  }
  const path = getDatabasePath();
  // External: SQLite cannot open an anonymous in-memory database read-only.
  if (path === ":memory:") return openDb();
  if (!existsSync(path)) closeDb(openDb());
  return openCodemapDatabase(path, true);
}

export function closeDb(db: CodemapDatabase, opts?: { readonly?: boolean }) {
  if (db === sharedReadonlyDb) return;
  if (isEphemeralDatabase(db)) {
    db.run("PRAGMA query_only = 0");
    for (const table of QUERY_TABLES) dropTempTable(db, table);
    return;
  }
  try {
    if (!opts?.readonly) {
      db.run("PRAGMA analysis_limit = 400");
      db.run("PRAGMA optimize");
    }
  } finally {
    db.close();
  }
}

export const TEST_PATH_GLOBS = [
  "*/__tests__/*",
  "*/__mocks__/*",
  "*/test/*",
  "*/tests/*",
  "*.test.*",
  "*.test-d.*",
  "*.spec.*",
  "*.e2e.*",
  "*_test.[jt]s",
  "*_test.[jt]sx",
  "*_test.m[jt]s",
] as const;

export function createTables(db: CodemapDatabase) {
  db.run(`
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      size INTEGER NOT NULL,
      line_count INTEGER NOT NULL,
      language TEXT NOT NULL,
      last_modified INTEGER NOT NULL,
      indexed_at INTEGER NOT NULL,
      is_barrel INTEGER NOT NULL DEFAULT 0,
      has_side_effects INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS parse_errors (
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      line INTEGER NOT NULL,
      column INTEGER NOT NULL,
      message TEXT NOT NULL,
      -- Where the part ends that can't be read, if the rest of the file is known.
      line_end INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_parse_errors_file ON parse_errors(file_path);

    CREATE TABLE IF NOT EXISTS symbols (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      signature TEXT NOT NULL,
      is_exported INTEGER NOT NULL DEFAULT 0,
      is_default_export INTEGER NOT NULL DEFAULT 0,
      members TEXT,
      doc_comment TEXT,
      value TEXT,
      parent_name TEXT,
      visibility TEXT,
      complexity REAL,
      cognitive_complexity INTEGER,
      name_line INTEGER NOT NULL DEFAULT 0,
      name_column_start INTEGER NOT NULL DEFAULT 0,
      name_column_end INTEGER NOT NULL DEFAULT 0,
      scope_local_id INTEGER NOT NULL DEFAULT 0,
      body_line_count INTEGER,
      param_count INTEGER,
      nesting_depth INTEGER,
      return_type TEXT,
      is_async INTEGER NOT NULL DEFAULT 0,
      is_generator INTEGER NOT NULL DEFAULT 0,
      body_hash TEXT,
      class_scope_id INTEGER,
      value_type TEXT,
      object_path TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS file_metrics (
      file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
      total_lines INTEGER NOT NULL,
      code_lines INTEGER NOT NULL,
      blank_lines INTEGER NOT NULL,
      comment_lines INTEGER NOT NULL,
      let_count INTEGER NOT NULL DEFAULT 0,
      const_count INTEGER NOT NULL DEFAULT 0,
      var_count INTEGER NOT NULL DEFAULT 0,
      function_count INTEGER NOT NULL DEFAULT 0,
      arrow_count INTEGER NOT NULL DEFAULT 0,
      class_count INTEGER NOT NULL DEFAULT 0,
      interface_count INTEGER NOT NULL DEFAULT 0,
      export_count INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS file_churn (
      file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
      commit_count INTEGER NOT NULL,
      weighted_commits REAL NOT NULL,
      lines_added INTEGER,
      lines_removed INTEGER,
      last_commit_at TEXT,
      churn_trend TEXT,
      computed_at TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('git', 'config')),
      commit_days TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      source TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'import' CHECK (kind IN ('import', 'require', 'lazy', 'mod')),
      resolved_path TEXT,
      specifiers TEXT NOT NULL,
      is_type_only INTEGER NOT NULL DEFAULT 0,
      line_number INTEGER NOT NULL,
      line_end INTEGER
    ) STRICT;

    -- External: SQLite stores comments inside CREATE TABLE, and some versions' DROP COLUMN then fails.
    CREATE TABLE IF NOT EXISTS exports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      re_export_source TEXT,
      re_export_resolved_path TEXT,
      re_export_imported_name TEXT,
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      local_line INTEGER,
      local_column INTEGER,
      is_re_export INTEGER NOT NULL DEFAULT 0,
      statement_line_start INTEGER,
      is_type_only INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS components (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      props_type TEXT,
      hooks_used TEXT NOT NULL,
      is_default_export INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dependencies (
      from_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      to_path TEXT NOT NULL,
      -- Edge provenance: 'static' for import / re-export, 'dynamic' for a
      -- resolved literal import(). Composite PK keeps one row per pair and
      -- static edges insert first, so they win collisions (INSERT OR IGNORE).
      -- 'package' for two files that need no import: of one package in Go, or in Rust
      -- a type and an impl of it in another file.
      kind TEXT NOT NULL DEFAULT 'static' CHECK (kind IN ('static', 'dynamic', 'package')),
      PRIMARY KEY (from_path, to_path)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS markers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      line_number INTEGER NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      column_start INTEGER NOT NULL DEFAULT 0,
      column_end INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS css_variables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      value TEXT,
      scope TEXT NOT NULL,
      line_number INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS css_classes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_module INTEGER NOT NULL DEFAULT 0,
      line_number INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS css_keyframes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      line_number INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      caller_name TEXT NOT NULL,
      caller_scope TEXT NOT NULL,
      callee_name TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      args_count INTEGER,
      is_method_call INTEGER NOT NULL DEFAULT 0,
      is_constructor_call INTEGER NOT NULL DEFAULT 0,
      is_optional_chain INTEGER NOT NULL DEFAULT 0,
      is_optional_member INTEGER NOT NULL DEFAULT 0,
      callee_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
      callee_resolution_kind TEXT CHECK (
        callee_resolution_kind IS NULL OR callee_resolution_kind IN (
          'same-file', 'imported', 're-exported', 'library', 'global',
          'unresolved', 'key'
        )
      ),
      provenance TEXT CHECK (
        provenance IS NULL OR provenance IN ('ast', 'creates', 'fixture')
      ),
      -- Same file as the call, so both are always replaced together. A foreign
      -- key would need an index.
      caller_symbol_id INTEGER,
      this_class_scope_id INTEGER,
      this_is_static INTEGER NOT NULL DEFAULT 0,
      scope_local_id INTEGER,
      receiver_type TEXT,
      receiver_symbol_id INTEGER
    ) STRICT;

    CREATE TABLE IF NOT EXISTS call_sources (
      source_path TEXT NOT NULL,
      file_path TEXT NOT NULL,
      PRIMARY KEY (source_path, file_path)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS type_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      symbol_name TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT,
      is_optional INTEGER NOT NULL DEFAULT 0,
      is_readonly INTEGER NOT NULL DEFAULT 0,
      doc_comment TEXT,
      line_start INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS type_heritage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      child_name TEXT NOT NULL,
      child_kind TEXT NOT NULL,
      child_line_start INTEGER NOT NULL,
      child_scope_local_id INTEGER NOT NULL DEFAULT 0,
      child_class_scope_id INTEGER NOT NULL DEFAULT 0,
      relation TEXT NOT NULL CHECK (relation IN ('extends', 'implements')),
      base_simple_name TEXT NOT NULL,
      base_qualified_name TEXT,
      base_file_path TEXT,
      base_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
      resolution_kind TEXT NOT NULL CHECK (
        resolution_kind IN ('same-file', 'imported', 'qualified-unresolved', 'unresolved')
      ),
      type_args TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS scopes (
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      local_id INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('module','function','arrow','class','method','interface','type-alias','for','catch','namespace','block')),
      parent_local_id INTEGER,
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      owner_symbol_name TEXT,
      PRIMARY KEY (file_path, local_id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS "references" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('value','type','jsx','member')),
      scope_local_id INTEGER NOT NULL DEFAULT 0,
      is_write INTEGER NOT NULL DEFAULT 0,
      is_optional_member INTEGER NOT NULL DEFAULT 0,
      is_shorthand INTEGER NOT NULL DEFAULT 0,
      unindexed_scope_local_id INTEGER,
      is_qualifier INTEGER NOT NULL DEFAULT 0,
      taken_members TEXT,
      receiver_type TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS bindings (
      reference_id INTEGER PRIMARY KEY REFERENCES "references"(id) ON DELETE CASCADE,
      resolved_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
      resolution_kind TEXT NOT NULL CHECK (resolution_kind IN (
        'same-file','imported','re-exported','global','unresolved'
      )),
      is_external INTEGER NOT NULL DEFAULT 0
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS test_suites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('describe','it','test','suite','context')),
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      parent_suite_id INTEGER REFERENCES test_suites(id) ON DELETE CASCADE,
      is_skipped INTEGER NOT NULL DEFAULT 0,
      is_only INTEGER NOT NULL DEFAULT 0,
      is_todo INTEGER NOT NULL DEFAULT 0,
      is_conditional INTEGER NOT NULL DEFAULT 0,
      framework TEXT NOT NULL CHECK (framework IN ('vitest','jest','bun-test','deno','node-test','mocha','pytest','unittest','go-test','cargo-test','unknown'))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS runtime_markers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('console','debugger','throw','process-env','import-meta-env','main','sys-path','own-names','kept-import')),
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      detail TEXT,
      scope_local_id INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS function_params (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      owner_name TEXT NOT NULL,
      owner_kind TEXT NOT NULL,
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      type_text TEXT,
      default_text TEXT,
      is_rest INTEGER NOT NULL DEFAULT 0,
      is_optional INTEGER NOT NULL DEFAULT 0,
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS re_export_chains (
      from_file TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      from_name TEXT NOT NULL,
      to_file TEXT NOT NULL,
      to_name TEXT NOT NULL,
      hops INTEGER NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (from_file, from_name)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS module_cycles (
      file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
      cycle_id INTEGER NOT NULL,
      cycle_size INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('static', 'lazy', 'type')),
      path TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dynamic_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('literal','template','expression','type','pattern')),
      source_text TEXT,
      resolved_path TEXT,
      in_async_fn INTEGER NOT NULL DEFAULT 0,
      scope_local_id INTEGER NOT NULL DEFAULT 0,
      returned_to TEXT,
      type_taken TEXT
    ) STRICT;

    -- What a file loads without an import, as its own text says it. Which file a
    -- target means is asked anew each time. Only the version in Rust fills it.
    CREATE TABLE IF NOT EXISTS file_loads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN (
        'path','program-path','word','mock','setup','alias','condition','unknown'
      )),
      name TEXT,
      target TEXT NOT NULL,
      condition TEXT,
      line_start INTEGER
    ) STRICT;

    CREATE TABLE IF NOT EXISTS jsx_elements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      component_name TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      is_self_closing INTEGER NOT NULL DEFAULT 0,
      is_fragment INTEGER NOT NULL DEFAULT 0,
      namespace_prefix TEXT,
      -- Same file as the element, so both are always replaced together. A foreign
      -- key would need an index.
      parent_element_id INTEGER,
      children_count INTEGER NOT NULL DEFAULT 0,
      is_lowercase INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS jsx_attributes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      element_id INTEGER NOT NULL REFERENCES jsx_elements(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      line INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      value_kind TEXT NOT NULL CHECK (value_kind IN ('string','expression','boolean','spread','element')),
      value_text TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS async_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      caller_scope TEXT NOT NULL,
      awaited_expression TEXT,
      awaited_callee_name TEXT,
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      in_loop INTEGER NOT NULL DEFAULT 0,
      in_try INTEGER NOT NULL DEFAULT 0,
      scope_local_id INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS try_catch (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      containing_scope_local_id INTEGER NOT NULL DEFAULT 0,
      try_line_start INTEGER NOT NULL,
      try_line_end INTEGER NOT NULL,
      has_catch INTEGER NOT NULL DEFAULT 0,
      catch_param TEXT,
      catch_rethrows INTEGER NOT NULL DEFAULT 0,
      catch_logs_only INTEGER NOT NULL DEFAULT 0,
      catch_is_empty INTEGER NOT NULL DEFAULT 0,
      has_finally INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS decorators (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      target_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('class','method','property','parameter','accessor','function','struct','enum','union','variant','trait','type','const','static','module','macro')),
      name TEXT NOT NULL,
      line INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      args_text TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS import_specifiers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      import_id INTEGER REFERENCES imports(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      line INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      imported_name TEXT NOT NULL,
      imported_line INTEGER,
      imported_column INTEGER,
      local_name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('named','default','namespace','side-effect')),
      is_type_only INTEGER NOT NULL DEFAULT 0,
      specifier_column_start INTEGER,
      specifier_column_end INTEGER
    ) STRICT;

    CREATE TABLE IF NOT EXISTS suppressions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      line_number INTEGER NOT NULL,
      recipe_id TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS query_baselines (
      name TEXT PRIMARY KEY,
      recipe_id TEXT,
      sql TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      git_ref TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS coverage (
      file_path        TEXT    NOT NULL,
      name             TEXT    NOT NULL,
      line_start       INTEGER NOT NULL,
      coverage_pct     REAL,
      hit_statements   INTEGER NOT NULL,
      total_statements INTEGER NOT NULL,
      PRIMARY KEY (file_path, name, line_start)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS recipe_recency (
      recipe_id   TEXT PRIMARY KEY,
      last_run_at INTEGER NOT NULL,
      run_count   INTEGER NOT NULL DEFAULT 1
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS boundary_rules (
      name      TEXT PRIMARY KEY,
      from_glob TEXT NOT NULL,
      to_glob   TEXT NOT NULL,
      action    TEXT NOT NULL CHECK (action IN ('deny', 'allow'))
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS banned_import_rules (
      name        TEXT PRIMARY KEY,
      from_glob   TEXT NOT NULL,
      source_glob TEXT NOT NULL,
      message     TEXT
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS banned_call_rules (
      name        TEXT PRIMARY KEY,
      from_glob   TEXT NOT NULL,
      callee_glob TEXT NOT NULL,
      message     TEXT
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS clone_token_streams (
      content_hash TEXT NOT NULL,
      mode         TEXT NOT NULL CHECK (mode IN ('strict','renamed','loose')),
      token_count  INTEGER NOT NULL,
      tokens       TEXT NOT NULL,
      lines        TEXT NOT NULL,
      PRIMARY KEY (content_hash, mode)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS clone_groups (
      id             INTEGER PRIMARY KEY,
      mode           TEXT NOT NULL CHECK (mode IN ('strict','renamed','loose')),
      token_length   INTEGER NOT NULL,
      instance_count INTEGER NOT NULL,
      is_imports     INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS clone_instances (
      id           INTEGER PRIMARY KEY,
      group_id     INTEGER NOT NULL REFERENCES clone_groups(id) ON DELETE CASCADE,
      file_path    TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      line_start   INTEGER NOT NULL,
      line_end     INTEGER NOT NULL,
      token_start  INTEGER NOT NULL,
      token_length INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_clone_instances_file ON clone_instances(file_path);
    CREATE INDEX IF NOT EXISTS idx_clone_instances_group ON clone_instances(group_id);

    CREATE TABLE IF NOT EXISTS package_entries (
      declared_in TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      package_name  TEXT,
      is_private    INTEGER NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('package','export')),
      subpath       TEXT,
      file_path     TEXT REFERENCES files(path) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS declared_packages (
      declared_in TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      package     TEXT NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN ('dependencies','devDependencies','peerDependencies','optionalDependencies')),
      version     TEXT NOT NULL,
      imported_as TEXT NOT NULL,
      short_name  TEXT,
      commands    TEXT,
      required_peers TEXT,
      PRIMARY KEY (declared_in, package, kind)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS package_mentions (
      file_path   TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      package     TEXT NOT NULL,
      line_number INTEGER,
      word        TEXT NOT NULL,
      is_possible INTEGER NOT NULL,
      PRIMARY KEY (file_path, package)
    ) STRICT, WITHOUT ROWID;

    CREATE VIEW IF NOT EXISTS package_imports AS
    WITH sources(file_path, line_number, source, is_type_only, is_resolved) AS (
      SELECT file_path, line_number, source, is_type_only, resolved_path IS NOT NULL
      FROM imports
      WHERE (resolved_path IS NULL OR instr(resolved_path, 'node_modules/') > 0)
        AND file_path NOT IN (SELECT path FROM other_language_files)
      UNION ALL
      SELECT file_path, line_start, re_export_source, 0, NULL
      FROM exports
      WHERE is_re_export = 1 AND re_export_resolved_path IS NULL
        AND file_path NOT IN (SELECT path FROM other_language_files)
      UNION ALL
      SELECT file_path, line_start, source_text, 0, resolved_path IS NOT NULL
      FROM dynamic_imports
      WHERE source_kind = 'literal'
        AND (resolved_path IS NULL OR instr(resolved_path, 'node_modules/') > 0)
        AND file_path NOT IN (SELECT path FROM other_language_files)
    ),
    named AS (
      SELECT *, substr(source, 1, instr(source || '/', '/') - 1) AS first_part
      FROM sources
      WHERE source NOT GLOB '[./#~]*' AND source NOT GLOB '@/*' AND source <> ''
        AND (source NOT GLOB '*:*' OR source GLOB 'node:*')
    )
    SELECT file_path, line_number,
      CASE
        WHEN source GLOB 'node:*' OR first_part IN (
          'assert','async_hooks','buffer','child_process','cluster','console','constants','crypto','dgram','diagnostics_channel','dns','domain','events','fs','http','http2','https','inspector','module','net','os','path','perf_hooks','process','punycode','querystring','readline','repl','stream','string_decoder','sys','timers','tls','trace_events','tty','url','util','v8','vm','wasi','worker_threads','zlib'
        ) THEN 'node'
        WHEN source GLOB '@*' THEN first_part || '/' ||
          substr(source, length(first_part) + 2, instr(substr(source, length(first_part) + 2) || '/', '/') - 1)
        ELSE first_part
      END AS package,
      is_type_only, is_resolved
    FROM named;

    CREATE TABLE IF NOT EXISTS entry_file_globs (
      glob TEXT PRIMARY KEY
    ) STRICT, WITHOUT ROWID;

    CREATE VIEW IF NOT EXISTS framework_entry_files AS
    WITH
-- What shows that a package uses one: a config of its own, or a dependency.
framework_signs(framework, config, package) AS (
  VALUES
    ('astro', 'astro.config.*', 'astro'),
    ('cypress', 'cypress.config.*', 'cypress'),
    ('docusaurus', 'docusaurus.config.*', '@docusaurus/core'),
    ('expo', NULL, 'expo'),
    ('expo', NULL, 'react-native'),
    ('expo-router', NULL, 'expo-router'),
    ('fresh', 'fresh.config.*', 'fresh'),
    ('fresh', NULL, '@fresh/core'),
    ('gatsby', 'gatsby-config.*', 'gatsby'),
    ('kit', NULL, '@sveltejs/kit'),
    ('next', 'next.config.*', NULL),
    ('nitro', 'nitro.config.*', 'nitro'),
    ('nitro', NULL, 'nitropack'),
    ('nitro', 'nuxt.config.*', 'nuxt'),
    ('nitro-app', 'nitro.config.*', 'nitro'),
    ('nuxt', 'nuxt.config.*', 'nuxt'),
    ('qwik', NULL, '@builder.io/qwik-city'),
    ('qwik', NULL, '@qwik.dev/router'),
    ('remix', 'react-router.config.*', '@react-router/dev'),
    ('remix', 'remix.config.*', '@remix-run/dev'),
    ('solid-start', NULL, '@solidjs/start'),
    ('tanstack-router', NULL, '@tanstack/router-plugin'),
    ('tanstack-router', NULL, '@tanstack/router-cli'),
    ('tanstack-router', NULL, '@tanstack/router-vite-plugin'),
    ('tanstack-start', NULL, '@tanstack/react-start'),
    ('tanstack-start', NULL, '@tanstack/solid-start'),
    ('tanstack-start', NULL, '@tanstack/vue-start')
),
-- Names up to the first dot, or all of them. 'top' leaves out folders below, and
-- 'index' has only their index file.
framework_folders(framework, folder, stems, below) AS (
  VALUES
    ('astro', 'src/', ' middleware content live ', 'top'),
    ('astro', 'src/actions/', ' index ', 'top'),
    ('astro', 'src/content/', ' config ', 'top'),
    ('astro', 'src/middleware/', ' index ', 'top'),
    ('astro', 'src/pages/', NULL, 'all'),
    ('cypress', 'cypress/e2e/', NULL, 'all'),
    ('cypress', 'cypress/integration/', NULL, 'all'),
    ('cypress', 'cypress/plugins/', ' index ', 'top'),
    ('cypress', 'cypress/support/', ' component e2e index ', 'top'),
    ('docusaurus', 'src/pages/', NULL, 'all'),
    ('docusaurus', 'src/theme/', NULL, 'all'),
    ('expo', '', ' App index ', 'top'),
    ('expo-router', 'app/', NULL, 'all'),
    ('expo-router', 'src/app/', NULL, 'all'),
    ('fresh', '', ' client dev main ', 'top'),
    ('fresh', 'islands/', NULL, 'all'),
    ('fresh', 'routes/', NULL, 'all'),
    ('gatsby', '', ' gatsby-browser gatsby-config gatsby-node gatsby-ssr ', 'top'),
    ('gatsby', 'src/api/', NULL, 'all'),
    ('gatsby', 'src/pages/', NULL, 'all'),
    ('kit', 'src/', ' env hooks instrumentation params service-worker ', 'top'),
    ('kit', 'src/params/', NULL, 'all'),
    ('kit', 'src/service-worker/', ' index ', 'top'),
    ('next', 'app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image ', 'all'),
    ('next', 'pages/', NULL, 'all'),
    ('next', 'src/app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image ', 'all'),
    ('next', 'src/pages/', NULL, 'all'),
    ('nitro', 'server/api/', NULL, 'all'),
    ('nitro', 'server/middleware/', NULL, 'all'),
    ('nitro', 'server/modules/', NULL, 'all'),
    ('nitro', 'server/plugins/', NULL, 'all'),
    ('nitro', 'server/routes/', NULL, 'all'),
    ('nitro', 'server/tasks/', NULL, 'all'),
    ('nitro', 'server/utils/', NULL, 'all'),
    ('nitro-app', 'api/', NULL, 'all'),
    ('nitro-app', 'middleware/', NULL, 'all'),
    ('nitro-app', 'plugins/', NULL, 'all'),
    ('nitro-app', 'routes/', NULL, 'all'),
    ('nitro-app', 'tasks/', NULL, 'all'),
    ('nuxt', '', ' app error ', 'top'),
    ('nuxt', 'app/', ' app error router ', 'top'),
    ('nuxt', 'app/layouts/', NULL, 'all'),
    ('nuxt', 'app/middleware/', NULL, 'index'),
    ('nuxt', 'app/pages/', NULL, 'all'),
    ('nuxt', 'app/plugins/', NULL, 'index'),
    ('nuxt', 'layouts/', NULL, 'all'),
    ('nuxt', 'middleware/', NULL, 'index'),
    ('nuxt', 'modules/', NULL, 'index'),
    ('nuxt', 'pages/', NULL, 'all'),
    ('nuxt', 'plugins/', NULL, 'index'),
    ('qwik', 'src/', ' entry root ', 'top'),
    ('qwik', 'src/routes/', NULL, 'all'),
    ('remix', 'app/', ' entry root routes ', 'top'),
    ('remix', 'app/routes/', NULL, 'all'),
    ('solid-start', 'src/', ' app entry-client entry-server ', 'top'),
    ('solid-start', 'src/routes/', NULL, 'all'),
    ('tanstack-router', 'src/routes/', NULL, 'all'),
    ('tanstack-start', 'app/', ' client router server ssr start ', 'top'),
    ('tanstack-start', 'app/routes/', NULL, 'all'),
    ('tanstack-start', 'src/', ' client router server ssr start ', 'top'),
    ('tanstack-start', 'src/routes/', NULL, 'all')
),
code_files AS MATERIALIZED (
  SELECT
    path,
    dir,
    substr(path, length(dir) + 1) AS name
  FROM (
    SELECT path, rtrim(path, replace(path, '/', '')) AS dir
    FROM files
    WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  )
),
package_folders AS MATERIALIZED (
  SELECT rtrim(path, replace(path, '/', '')) AS dir
  FROM files
  WHERE '/' || path GLOB '*/package.json' OR '/' || path GLOB '*/deno.json'
    OR '/' || path GLOB '*/deno.jsonc'
),
next_apps AS MATERIALIZED (
  SELECT DISTINCT COALESCE(
    (
      SELECT m.dir
      FROM package_folders m
      WHERE substr(i.file_path, 1, length(m.dir)) = m.dir
      ORDER BY length(m.dir) DESC
      LIMIT 1
    ),
    ''
  ) AS dir
  FROM (
    SELECT file_path FROM imports WHERE source = 'next'
    UNION
    SELECT file_path FROM imports WHERE source GLOB 'next/*'
  ) i
),
framework_roots AS MATERIALIZED (
  SELECT a.dir || ff.folder AS folder, ff.stems, ff.below
  FROM (
    SELECT s.framework, c.dir
    FROM code_files c
    JOIN framework_signs s ON c.name GLOB s.config
    WHERE c.name GLOB '*[.-]config.*'
    UNION
    SELECT s.framework, rtrim(d.declared_in, replace(d.declared_in, '/', ''))
    FROM framework_signs s
    JOIN declared_packages d ON d.package = s.package
    UNION
    SELECT 'next', dir FROM next_apps
  ) a
  JOIN framework_folders ff ON ff.framework = a.framework
),
built_in(path) AS (
  SELECT path
  FROM code_files
  WHERE name IN (
      '+page.ts', '+page.js', '+page.server.ts', '+page.server.js',
      '+layout.ts', '+layout.js', '+layout.server.ts', '+layout.server.js',
      '+server.ts', '+server.js', '+error.ts', '+error.js'
    )
    OR (
      (dir GLOB 'app/*' OR dir GLOB '*/app/*')
      AND name IN (
        'page.tsx', 'page.ts', 'page.jsx', 'page.js',
        'layout.tsx', 'layout.ts', 'layout.jsx', 'layout.js',
        'route.tsx', 'route.ts', 'route.jsx', 'route.js'
      )
    )
  UNION ALL
  SELECT f.path
  FROM framework_roots fr
  -- The paths in a folder sort between "folder/" and "folder0".
  CROSS JOIN files p
    ON p.path > fr.folder AND p.path < rtrim(fr.folder, '/') || '0'
  CROSS JOIN code_files f ON f.path = p.path
  WHERE fr.below = 'all'
    AND (fr.stems IS NULL OR instr(fr.stems, ' ' || substr(f.name, 1, instr(f.name, '.') - 1) || ' ') > 0)
  UNION ALL
  SELECT f.path
  FROM framework_roots fr
  CROSS JOIN code_files f ON f.dir = fr.folder
  WHERE fr.below <> 'all'
    AND (fr.stems IS NULL OR instr(fr.stems, ' ' || substr(f.name, 1, instr(f.name, '.') - 1) || ' ') > 0)
  UNION ALL
  SELECT f.path
  FROM framework_roots fr
  CROSS JOIN files p
    ON p.path > fr.folder AND p.path < rtrim(fr.folder, '/') || '0'
  CROSS JOIN code_files f ON f.path = p.path
  WHERE fr.below = 'index' AND f.name GLOB 'index.*'
  UNION ALL
  -- Next.js runs these from the root of an app, or from its src folder.
  SELECT path FROM code_files
  WHERE (
      substr(name, 1, instr(name, '.') - 1) IN ('instrumentation', 'instrumentation-client', 'mdx-components')
      OR name IN ('middleware.ts', 'middleware.js', 'proxy.ts', 'proxy.js')
    )
    AND CASE
        WHEN dir = 'src/' OR dir GLOB '*/src/' THEN substr(dir, 1, length(dir) - 4)
        ELSE dir
      END IN (
        SELECT dir FROM code_files WHERE name GLOB 'next.config.*'
        UNION
        SELECT dir FROM next_apps
      )
  UNION ALL
  -- Storybook reads every export of these.
  SELECT path FROM code_files WHERE name GLOB '*.stories.*' AND name NOT GLOB '*.stories.*.*'
  UNION ALL
  -- Tools look for their config where they start: beside a manifest.
  SELECT path FROM code_files
  WHERE name GLOB '*.config.*'
    AND (
      dir = '' OR dir IN (SELECT dir FROM package_folders)
      OR NOT EXISTS (SELECT 1 FROM package_folders)
    )
  UNION ALL
  -- Tools find these by their names.
  SELECT path FROM code_files
  WHERE name GLOB '.*' OR '/' || dir GLOB '*/.storybook/'
    OR name GLOB '[gG]ulpfile.*' OR name GLOB '[gG]runtfile.*'
    OR name GLOB 'vitest.workspace.*' OR name GLOB '*.bench.*'
    -- A test tool with several projects reads the config of each.
    OR name GLOB 'vitest.config.*' OR name GLOB 'jest.config.*' OR name GLOB 'playwright.config.*'
    OR name GLOB '*.cy.*' OR '/' || dir GLOB '*/.vitepress/*'
    OR '/' || dir GLOB '*/netlify/functions/*' OR '/' || dir GLOB '*/netlify/edge-functions/*'
    OR '/' || dir GLOB '*/supabase/functions/*'
    -- These tools look for the config nearest to each file that they check.
    OR name GLOB 'eslint.config.*' OR name GLOB 'oxlint.config.*' OR name GLOB 'prettier.config.*'
    OR name GLOB 'stylelint.config.*' OR name GLOB 'lint-staged.config.*'
    OR ('/' || dir GLOB '*/__checks__/*' AND name GLOB '*.check.*')
    -- Jest and Vitest load these in place of a module.
    OR '/' || dir GLOB '*/__mocks__/*'
  UNION ALL
  SELECT c.path
  FROM (
    SELECT rtrim(path, replace(path, '/', '')) || 'api/' AS folder FROM files WHERE '/' || path GLOB '*/vercel.json'
    UNION
    SELECT rtrim(path, replace(path, '/', '')) || 'functions/' FROM files WHERE '/' || path GLOB '*/wrangler.*'
  ) h
  CROSS JOIN code_files c ON substr(c.path, 1, length(h.folder)) = h.folder
  UNION ALL
  SELECT c.path
  FROM declared_packages n
  JOIN code_files c
    ON substr(c.dir, 1, length(rtrim(n.declared_in, replace(n.declared_in, '/', '')))) = rtrim(n.declared_in, replace(n.declared_in, '/', ''))
  WHERE n.package = 'nextra' AND c.name GLOB '_meta.*'
  UNION ALL
  -- What a person, a build, a server, pytest or Django starts in Python.
  SELECT path
  FROM (
    SELECT path, rtrim(path, replace(path, '/', '')) AS dir
    FROM other_language_files WHERE language = 'python'
  ) p
  WHERE substr(path, length(dir) + 1) IN (
      'manage.py', 'setup.py', 'conftest.py', '__main__.py', 'wsgi.py', 'asgi.py',
      'noxfile.py', 'fabfile.py', 'gunicorn.conf.py'
    )
    OR substr(path, length(dir) + 1) NOT GLOB '*.py*'
    OR '/' || path GLOB '*/management/commands/*' OR '/' || path GLOB '*/migrations/*'
    OR '/' || path GLOB '*/templatetags/*' OR '/' || path GLOB '*/docs/conf.py'
    OR '/' || path GLOB '*/docs/source/conf.py' OR '/' || path GLOB '*/alembic/*'
    OR (
      substr(path, length(dir) + 1) IN ('models.py', 'admin.py', 'apps.py')
      AND EXISTS (SELECT 1 FROM files f WHERE f.path IN (dir || 'apps.py', dir || 'migrations/__init__.py'))
    )
  UNION ALL
  SELECT file_path FROM runtime_markers WHERE kind = 'main'
)
    SELECT path, MIN(rule) AS rule
    FROM (
      SELECT path, 'built-in' AS rule FROM built_in
      UNION ALL
      SELECT f.path, 'setting'
      FROM entry_file_globs g
      JOIN files f ON f.path GLOB g.glob
    )
    GROUP BY path;

    CREATE VIEW IF NOT EXISTS test_files AS
    SELECT f.path
    FROM files f
    WHERE ${TEST_PATH_GLOBS.map((glob) => `'/' || f.path GLOB '${glob}'`).join("\n      OR ")}
      OR EXISTS (SELECT 1 FROM test_suites ts WHERE ts.file_path = f.path);

    -- What a test reads as a file. In Python that is also each file in a folder of tests
    -- that no test gets to by an import.
    CREATE VIEW IF NOT EXISTS test_data_files AS
    WITH RECURSIVE data(path) AS (
      SELECT path FROM files
      WHERE '/' || path GLOB '*/fixtures/*' OR '/' || path GLOB '*/__fixtures__/*'
        OR '/' || path GLOB '*/__testfixtures__/*' OR '/' || path GLOB '*/test[-_]fixtures/*'
        OR '/' || path GLOB '*/testdata/*' OR '/' || path GLOB '*/test[-_]data/*'
        OR '/' || path GLOB '*/__testdata__/*' OR '/' || path GLOB '*/__mock__/*'
        OR '/' || path GLOB '*/tests/*data/*' OR '/' || path GLOB '*/test/*data/*'
    ),
    in_tests(path) AS (
      SELECT path FROM files
      WHERE language = 'python' AND language IN ('python','go','rust')
        AND ('/' || path GLOB '*/tests/*' OR '/' || path GLOB '*/test/*')
    ),
    in_use(path) AS (
      SELECT path FROM in_tests t
      WHERE '/' || path GLOB '*/conftest.py' OR '/' || path GLOB '*/test_*.py' OR path GLOB '*_test.py'
        -- A test tool can look for other names, but data looks like tests too.
        OR replace(path, rtrim(path, replace(path, '/', '')), '') GLOB '*test*'
          AND EXISTS (SELECT 1 FROM test_suites s WHERE s.file_path = t.path)
        OR EXISTS (
          SELECT 1 FROM dependencies d
          WHERE d.to_path = t.path AND d.from_path NOT IN (SELECT path FROM in_tests)
        )
      UNION
      SELECT d.to_path FROM in_use u CROSS JOIN dependencies d ON d.from_path = u.path
      UNION
      -- Python runs the package around a module first.
      SELECT rtrim(
          iif(path GLOB '*/__init__.py', substr(path, 1, length(path) - 12), path),
          replace(iif(path GLOB '*/__init__.py', substr(path, 1, length(path) - 12), path), '/', '')
        ) || '__init__.py'
      FROM in_use
    )
    SELECT t.path FROM data t
    WHERE NOT EXISTS (
      SELECT 1 FROM dependencies d
      WHERE d.to_path = t.path AND d.from_path NOT IN (SELECT path FROM data)
    )
    UNION
    SELECT path FROM in_tests
    WHERE path NOT IN (SELECT path FROM in_use);

    -- What they import comes from no package.json.
    CREATE VIEW IF NOT EXISTS other_language_files AS
    SELECT path, language FROM files WHERE language IN ('python','go','rust','java','csharp','php','kotlin','c','cpp','ruby','swift');
    -- Every question asks for them, and most projects have none.
    CREATE INDEX IF NOT EXISTS idx_files_other_language ON files(language, path)
    WHERE language IN ('python','go','rust','java','csharp','php','kotlin','c','cpp','ruby','swift');

    -- Nobody follows their imports and names yet, so what they use is unknown. The
    -- first condition is the one of the index.
    CREATE VIEW IF NOT EXISTS structure_only_files AS
    SELECT path FROM files
    WHERE language IN ('python','go','rust','java','csharp','php','kotlin','c','cpp','ruby','swift') AND language NOT IN ('python','go','rust');

    -- Methods of interfaces that Go itself and well-known packages call. A type fits them
    -- without a word, so nothing in the project may name such a method.
    CREATE VIEW IF NOT EXISTS go_interface_methods(method, interface) AS VALUES
      ('Error', 'error'), ('Is', 'errors.Is'), ('As', 'errors.As'), ('Unwrap', 'errors.Unwrap'),
      ('String', 'fmt.Stringer'), ('GoString', 'fmt.GoStringer'), ('Format', 'fmt.Formatter'),
      ('Scan', 'sql.Scanner'), ('Value', 'driver.Valuer'),
      ('Read', 'io.Reader'), ('Write', 'io.Writer'), ('Close', 'io.Closer'), ('Seek', 'io.Seeker'),
      ('ReadAt', 'io.ReaderAt'), ('WriteAt', 'io.WriterAt'), ('ReadFrom', 'io.ReaderFrom'),
      ('WriteTo', 'io.WriterTo'), ('ReadByte', 'io.ByteReader'), ('UnreadByte', 'io.ByteScanner'),
      ('WriteByte', 'io.ByteWriter'), ('ReadRune', 'io.RuneReader'),
      ('UnreadRune', 'io.RuneScanner'), ('WriteString', 'io.StringWriter'),
      ('Open', 'fs.FS'), ('ReadDir', 'fs.ReadDirFS'), ('ReadFile', 'fs.ReadFileFS'),
      ('Stat', 'fs.File'), ('Name', 'fs.FileInfo'), ('Size', 'fs.FileInfo'),
      ('Mode', 'fs.FileInfo'), ('ModTime', 'fs.FileInfo'), ('IsDir', 'fs.FileInfo'),
      ('Sys', 'fs.FileInfo'), ('Info', 'fs.DirEntry'), ('Type', 'fs.DirEntry'),
      ('Len', 'sort.Interface'), ('Less', 'sort.Interface'), ('Swap', 'sort.Interface'),
      ('Push', 'heap.Interface'), ('Pop', 'heap.Interface'),
      ('MarshalJSON', 'json.Marshaler'), ('UnmarshalJSON', 'json.Unmarshaler'),
      ('MarshalText', 'encoding.TextMarshaler'), ('UnmarshalText', 'encoding.TextUnmarshaler'),
      ('AppendText', 'encoding.TextAppender'), ('AppendBinary', 'encoding.BinaryAppender'),
      ('MarshalBinary', 'encoding.BinaryMarshaler'),
      ('UnmarshalBinary', 'encoding.BinaryUnmarshaler'),
      ('MarshalXML', 'xml.Marshaler'), ('UnmarshalXML', 'xml.Unmarshaler'),
      ('MarshalXMLAttr', 'xml.MarshalerAttr'), ('UnmarshalXMLAttr', 'xml.UnmarshalerAttr'),
      ('MarshalYAML', 'yaml.Marshaler'), ('UnmarshalYAML', 'yaml.Unmarshaler'),
      ('GobEncode', 'gob.GobEncoder'), ('GobDecode', 'gob.GobDecoder'),
      ('ServeHTTP', 'http.Handler'), ('RoundTrip', 'http.RoundTripper'),
      ('Header', 'http.ResponseWriter'), ('WriteHeader', 'http.ResponseWriter'),
      ('Flush', 'http.Flusher'), ('Hijack', 'http.Hijacker'), ('SetCookies', 'http.CookieJar'),
      ('Cookies', 'http.CookieJar'), ('Accept', 'net.Listener'), ('Addr', 'net.Listener'),
      ('LocalAddr', 'net.Conn'), ('RemoteAddr', 'net.Conn'), ('SetDeadline', 'net.Conn'),
      ('SetReadDeadline', 'net.Conn'), ('SetWriteDeadline', 'net.Conn'),
      ('Network', 'net.Addr'), ('Timeout', 'net.Error'), ('Temporary', 'net.Error'),
      ('Set', 'flag.Value'), ('Get', 'flag.Getter'), ('IsBoolFlag', 'flag.Value'),
      ('Lock', 'sync.Locker'), ('Unlock', 'sync.Locker'),
      ('Deadline', 'context.Context'), ('Done', 'context.Context'), ('Err', 'context.Context'),
      ('Enabled', 'slog.Handler'), ('Handle', 'slog.Handler'), ('WithAttrs', 'slog.Handler'),
      ('WithGroup', 'slog.Handler'), ('LogValue', 'slog.LogValuer');

    CREATE VIEW IF NOT EXISTS import_only_files AS
    SELECT path FROM files WHERE language IN (${SCRIPT_PART_KINDS.map((kind) => `'${kind}'`).join()});

    CREATE VIEW IF NOT EXISTS unlinked_files AS
    WITH RECURSIVE linked(path) AS (
      SELECT path FROM framework_entry_files
      UNION
      SELECT path FROM test_files
      UNION
      -- Only code of the project itself can import "./button" of a private package.
      -- The one at the top may stand in a larger repository.
      SELECT file_path FROM package_entries
      WHERE kind = 'export' AND (is_private = 0 OR subpath = '.' OR declared_in NOT GLOB '*/*')
      UNION
      SELECT path FROM import_only_files
      UNION
      -- TypeScript reads declarations, and pages load public files by URL.
      SELECT path FROM files WHERE path GLOB '*.d.*ts' OR '/' || path GLOB '*/public/*'
      UNION
      -- It also reads files that only declare something for everybody.
      SELECT f.path FROM files f
      WHERE f.language IN ('ts', 'tsx', 'mts', 'cts') AND f.has_side_effects = 0
        AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.file_path = f.path)
        AND EXISTS (
          SELECT 1 FROM symbols s
          WHERE s.file_path = f.path AND s.scope_local_id = 0
            AND (
              s.signature GLOB 'declare *' OR s.signature GLOB 'global *'
              OR NOT EXISTS (SELECT 1 FROM imports i WHERE i.file_path = f.path)
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM symbols s
          WHERE s.file_path = f.path AND s.scope_local_id = 0
            AND s.kind NOT IN ('interface', 'type')
            AND s.signature NOT GLOB 'declare *' AND s.signature NOT GLOB 'global *'
            AND NOT (s.kind = 'function' AND s.body_line_count IS NULL)
        )
      UNION
      SELECT d.to_path FROM linked l CROSS JOIN dependencies d ON d.from_path = l.path
      UNION
      -- Python runs the packages around a module first.
      SELECT f.path FROM linked l
      CROSS JOIN files f ON f.path = rtrim(
          iif(l.path GLOB '*/__init__.py', substr(l.path, 1, length(l.path) - 12), l.path),
          replace(iif(l.path GLOB '*/__init__.py', substr(l.path, 1, length(l.path) - 12), l.path), '/', '')
        ) || '__init__.py'
      WHERE l.path GLOB '*.py'
    )
    SELECT path
    FROM files
    WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs', 'python')
      AND path NOT IN (SELECT path FROM linked WHERE path IS NOT NULL);

    -- Things that no code uses, but that something else may use. Empty here: a
    -- query that reads it gets a table with this name, because filling it takes
    -- longer than most queries.
    CREATE VIEW IF NOT EXISTS uncertain_uses AS
    SELECT '' AS file_path, '' AS name, '' AS used, '' AS why, '' AS seen_at WHERE 0;

    -- Files of Python whose unused imports may stay, as the settings of a linter say
    -- it. Filled like \`uncertain_uses\`.
    CREATE VIEW IF NOT EXISTS kept_import_files AS
    SELECT '' AS path, '' AS said_in WHERE 0;

    -- The names in files such as .env.example. Empty here, for the same reason.
    CREATE VIEW IF NOT EXISTS env_file_variables AS
    SELECT '' AS name, '' AS file_path, 0 AS line_start WHERE 0;

    CREATE VIEW IF NOT EXISTS import_only_uses AS
    SELECT s.id AS symbol_id, i.file_path,
      COALESCE(p.imported_line, p.line) AS line_start,
      COALESCE(p.imported_column, p.column_start) AS column_start,
      p.kind = 'namespace' AS is_whole_module
    FROM symbols s
    CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
      AND COALESCE(e.re_export_imported_name, e.name) = s.name
    CROSS JOIN imports i ON i.resolved_path = e.file_path
    CROSS JOIN import_only_files f ON f.path = i.file_path
    CROSS JOIN import_specifiers p ON p.import_id = i.id
      AND (p.imported_name = e.name OR p.kind = 'namespace')
    WHERE s.is_exported = 1 AND s.scope_local_id = 0
    UNION ALL
    SELECT s.id, i.file_path,
      COALESCE(p.imported_line, p.line),
      COALESCE(p.imported_column, p.column_start),
      p.kind = 'namespace'
    FROM symbols s
    CROSS JOIN re_export_chains r ON r.to_file = s.file_path
      AND (r.to_name = s.name OR s.is_default_export = 1 AND r.to_name = 'default')
    CROSS JOIN imports i ON i.resolved_path = r.from_file
    CROSS JOIN import_only_files f ON f.path = i.file_path
    CROSS JOIN import_specifiers p ON p.import_id = i.id
      AND (p.imported_name = r.from_name OR p.kind = 'namespace')
    WHERE s.is_exported = 1 AND s.scope_local_id = 0;
  `);
}

/**
 * A rebuild creates them last, because keeping them up to date row by row
 * takes longer than sorting once.
 */
export function createResolutionIndexes(db: CodemapDatabase) {
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_bindings_resolved ON bindings(resolved_symbol_id);
    CREATE INDEX IF NOT EXISTS idx_calls_callee_symbol ON calls(callee_symbol_id)
      WHERE callee_symbol_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_calls_resolution ON calls(callee_resolution_kind, file_path)
      WHERE callee_resolution_kind IS NOT NULL;
  `);
}

export function createIndexes(db: CodemapDatabase) {
  createBaseIndexes(db);
  createResolutionIndexes(db);
}

export function createBaseIndexes(db: CodemapDatabase) {
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_symbols_name_covering ON symbols(name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility);
    -- Every update reads all of them, and hardly any symbol is one.
    CREATE INDEX IF NOT EXISTS idx_symbols_namespaces ON symbols(scope_local_id, file_path) WHERE kind = 'namespace';
    CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);

    CREATE INDEX IF NOT EXISTS idx_symbols_exported ON symbols(name, kind, file_path, signature)
      WHERE is_exported = 1;
    CREATE INDEX IF NOT EXISTS idx_symbols_visibility ON symbols(visibility, file_path, name, line_start)
      WHERE visibility IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_symbols_body_hash ON symbols(body_hash)
      WHERE body_hash IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_imports_source ON imports(source, file_path);
    CREATE INDEX IF NOT EXISTS idx_imports_resolved ON imports(resolved_path, file_path);
    CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_path);

    CREATE INDEX IF NOT EXISTS idx_exports_name ON exports(name, file_path, kind, is_default);
    CREATE INDEX IF NOT EXISTS idx_exports_position ON exports(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_exports_re_export ON exports(is_re_export, file_path);

    CREATE INDEX IF NOT EXISTS idx_components_file ON components(file_path, name);

    CREATE INDEX IF NOT EXISTS idx_dependencies_to ON dependencies(to_path, from_path);

    CREATE INDEX IF NOT EXISTS idx_markers_kind ON markers(kind, file_path, line_number, content);
    CREATE INDEX IF NOT EXISTS idx_markers_file ON markers(file_path);

    CREATE INDEX IF NOT EXISTS idx_suppressions_lookup ON suppressions(recipe_id, file_path, line_number);
    CREATE INDEX IF NOT EXISTS idx_suppressions_file ON suppressions(file_path);

    CREATE INDEX IF NOT EXISTS idx_css_variables_file ON css_variables(file_path);
    CREATE INDEX IF NOT EXISTS idx_css_classes_file ON css_classes(file_path);

    CREATE INDEX IF NOT EXISTS idx_type_members_file ON type_members(file_path);

    CREATE INDEX IF NOT EXISTS idx_type_heritage_child ON type_heritage(child_file_path, child_name, relation);
    CREATE INDEX IF NOT EXISTS idx_type_heritage_base ON type_heritage(base_simple_name, base_file_path);
    CREATE INDEX IF NOT EXISTS idx_type_heritage_base_symbol ON type_heritage(base_symbol_id);

    CREATE INDEX IF NOT EXISTS idx_scopes_kind ON scopes(kind, file_path);

    CREATE INDEX IF NOT EXISTS idx_references_name ON "references"(name, file_path);
    CREATE INDEX IF NOT EXISTS idx_references_file ON "references"(file_path, line_start);


    CREATE INDEX IF NOT EXISTS idx_dynamic_imports_file ON dynamic_imports(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_dynamic_imports_resolved ON dynamic_imports(resolved_path, file_path)
      WHERE resolved_path IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_file_loads_file ON file_loads(file_path);
    CREATE INDEX IF NOT EXISTS idx_file_loads_kind ON file_loads(kind);

    CREATE INDEX IF NOT EXISTS idx_jsx_elements_name ON jsx_elements(component_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_jsx_elements_file ON jsx_elements(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_jsx_attrs_name ON jsx_attributes(name);
    CREATE INDEX IF NOT EXISTS idx_jsx_attrs_element ON jsx_attributes(element_id);

    CREATE INDEX IF NOT EXISTS idx_async_calls_file ON async_calls(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_async_calls_loop ON async_calls(in_loop) WHERE in_loop = 1;


    CREATE INDEX IF NOT EXISTS idx_try_catch_file ON try_catch(file_path, try_line_start);

    CREATE INDEX IF NOT EXISTS idx_decorators_name ON decorators(name, file_path);
    CREATE INDEX IF NOT EXISTS idx_decorators_target ON decorators(target_symbol_id);


    CREATE INDEX IF NOT EXISTS idx_re_export_chains_to ON re_export_chains(to_file, to_name);

    CREATE INDEX IF NOT EXISTS idx_function_params_owner ON function_params(file_path, owner_name);

    CREATE INDEX IF NOT EXISTS idx_runtime_markers_kind ON runtime_markers(kind);
    CREATE INDEX IF NOT EXISTS idx_runtime_markers_file ON runtime_markers(file_path);

    CREATE INDEX IF NOT EXISTS idx_test_suites_file ON test_suites(file_path);
    CREATE INDEX IF NOT EXISTS idx_test_suites_parent ON test_suites(parent_suite_id);

    CREATE INDEX IF NOT EXISTS idx_import_specifiers_imported ON import_specifiers(imported_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_import_specifiers_file ON import_specifiers(file_path, line);
    CREATE INDEX IF NOT EXISTS idx_import_specifiers_import ON import_specifiers(import_id) WHERE import_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(caller_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls(callee_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_calls_position ON calls(file_path, line_start);


    CREATE INDEX IF NOT EXISTS idx_recipe_recency_last_run ON recipe_recency(last_run_at);
  `);
}

export function schemaNeedsRebuild(db: CodemapDatabase): boolean {
  const hasMeta = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (!hasMeta) return false;

  const version = getMeta(db, "schema_version");
  if (version === undefined) return false;

  return version !== String(SCHEMA_VERSION);
}

const ALWAYS_REBUILT_SCHEMA_VERSION = "0";

const OLD_INDEX_IN_USE_MESSAGE =
  "The index of an older version can't be removed, because another program is reading it. Stop that program, for example an older Codemap server, then run the command again.";

export const OLD_INDEX_MESSAGE =
  "The index is from an older build. Run `codemap --full`.";

export function createSchema(db: CodemapDatabase) {
  if (schemaNeedsRebuild(db)) throw new Error(OLD_INDEX_MESSAGE);

  createTables(db);
  createIndexes(db);
  stampSchemaVersion(db);
}

export function stampSchemaVersion(db: CodemapDatabase): void {
  setMeta(db, "schema_version", String(SCHEMA_VERSION));
}

function dropIndexTables(db: CodemapDatabase) {
  for (const table of REMOVED_TABLE_HINTS.keys())
    db.run(`DROP TABLE IF EXISTS ${table}`);
  db.run(`
    DROP VIEW IF EXISTS unlinked_files;
    DROP VIEW IF EXISTS uncertain_uses;
    DROP VIEW IF EXISTS kept_import_files;
    DROP VIEW IF EXISTS env_file_variables;
    DROP VIEW IF EXISTS framework_entry_files;
    DROP VIEW IF EXISTS test_files;
    DROP VIEW IF EXISTS package_imports;
    DROP TABLE IF EXISTS entry_file_globs;
    DROP TABLE IF EXISTS package_mentions;
    DROP TABLE IF EXISTS declared_packages;
    DROP TABLE IF EXISTS package_entries;
    DROP TABLE IF EXISTS parse_errors;
    DROP TABLE IF EXISTS decorators;
    DROP TABLE IF EXISTS try_catch;
    DROP TABLE IF EXISTS async_calls;
    DROP TABLE IF EXISTS jsx_attributes;
    DROP TABLE IF EXISTS jsx_elements;
    DROP TABLE IF EXISTS module_cycles;
    DROP TABLE IF EXISTS dynamic_imports;
    DROP TABLE IF EXISTS file_loads;
    DROP TABLE IF EXISTS re_export_chains;
    DROP TABLE IF EXISTS function_params;
    DROP TABLE IF EXISTS runtime_markers;
    DROP TABLE IF EXISTS test_suites;
    DROP TABLE IF EXISTS file_metrics;
    DROP TABLE IF EXISTS file_churn;
    DROP TABLE IF EXISTS call_sources;
    DROP TABLE IF EXISTS bindings;
    DROP TABLE IF EXISTS "references";
    DROP TABLE IF EXISTS calls;
    DROP TABLE IF EXISTS suppressions;
    DROP TABLE IF EXISTS scopes;
    DROP TABLE IF EXISTS import_specifiers;
    DROP TABLE IF EXISTS type_members;
    DROP TABLE IF EXISTS type_heritage;
    DROP TABLE IF EXISTS dependencies;
    DROP TABLE IF EXISTS markers;
    DROP TABLE IF EXISTS components;
    DROP TABLE IF EXISTS imports;
    DROP TABLE IF EXISTS exports;
    DROP TABLE IF EXISTS symbols;
    DROP TABLE IF EXISTS css_variables;
    DROP TABLE IF EXISTS css_classes;
    DROP TABLE IF EXISTS css_keyframes;
    DROP TABLE IF EXISTS clone_instances;
    DROP TABLE IF EXISTS clone_groups;
    DROP TABLE IF EXISTS clone_token_streams;
    DROP TABLE IF EXISTS boundary_rules;
    DROP TABLE IF EXISTS banned_import_rules;
    DROP TABLE IF EXISTS banned_call_rules;
    DROP TABLE IF EXISTS files;
  `);
}

export function dropAll(db: CodemapDatabase) {
  dropIndexTables(db);
  db.run("DROP TABLE IF EXISTS meta");
}

/**
 * External: SQLite keeps the text of dropped rows in free pages and in the
 * `-wal` file until both are written anew.
 * https://www.sqlite.org/lang_vacuum.html
 */
export function eraseOldIndex(db: CodemapDatabase) {
  db.run("PRAGMA busy_timeout = 2000");
  // External: with foreign keys on, SQLite deletes row by row before a drop.
  db.run("PRAGMA foreign_keys = OFF");
  db.transaction(() => {
    dropIndexTables(db);
    setMeta(db, "schema_version", ALWAYS_REBUILT_SCHEMA_VERSION);
  })();
  db.run("VACUUM");
  const checkpoint = db
    .query<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)")
    .get();
  if (checkpoint?.busy !== 0) throw new Error(OLD_INDEX_IN_USE_MESSAGE);
}

export function hasIndexedFile(db: CodemapDatabase, path: string): boolean {
  const row = db.query("SELECT 1 FROM files WHERE path = ?").get(path);
  return row !== undefined && row !== null;
}

export function indexedFileLookup(db: CodemapDatabase): {
  has(path: string): boolean;
} {
  const stmt = db.query("SELECT 1 FROM files WHERE path = ?");
  const cache = new Map<string, boolean>();
  return {
    has(path: string): boolean {
      const hit = cache.get(path);
      if (hit !== undefined) return hit;
      const row = stmt.get(path);
      const found = row !== undefined && row !== null;
      cache.set(path, found);
      return found;
    },
  };
}

export function getMeta(db: CodemapDatabase, key: string): string | undefined {
  const row = db
    .query<{ value: string }>("SELECT value FROM meta WHERE key = ?")
    .get(key);
  return row?.value;
}

export function setMeta(db: CodemapDatabase, key: string, value: string) {
  db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
    key,
    value,
  ]);
}

export function deleteMeta(db: CodemapDatabase, key: string) {
  db.run("DELETE FROM meta WHERE key = ?", [key]);
}

export interface BoundaryRuleRow {
  name: string;
  from_glob: string;
  to_glob: string;
  action: "deny" | "allow";
}

export function reconcileBoundaryRules(
  db: CodemapDatabase,
  rules: ReadonlyArray<BoundaryRuleRow>,
) {
  db.run("SAVEPOINT reconcile_boundary_rules");
  try {
    db.run("DELETE FROM boundary_rules");
    for (const rule of rules) {
      db.run(
        "INSERT INTO boundary_rules (name, from_glob, to_glob, action) VALUES (?, ?, ?, ?)",
        [rule.name, rule.from_glob, rule.to_glob, rule.action],
      );
    }
    db.run("RELEASE SAVEPOINT reconcile_boundary_rules");
  } catch (error) {
    db.run("ROLLBACK TO SAVEPOINT reconcile_boundary_rules");
    db.run("RELEASE SAVEPOINT reconcile_boundary_rules");
    throw error;
  }
}

export function reconcileRulePacks(
  db: CodemapDatabase,
  rules: ReadonlyArray<ResolvedRulePack>,
) {
  db.run("SAVEPOINT reconcile_rule_packs");
  try {
    db.run("DELETE FROM banned_import_rules");
    db.run("DELETE FROM banned_call_rules");
    for (const rule of rules) {
      if (rule.kind === "banned-import") {
        db.run(
          "INSERT INTO banned_import_rules (name, from_glob, source_glob, message) VALUES (?, ?, ?, ?)",
          [rule.name, rule.from_glob, rule.source_glob, rule.message],
        );
      } else {
        db.run(
          "INSERT INTO banned_call_rules (name, from_glob, callee_glob, message) VALUES (?, ?, ?, ?)",
          [rule.name, rule.from_glob, rule.callee_glob, rule.message],
        );
      }
    }
    db.run("RELEASE SAVEPOINT reconcile_rule_packs");
  } catch (error) {
    db.run("ROLLBACK TO SAVEPOINT reconcile_rule_packs");
    db.run("RELEASE SAVEPOINT reconcile_rule_packs");
    throw error;
  }
}

export function reconcileEntryFileGlobs(
  db: CodemapDatabase,
  globs: readonly string[],
) {
  db.transaction(() => {
    db.run("DELETE FROM entry_file_globs");
    for (const glob of globs) {
      db.run("INSERT OR IGNORE INTO entry_file_globs (glob) VALUES (?)", [
        glob,
      ]);
    }
  })();
}

export function deleteFileData(db: CodemapDatabase, filePath: string) {
  db.run("DELETE FROM files WHERE path = ?", [filePath]);
}

const WHOLE_PROJECT_TABLES = [
  "re_export_chains",
  "module_cycles",
  "package_entries",
  "declared_packages",
];

const knownClearStatements = new WeakMap<CodemapDatabase, string[]>();

function clearStatements(db: CodemapDatabase): string[] {
  let statements = knownClearStatements.get(db);
  if (statements === undefined) {
    const kept = ["symbols", ...WHOLE_PROJECT_TABLES];
    statements = db
      .query<{ name: string; column: string }>(
        `SELECT DISTINCT t.name, k."from" AS "column"
         FROM sqlite_master t, pragma_foreign_key_list(t.name) k
         WHERE t.type = 'table' AND k."table" = 'files' AND k.on_delete = 'CASCADE'`,
      )
      .all()
      .filter(({ name }) => !kept.includes(name))
      .map(({ name, column }) => `DELETE FROM "${name}" WHERE "${column}" = ?`);
    knownClearStatements.set(db, statements);
  }
  return statements;
}

export function clearFileData(
  db: CodemapDatabase,
  filePath: string,
  keptSymbols: readonly number[],
): void {
  for (const sql of clearStatements(db)) db.run(sql, [filePath]);
  const kept = JSON.stringify(keptSymbols);
  db.run(
    `DELETE FROM symbols WHERE file_path = ?
       AND id NOT IN (SELECT value FROM json_each(?))`,
    [filePath, kept],
  );
}

export interface FileRow {
  path: string;
  content_hash: string;
  size: number;
  line_count: number;
  language: string;
  last_modified: number;
  indexed_at: number;
  is_barrel?: number;
  has_side_effects?: number;
}

export interface ParseErrorRow {
  file_path: string;
  line: number;
  column: number;
  message: string;
}

export function insertParseErrors(db: CodemapDatabase, rows: ParseErrorRow[]) {
  for (const row of rows) {
    db.run(
      "INSERT INTO parse_errors (file_path, line, column, message) VALUES (?, ?, ?, ?)",
      [row.file_path, row.line, row.column, row.message],
    );
  }
}

export function countParseErrorFiles(db: CodemapDatabase): number {
  const present = db
    .query<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'parse_errors'",
    )
    .get();
  if (!present) return 0;
  return db
    .query<{ count: number }>(
      "SELECT COUNT(DISTINCT file_path) AS count FROM parse_errors",
    )
    .get()!.count;
}

const FILE_COLUMNS =
  "content_hash, size, line_count, language, last_modified, indexed_at, is_barrel, has_side_effects";

const overwrite = (columns: string): string =>
  columns
    .split(", ")
    .map((column) => `${column} = excluded.${column}`)
    .join(", ");

export function insertFile(
  db: CodemapDatabase,
  file: FileRow,
  isReplaced = false,
) {
  db.run(
    `INSERT INTO files (path, ${FILE_COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)${
       isReplaced
         ? ` ON CONFLICT(path) DO UPDATE SET ${overwrite(FILE_COLUMNS)}`
         : ""
     }`,
    [
      file.path,
      file.content_hash,
      file.size,
      file.line_count,
      file.language,
      file.last_modified,
      file.indexed_at,
      file.is_barrel ?? 0,
      file.has_side_effects ?? 0,
    ],
  );
}

export interface SymbolRow {
  file_path: string;
  name: string;
  kind: string;
  line_start: number;
  line_end: number;
  signature: string;
  is_exported: number;
  is_default_export: number;
  members: string | null;
  doc_comment: string | null;
  value: string | null;
  parent_name: string | null;
  visibility: string | null;
  complexity?: number | null;
  cognitive_complexity?: number | null;
  name_line?: number;
  name_column_start?: number;
  name_column_end?: number;
  scope_local_id?: number;
  class_scope_id?: number | null;
  value_type?: ValueType | null | undefined;
  object_path?: string | undefined;
  body_line_count?: number | null;
  param_count?: number | null;
  nesting_depth?: number | null;
  return_type?: string | null;
  is_async?: number;
  is_generator?: number;
  body_hash?: string | null;
}

// External: the default limit since SQLite 3.32, https://www.sqlite.org/limits.html#max_variable_number
const SQLITE_MAX_VARS = 32766;
const MAX_ROWS_PER_BATCH = 5000;

const placeholderCache = new Map<string, Map<number, string>>();

function getPlaceholders(one: string, count: number): string {
  let perOne = placeholderCache.get(one);
  if (perOne === undefined) {
    perOne = new Map();
    placeholderCache.set(one, perOne);
  }
  let s = perOne.get(count);
  if (s === undefined) {
    s = Array(count).fill(one).join(",");
    perOne.set(count, s);
  }
  return s;
}

const batchSizeCache = new Map<string, number>();

function batchSizeForTuple(one: string): number {
  let n = batchSizeCache.get(one);
  if (n !== undefined) return n;
  const columns = one.split("?").length - 1;
  n = Math.min(MAX_ROWS_PER_BATCH, Math.floor(SQLITE_MAX_VARS / columns));
  batchSizeCache.set(one, n);
  return n;
}

function statementRows(rows: number): number {
  return rows <= 64 ? rows : 2 ** Math.floor(Math.log2(rows));
}

function batchInsert<T>(
  db: CodemapDatabase,
  items: readonly T[],
  sqlPrefix: string,
  one: string,
  extract: (item: T, out: BindValues) => void,
  sqlSuffix = "",
) {
  batchInsertRows(
    db,
    items.length,
    sqlPrefix,
    one,
    (index, out) => extract(items[index]!, out),
    sqlSuffix,
  );
}

function batchInsertRows(
  db: CodemapDatabase,
  count: number,
  sqlPrefix: string,
  one: string,
  extract: (index: number, out: BindValues) => void,
  sqlSuffix = "",
) {
  const batchSize = batchSizeForTuple(one);
  let batchLen = 0;
  for (let i = 0; i < count; i += batchLen) {
    batchLen = Math.min(batchSize, statementRows(count - i));
    const end = i + batchLen;
    const placeholders = getPlaceholders(one, batchLen);
    const values: BindValues = [];
    for (let j = i; j < end; j++) {
      extract(j, values);
    }
    db.run(`${sqlPrefix} VALUES ${placeholders}${sqlSuffix}`, values);
  }
}

export interface PackageMention {
  package: string;
  line: number | null;
  word: string;
  isPossible: boolean;
}

export function insertPackageMentions(
  db: CodemapDatabase,
  filePath: string,
  mentions: readonly PackageMention[],
): void {
  batchInsert(
    db,
    mentions,
    "INSERT INTO package_mentions (file_path, package, line_number, word, is_possible)",
    "(?,?,?,?,?)",
    (mention, out) =>
      out.push(
        filePath,
        mention.package,
        mention.line,
        mention.word,
        mention.isPossible ? 1 : 0,
      ),
  );
}

function insertPackedRows(
  db: CodemapDatabase,
  filePath: string,
  { width, values }: PackedRows,
  sqlPrefix: string,
  one: string,
  completeRow: (out: BindValues) => void = () => {},
): void {
  if (values.length === 0) return;
  batchInsertRows(db, values.length / width, sqlPrefix, one, (index, out) => {
    out.push(filePath);
    const start = index * width;
    for (let at = start; at < start + width; at++) out.push(values[at]!);
    completeRow(out);
  });
}

export function maxSymbolId(db: CodemapDatabase): number {
  return db
    .query<{ m: number }>("SELECT COALESCE(MAX(id), 0) AS m FROM symbols")
    .get()!.m;
}

export function firstSymbolIdAfter(
  db: CodemapDatabase,
  floor: number,
): number | undefined {
  return (
    db
      .query<{ id: number | null }>(
        "SELECT MIN(id) AS id FROM symbols WHERE id > ?",
      )
      .get(floor)?.id ?? undefined
  );
}

const SYMBOL_COLUMNS =
  "file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, members, doc_comment, value, parent_name, visibility, complexity, cognitive_complexity, name_line, name_column_start, name_column_end, scope_local_id, body_line_count, param_count, nesting_depth, return_type, is_async, is_generator, body_hash, class_scope_id, value_type, object_path";

const SYMBOL_VALUES = SYMBOL_COLUMNS.split(", ")
  .map(() => "?")
  .join(",");

function pushSymbol(s: SymbolRow, v: BindValues): void {
  v.push(
    s.file_path,
    s.name,
    s.kind,
    s.line_start,
    s.line_end,
    s.signature,
    s.is_exported,
    s.is_default_export,
    s.members,
    s.doc_comment,
    s.value,
    s.parent_name,
    s.visibility,
    s.complexity ?? null,
    s.cognitive_complexity ?? null,
    s.name_line ?? s.line_start,
    s.name_column_start ?? 0,
    s.name_column_end ?? 0,
    s.scope_local_id ?? 0,
    s.body_line_count ?? null,
    s.param_count ?? null,
    s.nesting_depth ?? null,
    s.return_type ?? null,
    s.is_async ?? 0,
    s.is_generator ?? 0,
    s.body_hash ?? null,
    s.class_scope_id ?? null,
    s.value_type == null ? null : JSON.stringify(s.value_type),
    s.object_path ?? null,
  );
}

export function insertSymbols(db: CodemapDatabase, symbols: SymbolRow[]) {
  batchInsert(
    db,
    symbols,
    `INSERT INTO symbols (${SYMBOL_COLUMNS})`,
    `(${SYMBOL_VALUES})`,
    pushSymbol,
  );
}

export function replaceSymbols(
  db: CodemapDatabase,
  symbols: SymbolRow[],
  keptIds: readonly (number | undefined)[],
): number[] {
  let lastId =
    db
      .query<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'symbols'",
      )
      .get()?.seq ?? 0;
  const rows = symbols.map((symbol, index) => ({
    symbol,
    id: keptIds[index] ?? ++lastId,
  }));
  batchInsert(
    db,
    rows,
    `INSERT INTO symbols (id, ${SYMBOL_COLUMNS})`,
    `(?,${SYMBOL_VALUES})`,
    ({ id, symbol }, v) => {
      v.push(id);
      pushSymbol(symbol, v);
    },
    ` ON CONFLICT(id) DO UPDATE SET ${overwrite(SYMBOL_COLUMNS)}`,
  );
  return rows.map(({ id }) => id);
}

export type ImportKind = "import" | "require";

export interface ImportRow {
  file_path: string;
  source: string;
  kind?: ImportKind;
  resolved_path: string | null;
  specifiers: string;
  is_type_only: number;
  line_number: number;
  line_end?: number | null;
}

export function insertImports(db: CodemapDatabase, imports: ImportRow[]) {
  batchInsert(
    db,
    imports,
    "INSERT INTO imports (file_path, source, resolved_path, specifiers, is_type_only, line_number, kind, line_end)",
    "(?,?,?,?,?,?,?,?)",
    (imp, v) =>
      v.push(
        imp.file_path,
        imp.source,
        imp.resolved_path,
        imp.specifiers,
        imp.is_type_only,
        imp.line_number,
        imp.kind ?? "import",
        imp.line_end ?? null,
      ),
  );
}

export interface ExportRow {
  file_path: string;
  name: string;
  kind: string;
  is_default: number;
  re_export_source: string | null;
  re_export_resolved_path?: string | null;
  re_export_imported_name?: string | null;
  line_start: number;
  line_end: number;
  column_start: number;
  column_end: number;
  local_line?: number | null;
  local_column?: number | null;
  is_re_export: number;
  statement_line_start?: number | null;
  is_type_only?: number;
}

export function insertExports(db: CodemapDatabase, exports: ExportRow[]) {
  batchInsert(
    db,
    exports,
    "INSERT INTO exports (file_path, name, kind, is_default, re_export_source, re_export_resolved_path, re_export_imported_name, line_start, line_end, column_start, column_end, local_line, local_column, is_re_export, statement_line_start, is_type_only)",
    "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (e, v) =>
      v.push(
        e.file_path,
        e.name,
        e.kind,
        e.is_default,
        e.re_export_source,
        e.re_export_resolved_path ?? null,
        e.re_export_imported_name ?? null,
        e.line_start,
        e.line_end,
        e.column_start,
        e.column_end,
        e.local_line ?? null,
        e.local_column ?? null,
        e.is_re_export,
        e.statement_line_start ?? null,
        e.is_type_only ?? 0,
      ),
  );
}

export interface ComponentRow {
  file_path: string;
  name: string;
  props_type: string | null;
  hooks_used: string;
  is_default_export: number;
}

export function insertComponents(
  db: CodemapDatabase,
  components: ComponentRow[],
) {
  batchInsert(
    db,
    components,
    "INSERT INTO components (file_path, name, props_type, hooks_used, is_default_export)",
    "(?,?,?,?,?)",
    (c, v) =>
      v.push(
        c.file_path,
        c.name,
        c.props_type,
        c.hooks_used,
        c.is_default_export,
      ),
  );
}

export interface DependencyRow {
  from_path: string;
  to_path: string;
  kind?: "static" | "dynamic";
}

export function insertDependencies(db: CodemapDatabase, deps: DependencyRow[]) {
  batchInsert(
    db,
    deps,
    "INSERT OR IGNORE INTO dependencies (from_path, to_path, kind)",
    "(?,?,?)",
    (d, v) => v.push(d.from_path, d.to_path, d.kind ?? "static"),
  );
}

export interface MarkerRow {
  file_path: string;
  line_number: number;
  kind: string;
  content: string;
  column_start?: number;
  column_end?: number;
}

export function insertMarkers(db: CodemapDatabase, markers: MarkerRow[]) {
  batchInsert(
    db,
    markers,
    "INSERT INTO markers (file_path, line_number, kind, content, column_start, column_end)",
    "(?,?,?,?,?,?)",
    (m, v) =>
      v.push(
        m.file_path,
        m.line_number,
        m.kind,
        m.content,
        m.column_start ?? 0,
        m.column_end ?? 0,
      ),
  );
}

export interface SuppressionRow {
  file_path: string;
  line_number: number;
  recipe_id: string;
}

export function insertSuppressions(
  db: CodemapDatabase,
  suppressions: SuppressionRow[],
) {
  batchInsert(
    db,
    suppressions,
    "INSERT INTO suppressions (file_path, line_number, recipe_id)",
    "(?,?,?)",
    (s, v) => v.push(s.file_path, s.line_number, s.recipe_id),
  );
}

export interface CssVariableRow {
  file_path: string;
  name: string;
  value: string | null;
  scope: string;
  line_number: number;
}

export function insertCssVariables(
  db: CodemapDatabase,
  variables: CssVariableRow[],
) {
  batchInsert(
    db,
    variables,
    "INSERT INTO css_variables (file_path, name, value, scope, line_number)",
    "(?,?,?,?,?)",
    (cv, v) =>
      v.push(cv.file_path, cv.name, cv.value, cv.scope, cv.line_number),
  );
}

export interface CssClassRow {
  file_path: string;
  name: string;
  is_module: number;
  line_number: number;
}

export function insertCssClasses(db: CodemapDatabase, classes: CssClassRow[]) {
  batchInsert(
    db,
    classes,
    "INSERT INTO css_classes (file_path, name, is_module, line_number)",
    "(?,?,?,?)",
    (c, v) => v.push(c.file_path, c.name, c.is_module, c.line_number),
  );
}

export interface CssKeyframeRow {
  file_path: string;
  name: string;
  line_number: number;
}

export function insertCssKeyframes(
  db: CodemapDatabase,
  keyframes: CssKeyframeRow[],
) {
  batchInsert(
    db,
    keyframes,
    "INSERT INTO css_keyframes (file_path, name, line_number)",
    "(?,?,?)",
    (k, v) => v.push(k.file_path, k.name, k.line_number),
  );
}

export interface CloneGroupRow {
  id: number;
  mode: string;
  token_length: number;
  instance_count: number;
}

export interface CloneInstanceRow {
  group_id: number;
  file_path: string;
  line_start: number;
  line_end: number;
  token_start: number;
  token_length: number;
}

export interface CachedCloneTokenStream {
  file_path: string;
  tokens: string[];
  lines: number[];
}

export function insertCloneGroups(
  db: CodemapDatabase,
  groups: CloneGroupRow[],
) {
  batchInsert(
    db,
    groups,
    "INSERT INTO clone_groups (id, mode, token_length, instance_count)",
    "(?,?,?,?)",
    (g, v) => v.push(g.id, g.mode, g.token_length, g.instance_count),
  );
}

export function insertCloneInstances(
  db: CodemapDatabase,
  instances: CloneInstanceRow[],
) {
  batchInsert(
    db,
    instances,
    "INSERT INTO clone_instances (group_id, file_path, line_start, line_end, token_start, token_length)",
    "(?,?,?,?,?,?)",
    (i, v) =>
      v.push(
        i.group_id,
        i.file_path,
        i.line_start,
        i.line_end,
        i.token_start,
        i.token_length,
      ),
  );
}

export function deleteCloneDetection(db: CodemapDatabase) {
  db.run("DELETE FROM clone_instances");
  db.run("DELETE FROM clone_groups");
}

export function upsertCloneTokenStream(
  db: CodemapDatabase,
  contentHash: string,
  mode: string,
  tokens: readonly string[],
  lines: readonly number[],
) {
  db.run(
    `INSERT INTO clone_token_streams (content_hash, mode, token_count, tokens, lines)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(content_hash, mode) DO UPDATE SET
       token_count = excluded.token_count,
       tokens = excluded.tokens,
       lines = excluded.lines`,
    [
      contentHash,
      mode,
      tokens.length,
      JSON.stringify(tokens),
      JSON.stringify(lines),
    ],
  );
}

export function readCloneTokenStreams(
  db: CodemapDatabase,
  mode: string,
): CachedCloneTokenStream[] {
  return db
    .query<{ file_path: string; tokens: string; lines: string }>(
      `SELECT f.path AS file_path, s.tokens AS tokens, s.lines AS lines
       FROM clone_token_streams s
       JOIN files f ON f.content_hash = s.content_hash
       WHERE s.mode = ?
       ORDER BY f.path`,
    )
    .all(mode)
    .map((row) => ({
      file_path: row.file_path,
      tokens: JSON.parse(row.tokens) as string[],
      lines: JSON.parse(row.lines) as number[],
    }));
}

export function pruneCloneTokenStreams(db: CodemapDatabase) {
  db.run(
    `DELETE FROM clone_token_streams
     WHERE content_hash NOT IN (SELECT content_hash FROM files)`,
  );
}

export interface CallRow {
  file_path: string;
  caller_name: string;
  caller_scope: string;
  callee_name: string;
  line_start: number;
  column_start: number;
  column_end: number;
  args_count?: number | null;
  is_method_call?: number;
  is_constructor_call?: number;
  is_optional_chain?: number;
  is_optional_member?: number;
  provenance?: "ast" | "creates" | null;
  caller_symbol_index?: number;
  this_class?: { scopeId: number; isStatic: boolean } | undefined;
  scope_local_id?: number;
  receiver_type?: ValueType | undefined;
}

const INSERT_CALLS =
  "INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end, args_count, is_method_call, is_constructor_call, is_optional_chain, is_optional_member, provenance, this_class_scope_id, this_is_static, scope_local_id, receiver_type, caller_symbol_id)";
const CALL_VALUES = "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";

export function insertCalls(
  db: CodemapDatabase,
  calls: CallRow[],
  symbolIds?: SymbolIds,
) {
  batchInsert(db, calls, INSERT_CALLS, CALL_VALUES, (c, v) => {
    v.push(c.file_path);
    pushCall(c, v);
    setCaller(v, symbolIds);
  });
}

export function insertPackedCalls(
  db: CodemapDatabase,
  filePath: string,
  rows: PackedRows,
  symbolIds?: SymbolIds,
): void {
  insertPackedRows(db, filePath, rows, INSERT_CALLS, CALL_VALUES, (v) =>
    setCaller(v, symbolIds),
  );
}

export function readCallSources(
  db: CodemapDatabase,
  filePaths: readonly string[],
): string[] {
  return db
    .query<{ source_path: string }>(
      `SELECT DISTINCT source_path FROM call_sources
       WHERE file_path IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(filePaths))
    .map((row) => row.source_path);
}

export function filesWithCallsThrough(
  db: CodemapDatabase,
  sourcePaths: readonly string[],
): string[] {
  return db
    .query<{ file_path: string }>(
      `SELECT DISTINCT c.file_path FROM json_each(?) source
       CROSS JOIN call_sources c ON c.source_path = source.value`,
    )
    .all(JSON.stringify(sourcePaths))
    .map((row) => row.file_path);
}

export function replaceCallSources(
  db: CodemapDatabase,
  filePaths: readonly string[] | undefined,
  sources: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  if (filePaths === undefined) db.run("DELETE FROM call_sources");
  else {
    db.run(
      "DELETE FROM call_sources WHERE file_path IN (SELECT value FROM json_each(?))",
      [JSON.stringify(filePaths)],
    );
  }
  const importsOf = db.query<{ resolved_path: string }>(
    "SELECT DISTINCT resolved_path FROM imports WHERE file_path = ? AND resolved_path IS NOT NULL",
  );
  const rows: { source_path: string; file_path: string }[] = [];
  for (const [file_path, sourcePaths] of sources) {
    const known = new Set([
      file_path,
      ...importsOf.all(file_path).map((row) => row.resolved_path),
    ]);
    for (const source_path of sourcePaths) {
      if (!known.has(source_path)) rows.push({ source_path, file_path });
    }
  }
  rows.sort(
    (a, b) =>
      a.source_path.localeCompare(b.source_path) ||
      a.file_path.localeCompare(b.file_path),
  );
  batchInsert(
    db,
    rows,
    "INSERT INTO call_sources (source_path, file_path)",
    "(?,?)",
    (row, v) => v.push(row.source_path, row.file_path),
  );
}

export function updateCallResolutions(
  db: CodemapDatabase,
  calls: readonly {
    id: number;
    callee_symbol_id: number | null;
    callee_resolution_kind: string | null;
    receiver_symbol_id: number | null;
  }[],
) {
  batchInsert(
    db,
    calls,
    "UPDATE calls SET callee_symbol_id = target.column2, callee_resolution_kind = target.column3, receiver_symbol_id = target.column4 FROM (",
    "(?,?,?,?)",
    (c, v) =>
      v.push(
        c.id,
        c.callee_symbol_id,
        c.callee_resolution_kind,
        c.receiver_symbol_id,
      ),
    ") AS target WHERE calls.id = target.column1",
  );
}

export interface DynamicImportRow {
  file_path: string;
  line_start: number;
  column_start: number;
  source_kind: "literal" | "template" | "expression" | "type";
  source_text: string | null;
  resolved_path: string | null;
  in_async_fn: number;
  scope_local_id: number;
  returned_to: string | null;
  type_taken: string | null;
}

export function insertDynamicImports(
  db: CodemapDatabase,
  rows: DynamicImportRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO dynamic_imports (file_path, line_start, column_start, source_kind, source_text, resolved_path, in_async_fn, scope_local_id, returned_to, type_taken)",
    "(?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.line_start,
        r.column_start,
        r.source_kind,
        r.source_text,
        r.resolved_path,
        r.in_async_fn,
        r.scope_local_id,
        r.returned_to,
        r.type_taken,
      ),
  );
}

export interface AsyncCallRow {
  file_path: string;
  caller_scope: string;
  awaited_expression: string;
  awaited_callee_name: string | null;
  line_start: number;
  column_start: number;
  in_loop: number;
  in_try: number;
  scope_local_id: number;
}

export function insertAsyncCalls(db: CodemapDatabase, rows: AsyncCallRow[]) {
  batchInsert(
    db,
    rows,
    "INSERT INTO async_calls (file_path, caller_scope, awaited_expression, awaited_callee_name, line_start, column_start, in_loop, in_try, scope_local_id)",
    "(?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.caller_scope,
        r.awaited_expression,
        r.awaited_callee_name,
        r.line_start,
        r.column_start,
        r.in_loop,
        r.in_try,
        r.scope_local_id,
      ),
  );
}

export interface TryCatchRow {
  file_path: string;
  containing_scope_local_id: number;
  try_line_start: number;
  try_line_end: number;
  has_catch: number;
  catch_param: string | null;
  catch_rethrows: number;
  catch_logs_only: number;
  catch_is_empty: number;
  has_finally: number;
}

export function insertTryCatchRows(db: CodemapDatabase, rows: TryCatchRow[]) {
  batchInsert(
    db,
    rows,
    "INSERT INTO try_catch (file_path, containing_scope_local_id, try_line_start, try_line_end, has_catch, catch_param, catch_rethrows, catch_logs_only, catch_is_empty, has_finally)",
    "(?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.containing_scope_local_id,
        r.try_line_start,
        r.try_line_end,
        r.has_catch,
        r.catch_param,
        r.catch_rethrows,
        r.catch_logs_only,
        r.catch_is_empty,
        r.has_finally,
      ),
  );
}

export interface JsxAttributeRow {
  element_id: number;
  name: string;
  line: number;
  column_start: number;
  column_end: number;
  value_kind: "string" | "expression" | "boolean" | "spread" | "element";
  value_text: string | null;
}

export function insertJsxAttributes(
  db: CodemapDatabase,
  rows: JsxAttributeRow[],
): void {
  batchInsert(
    db,
    rows,
    "INSERT INTO jsx_attributes (element_id, name, line, column_start, column_end, value_kind, value_text)",
    "(?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.element_id,
        r.name,
        r.line,
        r.column_start,
        r.column_end,
        r.value_kind,
        r.value_text,
      ),
  );
}

export interface ScopeRow {
  file_path: string;
  local_id: number;
  kind:
    | "module"
    | "function"
    | "arrow"
    | "class"
    | "method"
    | "interface"
    | "type-alias"
    | "for"
    | "catch"
    | "namespace";
  parent_local_id: number | null;
  line_start: number;
  line_end: number;
  owner_symbol_name: string | null;
}

export interface ReferenceRow {
  file_path: string;
  name: string;
  line_start: number;
  column_start: number;
  column_end: number;
  kind: "value" | "type" | "jsx" | "member";
  scope_local_id: number;
  is_write: number;
  is_optional_member?: number;
  is_shorthand?: number;
  unindexed_scope_local_id?: number | null;
  is_qualifier?: number;
  taken_members?: string;
}

const INSERT_REFERENCES =
  'INSERT INTO "references" (file_path, name, line_start, column_start, column_end, kind, scope_local_id, is_write, is_optional_member, is_shorthand, unindexed_scope_local_id, is_qualifier, taken_members)';
const REFERENCE_VALUES = "(?,?,?,?,?,?,?,?,?,?,?,?,?)";

export function insertReferences(db: CodemapDatabase, rows: ReferenceRow[]) {
  batchInsert(db, rows, INSERT_REFERENCES, REFERENCE_VALUES, (r, v) => {
    v.push(r.file_path);
    pushReference(r, v);
  });
}

export function insertPackedReferences(
  db: CodemapDatabase,
  filePath: string,
  rows: PackedRows,
): void {
  insertPackedRows(db, filePath, rows, INSERT_REFERENCES, REFERENCE_VALUES);
}

export interface BindingRow {
  reference_id: number;
  resolved_symbol_id: number | null;
  resolution_kind:
    | "same-file"
    | "imported"
    | "re-exported"
    | "global"
    | "unresolved";
  is_external: number;
}

export function insertBindings(db: CodemapDatabase, rows: BindingRow[]) {
  batchInsert(
    db,
    rows,
    "INSERT INTO bindings (reference_id, resolved_symbol_id, resolution_kind, is_external)",
    "(?,?,?,?)",
    (r, v) =>
      v.push(
        r.reference_id,
        r.resolved_symbol_id,
        r.resolution_kind,
        r.is_external,
      ),
  );
}

export interface FileMetricsRow {
  file_path: string;
  total_lines: number;
  code_lines: number;
  blank_lines: number;
  comment_lines: number;
  let_count: number;
  const_count: number;
  var_count: number;
  function_count: number;
  arrow_count: number;
  class_count: number;
  interface_count: number;
  export_count: number;
}

export function insertFileMetrics(db: CodemapDatabase, rows: FileMetricsRow[]) {
  batchInsert(
    db,
    rows,
    "INSERT INTO file_metrics (file_path, total_lines, code_lines, blank_lines, comment_lines, let_count, const_count, var_count, function_count, arrow_count, class_count, interface_count, export_count)",
    "(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.total_lines,
        r.code_lines,
        r.blank_lines,
        r.comment_lines,
        r.let_count,
        r.const_count,
        r.var_count,
        r.function_count,
        r.arrow_count,
        r.class_count,
        r.interface_count,
        r.export_count,
      ),
  );
}

export interface FileChurnRow {
  file_path: string;
  commit_count: number;
  weighted_commits: number;
  lines_added: number | null;
  lines_removed: number | null;
  last_commit_at: string | null;
  churn_trend: string | null;
  computed_at: string;
  commit_days?: string;
}

export type ChurnSource = "git" | "config";

export function insertFileChurn(
  db: CodemapDatabase,
  rows: FileChurnRow[],
  source: ChurnSource,
) {
  batchInsert(
    db,
    rows,
    "INSERT OR REPLACE INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at, source, commit_days)",
    "(?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.commit_count,
        r.weighted_commits,
        r.lines_added,
        r.lines_removed,
        r.last_commit_at,
        r.churn_trend,
        r.computed_at,
        source,
        r.commit_days ?? null,
      ),
  );
}

export function replaceFileChurn(
  db: CodemapDatabase,
  rows: FileChurnRow[],
  source: ChurnSource,
) {
  const persist = db.transaction(() => {
    clearFileChurn(db);
    insertFileChurn(db, rows, source);
  });
  persist();
}

export const META_CHURN_INDEXED_COMMIT = "churn_indexed_commit";
export const META_CHURN_INDEXED_DAY = "churn_indexed_day";
export const META_CHURN_CONFIG_FINGERPRINT = "churn_config_fingerprint";

export function mergeFileChurnForPaths(
  db: CodemapDatabase,
  rows: FileChurnRow[],
  scopePaths: Iterable<string>,
  source: ChurnSource,
) {
  const persist = db.transaction(() => {
    for (const p of scopePaths) {
      db.run("DELETE FROM file_churn WHERE file_path = ?", [p]);
    }
    insertFileChurn(db, rows, source);
  });
  persist();
}

export function clearFileChurn(db: CodemapDatabase) {
  db.run("DELETE FROM file_churn");
  db.run("DELETE FROM meta WHERE key LIKE 'churn_%'");
}

export function pruneFileChurnOrphans(db: CodemapDatabase) {
  db.run(
    "DELETE FROM file_churn WHERE file_path NOT IN (SELECT path FROM files)",
  );
}

export interface FunctionParamRow {
  file_path: string;
  owner_name: string;
  owner_kind: string;
  position: number;
  name: string;
  type_text: string | null;
  default_text: string | null;
  is_rest: number;
  is_optional: number;
  line_start: number;
  column_start: number;
  column_end: number;
}

export function insertFunctionParams(
  db: CodemapDatabase,
  rows: FunctionParamRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO function_params (file_path, owner_name, owner_kind, position, name, type_text, default_text, is_rest, is_optional, line_start, column_start, column_end)",
    "(?,?,?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.owner_name,
        r.owner_kind,
        r.position,
        r.name,
        r.type_text,
        r.default_text,
        r.is_rest,
        r.is_optional,
        r.line_start,
        r.column_start,
        r.column_end,
      ),
  );
}

export interface TestSuiteRow {
  file_path: string;
  name: string;
  kind: "describe" | "it" | "test" | "suite" | "context";
  line_start: number;
  line_end: number;
  parent_index: number | null;
  is_skipped: number;
  is_only: number;
  is_todo: number;
  is_conditional: number;
  framework: "vitest" | "jest" | "bun-test" | "node-test" | "mocha" | "unknown";
}

export function insertTestSuites(db: CodemapDatabase, rows: TestSuiteRow[]) {
  if (!rows.length) return;
  const firstIdRow = db
    .query<{ seq: number | null }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'test_suites'",
    )
    .get();
  const firstId = (firstIdRow?.seq ?? 0) + 1;
  batchInsert(
    db,
    rows,
    "INSERT INTO test_suites (file_path, name, kind, line_start, line_end, parent_suite_id, is_skipped, is_only, is_todo, is_conditional, framework)",
    "(?,?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.name,
        r.kind,
        r.line_start,
        r.line_end,
        r.parent_index === null ? null : firstId + r.parent_index,
        r.is_skipped,
        r.is_only,
        r.is_todo,
        r.is_conditional,
        r.framework,
      ),
  );
}

export interface RuntimeMarkerRow {
  file_path: string;
  kind: "console" | "debugger" | "throw" | "process-env";
  line_start: number;
  column_start: number;
  column_end: number;
  detail: string | null;
  scope_local_id: number;
}

export function insertRuntimeMarkers(
  db: CodemapDatabase,
  rows: RuntimeMarkerRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO runtime_markers (file_path, kind, line_start, column_start, column_end, detail, scope_local_id)",
    "(?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.kind,
        r.line_start,
        r.column_start,
        r.column_end,
        r.detail,
        r.scope_local_id,
      ),
  );
}

export interface ReExportChainRow {
  from_file: string;
  from_name: string;
  to_file: string;
  to_name: string;
  hops: number;
  truncated: number;
}

export function insertReExportChains(
  db: CodemapDatabase,
  rows: ReExportChainRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO re_export_chains (from_file, from_name, to_file, to_name, hops, truncated)",
    "(?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.from_file,
        r.from_name,
        r.to_file,
        r.to_name,
        r.hops,
        r.truncated,
      ),
  );
}

export interface ModuleCycleRow {
  file_path: string;
  cycle_id: number;
  cycle_size: number;
  kind: "static" | "lazy" | "type";
  path: string;
}

export function insertModuleCycles(
  db: CodemapDatabase,
  rows: ModuleCycleRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO module_cycles (file_path, cycle_id, cycle_size, kind, path)",
    "(?,?,?,?,?)",
    (r, v) => v.push(r.file_path, r.cycle_id, r.cycle_size, r.kind, r.path),
  );
}

export function insertScopes(db: CodemapDatabase, rows: ScopeRow[]) {
  batchInsert(
    db,
    rows,
    "INSERT INTO scopes (file_path, local_id, kind, parent_local_id, line_start, line_end, owner_symbol_name)",
    "(?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.local_id,
        r.kind,
        r.parent_local_id,
        r.line_start,
        r.line_end,
        r.owner_symbol_name,
      ),
  );
}

export interface ImportSpecifierRow {
  file_path: string;
  source: string;
  line: number;
  column_start: number;
  column_end: number;
  imported_name: string;
  imported_line?: number | null;
  imported_column?: number | null;
  local_name: string;
  kind: "named" | "default" | "namespace" | "side-effect";
  is_type_only: number;
  import_index: number;
  specifier_column_start?: number | null;
  specifier_column_end?: number | null;
}

export function insertImportsWithSpecifiers(
  db: CodemapDatabase,
  imports: ImportRow[],
  specifiers: ImportSpecifierRow[],
) {
  if (!imports.length) {
    if (specifiers.length) {
      insertImportSpecifiers(
        db,
        specifiers.map((row) => ({ ...row, import_id: null })),
      );
    }
    return;
  }
  const maxBefore = db
    .query<{ m: number }>("SELECT COALESCE(MAX(id), 0) AS m FROM imports")
    .get()!.m;
  insertImports(db, imports);
  const importIds = db
    .query<{ id: number }>(
      "SELECT id FROM imports WHERE id > ? ORDER BY id ASC",
    )
    .all(maxBefore)
    .map((r) => r.id);
  if (!specifiers.length) return;
  const linked = specifiers.map((row) => ({
    ...row,
    import_id: importIds[row.import_index] ?? null,
  }));
  insertImportSpecifiers(db, linked);
}

export interface ImportSpecifierInsertRow extends ImportSpecifierRow {
  import_id: number | null;
}

export function insertImportSpecifiers(
  db: CodemapDatabase,
  rows: ImportSpecifierInsertRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO import_specifiers (file_path, import_id, source, line, column_start, column_end, imported_name, imported_line, imported_column, local_name, kind, is_type_only, specifier_column_start, specifier_column_end)",
    "(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.import_id,
        r.source,
        r.line,
        r.column_start,
        r.column_end,
        r.imported_name,
        r.imported_line ?? null,
        r.imported_column ?? null,
        r.local_name,
        r.kind,
        r.is_type_only,
        r.specifier_column_start ?? null,
        r.specifier_column_end ?? null,
      ),
  );
}

export interface TypeMemberRow {
  file_path: string;
  symbol_name: string;
  name: string;
  type: string | null;
  is_optional: number;
  is_readonly: number;
  doc_comment: string | null;
  line_start: number;
}

export function insertTypeMembers(
  db: CodemapDatabase,
  members: TypeMemberRow[],
) {
  batchInsert(
    db,
    members,
    "INSERT INTO type_members (file_path, symbol_name, name, type, is_optional, is_readonly, doc_comment, line_start)",
    "(?,?,?,?,?,?,?,?)",
    (m, v) =>
      v.push(
        m.file_path,
        m.symbol_name,
        m.name,
        m.type,
        m.is_optional,
        m.is_readonly,
        m.doc_comment,
        m.line_start,
      ),
  );
}

export interface TypeHeritageRow {
  id?: number;
  child_file_path: string;
  child_name: string;
  child_kind: string;
  child_line_start: number;
  child_scope_local_id?: number;
  child_class_scope_id?: number;
  relation: "extends" | "implements";
  base_simple_name: string;
  base_qualified_name: string | null;
  base_file_path: string | null;
  base_symbol_id: number | null;
  resolution_kind:
    | "same-file"
    | "imported"
    | "qualified-unresolved"
    | "unresolved";
  type_args: string | null;
}

export function insertTypeHeritage(
  db: CodemapDatabase,
  rows: TypeHeritageRow[],
) {
  batchInsert(
    db,
    rows,
    `INSERT INTO type_heritage (
      child_file_path, child_name, child_kind, child_line_start, child_scope_local_id, child_class_scope_id, relation,
      base_simple_name, base_qualified_name, base_file_path, base_symbol_id,
      resolution_kind, type_args
    )`,
    "(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.child_file_path,
        r.child_name,
        r.child_kind,
        r.child_line_start,
        r.child_scope_local_id ?? 0,
        r.child_class_scope_id ?? 0,
        r.relation,
        r.base_simple_name,
        r.base_qualified_name,
        r.base_file_path,
        r.base_symbol_id,
        r.resolution_kind,
        r.type_args,
      ),
  );
}

export function getAllFileHashes(db: CodemapDatabase): Map<string, string> {
  const rows = db
    .query<{ path: string; content_hash: string }>(
      "SELECT path, content_hash FROM files",
    )
    .all();
  const map = new Map<string, string>();
  for (let i = 0; i < rows.length; i++) {
    map.set(rows[i].path, rows[i].content_hash);
  }
  return map;
}

export interface QueryBaselineRow {
  name: string;
  recipe_id: string | null;
  sql: string;
  rows_json: string;
  row_count: number;
  git_ref: string | null;
  created_at: number;
}

export function upsertQueryBaseline(
  db: CodemapDatabase,
  baseline: QueryBaselineRow,
) {
  db.run(
    `INSERT INTO query_baselines (name, recipe_id, sql, rows_json, row_count, git_ref, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       recipe_id  = excluded.recipe_id,
       sql        = excluded.sql,
       rows_json  = excluded.rows_json,
       row_count  = excluded.row_count,
       git_ref    = excluded.git_ref,
       created_at = excluded.created_at`,
    [
      baseline.name,
      baseline.recipe_id,
      baseline.sql,
      baseline.rows_json,
      baseline.row_count,
      baseline.git_ref,
      baseline.created_at,
    ],
  );
}

export function getQueryBaseline(
  db: CodemapDatabase,
  name: string,
): QueryBaselineRow | undefined {
  // External: bun:sqlite returns null for misses; better-sqlite3 returns undefined.
  return (
    db
      .query<QueryBaselineRow>(
        `SELECT name, recipe_id, sql, rows_json, row_count, git_ref, created_at
       FROM query_baselines WHERE name = ?`,
      )
      .get(name) ?? undefined
  );
}

export interface QueryBaselineSummaryRow {
  name: string;
  recipe_id: string | null;
  row_count: number;
  git_ref: string | null;
  created_at: number;
}

export function listQueryBaselines(
  db: CodemapDatabase,
): QueryBaselineSummaryRow[] {
  return db
    .query<QueryBaselineSummaryRow>(
      `SELECT name, recipe_id, row_count, git_ref, created_at
       FROM query_baselines ORDER BY created_at DESC, name ASC`,
    )
    .all();
}

export function deleteQueryBaseline(
  db: CodemapDatabase,
  name: string,
): boolean {
  const before = db
    .query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM query_baselines WHERE name = ?",
    )
    .get(name);
  if (!before || before.n === 0) return false;
  db.run("DELETE FROM query_baselines WHERE name = ?", [name]);
  return true;
}
