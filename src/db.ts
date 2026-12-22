import { existsSync } from "node:fs";

import type { ResolvedCodemapConfig, ResolvedRulePack } from "./config";
import { getCodemapConfig, getDatabasePath, isEphemeralMode } from "./runtime";
import { openCodemapDatabase } from "./sqlite-db";
import type { CodemapDatabase, BindValues } from "./sqlite-db";

/** Bump only on rebuild-forcing DDL changes (NOT on additive tables/columns).
 *  See `docs/architecture.md` § Schema Versioning. */
export const SCHEMA_VERSION = 41;

/** Moat-A: default call-graph surfaces exclude callback-synthesis edges. */
export const CALLS_AST_ONLY_SQL = "(provenance IS NULL OR provenance = 'ast')";

/**
 * `meta` key tracking the FTS5 state at the last reindex; mismatch with the
 * current resolved config triggers a forced `--full` rebuild
 * (`docs/plans/fts5-mermaid.md` Q3).
 */
export const META_FTS5_ENABLED_KEY = "fts5_enabled";

/**
 * `meta` key tracking the clone-detection state at the last reindex; mismatch
 * with the current resolved config triggers a forced `--full` rebuild, so the
 * token-stream cache is either complete or absent (never partial).
 */
export const META_CLONES_ENABLED_KEY = "clones_enabled";

export type { CodemapDatabase };

/**
 * The one in-memory database an ephemeral run indexes into and reads from,
 * together with the resolved config it was created for and the state of the
 * index inside it. Keyed by config identity so `initCodemap` (and the test
 * reset) always starts from a fresh memory database instead of inheriting
 * another run's rows.
 *
 * The build state lives here, not in `src/application/ephemeral.ts`, so it can
 * never outlive the database it describes: `closeEphemeralDatabase()` drops
 * the whole record, and every mutation is keyed to the handle that performed
 * it.
 *
 * There is no in-flight bookkeeping beside `built`: index runs are serialized
 * by the operation queue in `src/application/ephemeral.ts`, and a mutating run
 * clears `built` before its first statement, so `built` alone answers "is a
 * complete index readable right now".
 */
let ephemeralHandle: {
  config: ResolvedCodemapConfig;
  db: CodemapDatabase;
  /** `db` holds a complete index and no run is rewriting it. */
  built: boolean;
} | null = null;

/**
 * In-memory database for the current ephemeral config, created on first use.
 *
 * @throws When the runtime is not in ephemeral mode — callers open the
 * configured database path instead.
 */
export function getEphemeralDatabase(): CodemapDatabase {
  const config = getCodemapConfig();
  if (config.ephemeral !== true) {
    throw new Error(
      "Codemap: in-memory database requested outside ephemeral mode — pass --ephemeral or createCodemap({ ephemeral: true })",
    );
  }
  if (ephemeralHandle?.config === config) return ephemeralHandle.db;
  // A re-init on the same root produced a new config: drop the previous
  // in-memory database so rows never leak across runs.
  closeEphemeralDatabase();
  ephemeralHandle = {
    config,
    db: openCodemapDatabase(":memory:"),
    built: false,
  };
  return ephemeralHandle.db;
}

/**
 * The current in-memory handle, or `null` when none exists. Unlike
 * {@link getEphemeralDatabase} this never opens one, so a caller can ask
 * "does this process own an ephemeral database right now?" without creating
 * state.
 */
export function peekEphemeralDatabase(): CodemapDatabase | null {
  return ephemeralHandle?.db ?? null;
}

/** True when `db` is the current ephemeral in-memory handle. */
export function isEphemeralDatabase(db: CodemapDatabase): boolean {
  return ephemeralHandle?.db === db;
}

/**
 * True when the handle the next ephemeral open would return (the current
 * config's) holds a complete index. A re-init installs a new config and with
 * it a fresh, unbuilt handle, so this is false between that re-init and the
 * next build — never `true` for a database a reader is not about to get.
 */
export function isEphemeralIndexBuilt(): boolean {
  if (!isEphemeralMode()) return false;
  const held = ephemeralHandle;
  if (held === null || held.config !== getCodemapConfig()) return false;
  return held.built;
}

/**
 * Error for a synchronous read against an in-memory handle that holds no
 * complete index right now: never built, discarded by `close()`, or being
 * rewritten by a run (which clears the marker before its first statement).
 * The handle is a bare `:memory:` database in that state, so the raw failure
 * would be "no such table: symbols" — which reads like a schema bug instead
 * of the missing build it is.
 */
export const EPHEMERAL_NOT_BUILT_MESSAGE =
  "Codemap: the ephemeral index is not built yet; use queryAsync() in ephemeral mode, or call index() first.";

/**
 * Refusal shared by the CLI parser (`--ephemeral --no-auto-index`) and
 * `queryAsync(sql, { noAutoIndex: true })`: an ephemeral run has no existing
 * index to read, so "do not build" contradicts "build in memory".
 */
export const EPHEMERAL_NO_AUTO_INDEX_MESSAGE =
  "codemap: --ephemeral always builds its index in memory, so --no-auto-index contradicts it — drop one of the two.";

/**
 * Record that `db` now holds a complete index. A no-op for any other database,
 * so a run that finishes after its handle was discarded (or replaced by a
 * re-init) cannot mark the next handle built.
 */
export function markEphemeralIndexBuilt(db: CodemapDatabase): void {
  if (ephemeralHandle?.db !== db) return;
  ephemeralHandle.built = true;
}

/**
 * Drop the `built` marker for `db` before a run mutates it, so the handle never
 * certifies partially rewritten rows — and no read can land mid-rebuild: only
 * a run that completes sets it again.
 */
export function clearEphemeralIndexBuilt(db: CodemapDatabase): void {
  if (ephemeralHandle?.db !== db) return;
  ephemeralHandle.built = false;
}

/**
 * Close and forget the ephemeral in-memory database (idempotent).
 *
 * Never throws: the handle is forgotten either way, because the run it served
 * is over. A failed close is returned instead, so the one caller with someone
 * to tell (`Codemap#closeAsync()`) can report it while the paths that only need
 * the handle gone ignore it.
 *
 * @returns The error the close threw, or `null` when it closed or there was
 * nothing to close.
 */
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
  // Ephemeral runs index into the process in-memory database; every caller
  // that opens "the database" must land on that same handle, or it would read
  // a second, empty `:memory:` database.
  if (isEphemeralMode()) return getEphemeralDatabase();
  return openCodemapDatabase();
}

/**
 * Read-only handle for query paths. A missing index file is created empty
 * first (read-write, then closed) so querying an unindexed root keeps its
 * old behaviour: `SELECT 1` works and real tables report "no such table".
 */
export function openReadonlyDb(): CodemapDatabase {
  if (isEphemeralMode()) {
    const db = getEphemeralDatabase();
    // A read cannot wait for a build, and an unbuilt (or mid-rebuild) handle
    // has no complete index to read: say so instead of surfacing "no such
    // table". Serialized runs do the mutating, so no in-flight check is needed
    // beyond the marker a run clears before its first statement.
    if (!isEphemeralIndexBuilt()) throw new Error(EPHEMERAL_NOT_BUILT_MESSAGE);
    // There is no read-only connection to hand out for an anonymous in-memory
    // database — it is the one writable handle. Enforce the seam here instead,
    // so a reader that sets no pragma of its own (`readIndexFreshness`) still
    // cannot write: `closeDb()` restores `query_only` for the next run.
    db.run("PRAGMA query_only = 1");
    return db;
  }
  const path = getDatabasePath();
  // SQLite cannot open an anonymous in-memory database read-only.
  if (path === ":memory:") return openDb();
  if (!existsSync(path)) closeDb(openDb());
  return openCodemapDatabase(path, true);
}

export function closeDb(db: CodemapDatabase, opts?: { readonly?: boolean }) {
  if (isEphemeralDatabase(db)) {
    // The in-memory handle outlives each call: it is the whole index for this
    // run. Undo the `query_only` guard the read paths set, so the next open on
    // this handle can still write (an ephemeral `index()` after a query).
    db.run("PRAGMA query_only = 0");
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
      message TEXT NOT NULL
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
      line_text TEXT
    ) STRICT;

    -- One row per indexed file. Pure counters from the AST walk.
    -- Joins to files(path).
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

    -- Git churn metrics per indexed file (populated each index pass via churn-ingest, golden uses seed-file-churn). Every row records its writer in the source column: 'git' / 'config' from a derived refresh, 'manual' from a gap fill out of file_churn_ingest. Derived refreshes delete only rows WHERE source <> 'manual' and INSERT OR REPLACE their own rows, so derived wins over a manual row for the same path, while a path no derived writer covers keeps its hand-ingested row. See docs/architecture.md § file_churn.
    CREATE TABLE IF NOT EXISTS file_churn (
      file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
      commit_count INTEGER NOT NULL,
      weighted_commits REAL NOT NULL,
      lines_added INTEGER NOT NULL,
      lines_removed INTEGER NOT NULL,
      last_commit_at TEXT,
      churn_trend TEXT,
      computed_at TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('git', 'config', 'manual'))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      source TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'import' CHECK (kind IN ('import', 'require')),
      resolved_path TEXT,
      specifiers TEXT NOT NULL,
      is_type_only INTEGER NOT NULL DEFAULT 0,
      line_number INTEGER NOT NULL,
      line_text TEXT,
      line_end INTEGER
    ) STRICT;

    -- exports.statement_line_start: statement-start line of a re-export
    -- (export { … } from "m"), NULL on local exports. Each name in an export
    -- statement is its own row, so this is the shared anchor recipes group and
    -- suppress on. Kept out of the column list: SQLite stores comments inside
    -- CREATE TABLE, and some versions' DROP COLUMN rewrite then fails.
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
      statement_line_start INTEGER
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
      kind TEXT NOT NULL DEFAULT 'static' CHECK (kind IN ('static', 'dynamic')),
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
          'same-file', 'imported', 're-exported', 'global', 'unresolved'
        )
      ),
      provenance TEXT CHECK (
        provenance IS NULL OR provenance IN ('ast', 'heuristic')
      )
    ) STRICT;

    -- Phase-1 staging queue for call sites pending cross-file callee resolution.
    CREATE TABLE IF NOT EXISTS unresolved_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      caller_scope TEXT,
      callee_name TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      column_start INTEGER,
      reference_kind TEXT NOT NULL DEFAULT 'call',
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS type_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      symbol_name TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT,
      is_optional INTEGER NOT NULL DEFAULT 0,
      is_readonly INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    -- Class/interface extends + implements edges (one row per base).
    CREATE TABLE IF NOT EXISTS type_heritage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      child_name TEXT NOT NULL,
      child_kind TEXT NOT NULL,
      child_line_start INTEGER NOT NULL,
      child_scope_local_id INTEGER NOT NULL DEFAULT 0,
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

    -- Lexical scope graph per R.11. Block/for/catch deferred — body refs
    -- resolve to the enclosing function/method scope (conservative escape
    -- valve). local_id is parser-assigned so refs avoid SQLite rowid
    -- round-trips.
    CREATE TABLE IF NOT EXISTS scopes (
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      local_id INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('module','function','arrow','class','method','interface','type-alias','for','catch','namespace')),
      parent_local_id INTEGER,
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      owner_symbol_name TEXT,
      PRIMARY KEY (file_path, local_id)
    ) STRICT, WITHOUT ROWID;

    -- Identifier USEs per R.11 (kinds: value/type/jsx). is_write per R.13.
    -- Compound assign emits two rows, declaration-with-init emits write
    -- only. scope_local_id joins scopes(local_id), 0 = module.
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
      is_optional_member INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    -- Per R.12. resolved_symbol_id NULL when is_external/global/unresolved.
    -- Re-export chain walk defers to Tier 6.
    CREATE TABLE IF NOT EXISTS bindings (
      reference_id INTEGER PRIMARY KEY REFERENCES "references"(id) ON DELETE CASCADE,
      resolved_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
      resolution_kind TEXT NOT NULL CHECK (resolution_kind IN (
        'same-file','imported','re-exported','global','unresolved'
      )),
      is_external INTEGER NOT NULL DEFAULT 0
    ) STRICT, WITHOUT ROWID;

    -- Test suite metadata: describe / it / test / suite blocks with
    -- their hierarchy + skip/only/todo flags. framework is detected
    -- from imports (vitest / jest / bun-test / node-test / mocha) and
    -- defaults to 'unknown' when no test framework import is found
    -- in the file. parent_suite_id is NULL for top-level blocks.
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
      framework TEXT NOT NULL CHECK (framework IN ('vitest','jest','bun-test','node-test','mocha','unknown'))
    ) STRICT;

    -- Runtime markers — operational signals worth auditing: console
    -- calls, debugger statements, raw throws, process.env reads. detail
    -- is the qualifier (console.log → 'log', throw → expression text,
    -- process.env.X → 'X').
    CREATE TABLE IF NOT EXISTS runtime_markers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('console','debugger','throw','process-env')),
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      detail TEXT,
      scope_local_id INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    -- First-class parameter rows: one row per leaf parameter binding,
    -- ordered by position. Keyed by (file_path, owner_name, owner_kind)
    -- to disambiguate same-name functions vs methods in the same file.
    -- type_text is the stringified annotation. default_text is the raw
    -- default expression source (NULL when there is no default).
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

    -- Materialised re-export chains. One row per (from_file, from_name)
    -- pointing at the terminal definition site after walking through
    -- barrel files (bounded at 10 hops). Same engine as bindings-engine
    -- exposes the walk to ad-hoc SQL.
    CREATE TABLE IF NOT EXISTS re_export_chains (
      from_file TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      from_name TEXT NOT NULL,
      to_file TEXT NOT NULL,
      to_name TEXT NOT NULL,
      hops INTEGER NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (from_file, from_name)
    ) STRICT, WITHOUT ROWID;

    -- Strongly-connected component (SCC) of the import dependency graph.
    -- Only cyclic files appear here. Files sharing cycle_id import each
    -- other directly or transitively. Computed via Tarjan's SCC on
    -- dependencies after the full index pass.
    CREATE TABLE IF NOT EXISTS module_cycles (
      file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
      cycle_id INTEGER NOT NULL,
      cycle_size INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dynamic_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('literal','template','expression')),
      source_text TEXT,
      resolved_path TEXT,
      in_async_fn INTEGER NOT NULL DEFAULT 0,
      scope_local_id INTEGER NOT NULL DEFAULT 0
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
      parent_element_id INTEGER REFERENCES jsx_elements(id),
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
      has_finally INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    -- Statically resolvable EventEmitter registrations + emit sites.
    -- Joined by synthesizeCallbackCalls when synthesis.heuristicCalls is on.
    CREATE TABLE IF NOT EXISTS evented_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      method TEXT NOT NULL CHECK (method IN ('on','addListener','once','prependListener','emit')),
      receiver TEXT NOT NULL,
      receiver_key TEXT NOT NULL,
      receiver_import TEXT,
      event_name TEXT NOT NULL,
      handler_name TEXT,
      handler_kind TEXT CHECK (handler_kind IS NULL OR handler_kind IN ('identifier','inline')),
      caller_name TEXT NOT NULL,
      caller_scope TEXT NOT NULL,
      line_start INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      column_end INTEGER NOT NULL,
      scope_local_id INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS decorators (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      target_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('class','method','property','parameter','accessor')),
      name TEXT NOT NULL,
      line INTEGER NOT NULL,
      column_start INTEGER NOT NULL,
      args_text TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS jsdoc_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      name TEXT,
      type_text TEXT,
      description TEXT
    ) STRICT;

    -- Per-specifier breakdown of imports.specifiers JSON blob. Recipes that
    -- want specifier-precise rewrites (rename specifier, dedupe, type-only
    -- migrate) JOIN this table. The original imports.specifiers JSON stays
    -- in place as a v1 convenience surface.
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

    -- Opt-in suppressions — recipes LEFT JOIN to honor, ad-hoc SQL unaffected.
    -- line_number > 0 = next-line scope (suppressed line). 0 = file scope.
    -- Sourced from // codemap-ignore-{next-line,file} <recipe-id> directives (see markers.ts).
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

    -- User-data table: query result snapshots for --save-baseline / --baseline.
    -- Lives next to the index tables so the entire codemap state is one SQLite file
    -- (no parallel JSON files / new gitignore entries). Intentionally absent from
    -- dropAll() so --full and SCHEMA_VERSION rebuilds preserve baselines (only
    -- index tables get dropped). Future schema bumps that change THIS tables shape
    -- need an in-place migration rather than relying on the schema-mismatch rebuild.
    CREATE TABLE IF NOT EXISTS query_baselines (
      name TEXT PRIMARY KEY,
      recipe_id TEXT,
      sql TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      git_ref TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;

    -- User-data table: static coverage snapshots ingested via codemap ingest-coverage
    -- (Istanbul coverage-final.json + LCOV lcov.info, written by every modern test
    -- runner). Joins to symbols on the natural key (file_path, name, line_start) —
    -- intentionally NOT a FK to symbols.id, because dropAll() drops symbols on every
    -- --full reindex and the recreated rows get fresh AUTOINCREMENT ids. Natural-key
    -- rows survive that churn. Like query_baselines, intentionally excluded from
    -- dropAll() so a --full rebuild doesn't nuke the user's last ingest. Orphan
    -- cleanup (file deleted from project) lives at the end of every ingest in
    -- application/coverage-engine.ts, not here. See docs/plans/coverage-ingestion.md
    -- (D6) for the unwind on why CASCADE was rejected.
    CREATE TABLE IF NOT EXISTS coverage (
      file_path        TEXT    NOT NULL,
      name             TEXT    NOT NULL,
      line_start       INTEGER NOT NULL,
      coverage_pct     REAL,
      hit_statements   INTEGER NOT NULL,
      total_statements INTEGER NOT NULL,
      PRIMARY KEY (file_path, name, line_start)
    ) STRICT, WITHOUT ROWID;

    -- User-data table: per-file churn ingested by hand via codemap ingest-churn
    -- (or MCP/HTTP ingest_churn). Derived git/config churn lives in file_churn,
    -- which dropAll() drops on every --full / SCHEMA_VERSION rebuild. This copy
    -- has no FK (so DROP TABLE files cannot CASCADE it away) and is excluded
    -- from dropAll() like query_baselines / coverage. A derived refresh leaves
    -- it untouched, fillIngestedChurnGaps copies its rows into file_churn as
    -- source = 'manual' only for indexed paths that have no derived row
    -- (INSERT OR IGNORE). It is never pruned against the files snapshot — the
    -- fill filters to indexed paths instead, so a thin pass cannot destroy user
    -- data. Config churn.file is re-read every pass, so it stays derived
    -- and is deliberately NOT copied here. See docs/architecture.md
    -- § file_churn. Its DDL is a named constant because adoption creates this
    -- one table alone on a v41 index built before it existed (see
    -- adoptLegacyIngestedChurn).
    ${FILE_CHURN_INGEST_DDL}

    -- Per-rebuild holding area for a pre-#380 file_churn (#398). Adoption
    -- copies those rows here before dropAll() removes file_churn, and the
    -- derived refresh that follows promotes every row it did not replace into
    -- file_churn_ingest, so a preview/refresh mismatch cannot lose data. It is
    -- empty between runs and, like file_churn_ingest, excluded from dropAll().
    ${FILE_CHURN_LEGACY_DDL}

    -- User-data table: per-recipe last_run_at + run_count for agent-host
    -- ranking. Joined inline into --recipes-json / codemap://recipes via
    -- loadRecipeRecency. Like query_baselines / coverage, intentionally absent
    -- from dropAll() so --full and SCHEMA_VERSION rebuilds preserve activity
    -- history. 90-day window is eager-on-write (recordRecipeRun DELETEs stale
    -- rows before its upsert) — reads stay pure. recipe_id is loose (no FK,
    -- can match bundled or project recipe ids). See docs/architecture.md.
    CREATE TABLE IF NOT EXISTS recipe_recency (
      recipe_id   TEXT PRIMARY KEY,
      last_run_at INTEGER NOT NULL,
      run_count   INTEGER NOT NULL DEFAULT 1
    ) STRICT, WITHOUT ROWID;

    -- Config-derived: reconcileBoundaryRules clears and re-fills from
    -- .codemap/config boundaries on every index pass. Dropped on --full
    -- like the other index tables (unlike query_baselines / coverage /
    -- file_churn_ingest which are user data and persist). Joined against
    -- dependencies by the bundled boundary-violations recipe.
    CREATE TABLE IF NOT EXISTS boundary_rules (
      name      TEXT PRIMARY KEY,
      from_glob TEXT NOT NULL,
      to_glob   TEXT NOT NULL,
      action    TEXT NOT NULL CHECK (action IN ('deny', 'allow'))
    ) STRICT, WITHOUT ROWID;

    -- Config-derived rule packs: reconcileRulePacks clears and re-fills these
    -- from .codemap/config rules on every index pass. Dropped on --full like
    -- the other index tables and joined by the bundled rule-violations recipe.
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

    -- Opt-in clone detection (config clones.enabled / --with-clones).
    -- Per-file normalised token streams, keyed by content hash so an unchanged
    -- file is never re-tokenised and identical files share one row. Empty
    -- unless the toggle is on. Additive tables, so no SCHEMA_VERSION bump
    -- (docs/architecture.md section Schema Versioning).
    CREATE TABLE IF NOT EXISTS clone_token_streams (
      content_hash TEXT NOT NULL,
      mode         TEXT NOT NULL CHECK (mode IN ('strict','renamed','loose')),
      token_count  INTEGER NOT NULL,
      tokens       TEXT NOT NULL,
      lines        TEXT NOT NULL,
      PRIMARY KEY (content_hash, mode)
    ) STRICT, WITHOUT ROWID;

    -- Derived substrate: persistCloneDetection recomputes both tables from
    -- clone_token_streams on every index pass while enabled, so a recipe can
    -- never read a half-updated clone snapshot. Ids are assigned in the
    -- detection pass's deterministic order — goldens depend on that.
    CREATE TABLE IF NOT EXISTS clone_groups (
      id             INTEGER PRIMARY KEY,
      mode           TEXT NOT NULL CHECK (mode IN ('strict','renamed','loose')),
      token_length   INTEGER NOT NULL,
      instance_count INTEGER NOT NULL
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
  `);

  // Separate statement: FTS5 virtual-table CREATE doesn't accept STRICT and
  // can't live inside the createTables block above. Always-create (empty when
  // disabled) so toggling fts5: false → true needs only a --full, not a
  // schema bump. Tokeniser per `docs/plans/fts5-mermaid.md` Q1.
  db.run(
    `CREATE VIRTUAL TABLE IF NOT EXISTS source_fts USING fts5(
      file_path UNINDEXED,
      content,
      tokenize = 'porter unicode61'
    )`,
  );
}

/**
 * Upsert one file's source into `source_fts`. DELETE + INSERT because FTS5
 * virtual tables don't support `INSERT OR REPLACE`. Caller gates on the
 * FTS5 toggle.
 */
export function upsertSourceFts(
  db: CodemapDatabase,
  filePath: string,
  content: string,
) {
  db.run("DELETE FROM source_fts WHERE file_path = ?", [filePath]);
  db.run("INSERT INTO source_fts (file_path, content) VALUES (?, ?)", [
    filePath,
    content,
  ]);
}

/**
 * `file_churn_ingest` DDL, shared by `createTables` and adoption.
 *
 * Adoption runs against a schema it has not rebuilt yet (a dev v41 index built
 * before this table existed), so it must create *only* this missing table:
 * running the whole `createTables` DDL there touches tables whose columns the
 * older schema may not have. Kept comment-free because a test splits the
 * surrounding `createTables` SQL on `;` and asserts no fragment is a bare
 * comment.
 */
const FILE_CHURN_INGEST_DDL = `CREATE TABLE IF NOT EXISTS file_churn_ingest (
      file_path        TEXT PRIMARY KEY,
      commit_count     INTEGER NOT NULL,
      weighted_commits REAL NOT NULL,
      lines_added      INTEGER NOT NULL,
      lines_removed    INTEGER NOT NULL,
      last_commit_at   TEXT,
      churn_trend      TEXT,
      computed_at      TEXT NOT NULL
    ) STRICT;`;

/**
 * `file_churn_legacy` DDL: the staging table a legacy rebuild fills before
 * `dropAll()` (#398), shared by `createTables` and adoption.
 *
 * Same shape as the preserved copy: a pre-#380 row has no provenance to carry.
 * Kept comment-free for the same reason as `FILE_CHURN_INGEST_DDL`.
 */
const FILE_CHURN_LEGACY_DDL = `CREATE TABLE IF NOT EXISTS file_churn_legacy (
      file_path        TEXT PRIMARY KEY,
      commit_count     INTEGER NOT NULL,
      weighted_commits REAL NOT NULL,
      lines_added      INTEGER NOT NULL,
      lines_removed    INTEGER NOT NULL,
      last_commit_at   TEXT,
      churn_trend      TEXT,
      computed_at      TEXT NOT NULL
    ) STRICT;`;

/**
 * `source_fts` isn't FK-linked to `files` (FTS5 virtual tables can't be FK
 * targets), so CASCADE doesn't reach it — incremental-delete callers must
 * mirror the DELETE explicitly.
 */
export function deleteSourceFts(db: CodemapDatabase, filePath: string) {
  db.run("DELETE FROM source_fts WHERE file_path = ?", [filePath]);
}

/**
 * Batch-delete FTS5 rows via `WHERE file_path IN (?, …)` — FTS5 accepts
 * arbitrary `DELETE … WHERE` predicates (only INSERT/UPDATE have shape constraints).
 */
export function deleteSourceFtsBatch(db: CodemapDatabase, filePaths: string[]) {
  if (filePaths.length === 0) return;
  const placeholders = filePaths.map(() => "?").join(",");
  db.run(
    `DELETE FROM source_fts WHERE file_path IN (${placeholders})`,
    filePaths,
  );
}

export function clearSourceFts(db: CodemapDatabase) {
  db.run("DELETE FROM source_fts");
}

export function createIndexes(db: CodemapDatabase) {
  db.run(`
    -- Covering indexes: include columns returned by common queries to avoid table lookups
    CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name, kind, file_path, line_start, line_end, signature, is_exported);
    CREATE INDEX IF NOT EXISTS idx_symbols_name_covering ON symbols(name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility);
    CREATE INDEX IF NOT EXISTS idx_symbols_kind ON symbols(kind, is_exported, name, file_path);
    CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);

    -- Partial indexes: subset indexes for common filtered AI agent queries
    CREATE INDEX IF NOT EXISTS idx_symbols_exported ON symbols(name, kind, file_path, signature)
      WHERE is_exported = 1;
    CREATE INDEX IF NOT EXISTS idx_symbols_functions ON symbols(name, file_path, line_start, line_end, signature)
      WHERE kind = 'function';
    CREATE INDEX IF NOT EXISTS idx_symbols_visibility ON symbols(visibility, file_path, name, line_start)
      WHERE visibility IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_symbols_async ON symbols(file_path, name, return_type)
      WHERE is_async = 1;
    CREATE INDEX IF NOT EXISTS idx_symbols_body_hash ON symbols(body_hash)
      WHERE body_hash IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_imports_source ON imports(source, file_path);
    CREATE INDEX IF NOT EXISTS idx_imports_resolved ON imports(resolved_path, file_path);
    CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_path);

    CREATE INDEX IF NOT EXISTS idx_exports_name ON exports(name, file_path, kind, is_default);
    CREATE INDEX IF NOT EXISTS idx_exports_file ON exports(file_path);
    CREATE INDEX IF NOT EXISTS idx_exports_position ON exports(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_exports_re_export ON exports(is_re_export, file_path);

    CREATE INDEX IF NOT EXISTS idx_components_name ON components(name, file_path, props_type, hooks_used);
    CREATE INDEX IF NOT EXISTS idx_components_file ON components(file_path, name);

    -- WITHOUT ROWID tables already have a clustered PK — this covers reverse lookups
    CREATE INDEX IF NOT EXISTS idx_dependencies_to ON dependencies(to_path, from_path);

    CREATE INDEX IF NOT EXISTS idx_markers_kind ON markers(kind, file_path, line_number, content);
    CREATE INDEX IF NOT EXISTS idx_markers_file ON markers(file_path);

    -- Suppressions: most recipe LEFT JOINs key on (recipe_id, file_path[, line_number]).
    CREATE INDEX IF NOT EXISTS idx_suppressions_lookup ON suppressions(recipe_id, file_path, line_number);
    CREATE INDEX IF NOT EXISTS idx_suppressions_file ON suppressions(file_path);

    CREATE INDEX IF NOT EXISTS idx_css_variables_name ON css_variables(name, value, scope, file_path);
    CREATE INDEX IF NOT EXISTS idx_css_variables_file ON css_variables(file_path);
    CREATE INDEX IF NOT EXISTS idx_css_classes_name ON css_classes(name, file_path, is_module);
    CREATE INDEX IF NOT EXISTS idx_css_classes_file ON css_classes(file_path);
    CREATE INDEX IF NOT EXISTS idx_css_keyframes_name ON css_keyframes(name, file_path);

    CREATE INDEX IF NOT EXISTS idx_type_members_symbol ON type_members(symbol_name, file_path, name, type, is_optional, is_readonly);
    CREATE INDEX IF NOT EXISTS idx_type_members_file ON type_members(file_path);

    CREATE INDEX IF NOT EXISTS idx_type_heritage_child ON type_heritage(child_file_path, child_name, relation);
    CREATE INDEX IF NOT EXISTS idx_type_heritage_base ON type_heritage(base_simple_name, base_file_path);
    CREATE INDEX IF NOT EXISTS idx_type_heritage_base_symbol ON type_heritage(base_symbol_id);

    CREATE INDEX IF NOT EXISTS idx_scopes_parent ON scopes(file_path, parent_local_id);
    CREATE INDEX IF NOT EXISTS idx_scopes_kind ON scopes(kind, file_path);
    CREATE INDEX IF NOT EXISTS idx_scopes_owner ON scopes(owner_symbol_name, file_path);

    CREATE INDEX IF NOT EXISTS idx_references_name ON "references"(name, file_path);
    CREATE INDEX IF NOT EXISTS idx_references_file ON "references"(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_references_kind ON "references"(kind, file_path);
    CREATE INDEX IF NOT EXISTS idx_references_writes ON "references"(name, is_write) WHERE is_write = 1;

    CREATE INDEX IF NOT EXISTS idx_bindings_resolved ON bindings(resolved_symbol_id);
    CREATE INDEX IF NOT EXISTS idx_bindings_kind ON bindings(resolution_kind);

    CREATE INDEX IF NOT EXISTS idx_module_cycles_cid ON module_cycles(cycle_id);
    CREATE INDEX IF NOT EXISTS idx_module_cycles_size ON module_cycles(cycle_size);

    CREATE INDEX IF NOT EXISTS idx_dynamic_imports_file ON dynamic_imports(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_dynamic_imports_resolved ON dynamic_imports(resolved_path, file_path)
      WHERE resolved_path IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_jsx_elements_name ON jsx_elements(component_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_jsx_elements_file ON jsx_elements(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_jsx_attrs_name ON jsx_attributes(name);
    CREATE INDEX IF NOT EXISTS idx_jsx_attrs_element ON jsx_attributes(element_id);

    CREATE INDEX IF NOT EXISTS idx_async_calls_callee ON async_calls(awaited_callee_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_async_calls_file ON async_calls(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_async_calls_loop ON async_calls(in_loop) WHERE in_loop = 1;

    CREATE INDEX IF NOT EXISTS idx_evented_calls_event ON evented_calls(event_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_evented_calls_file ON evented_calls(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_evented_calls_receiver ON evented_calls(receiver, event_name);
    CREATE INDEX IF NOT EXISTS idx_evented_calls_key ON evented_calls(receiver_key, event_name);

    CREATE INDEX IF NOT EXISTS idx_try_catch_file ON try_catch(file_path, try_line_start);
    CREATE INDEX IF NOT EXISTS idx_try_catch_logs ON try_catch(catch_logs_only) WHERE catch_logs_only = 1;

    CREATE INDEX IF NOT EXISTS idx_decorators_name ON decorators(name, file_path);
    CREATE INDEX IF NOT EXISTS idx_decorators_target ON decorators(target_symbol_id);

    CREATE INDEX IF NOT EXISTS idx_jsdoc_tags_symbol ON jsdoc_tags(symbol_id);
    CREATE INDEX IF NOT EXISTS idx_jsdoc_tags_tag ON jsdoc_tags(tag);

    CREATE INDEX IF NOT EXISTS idx_re_export_chains_to ON re_export_chains(to_file, to_name);
    CREATE INDEX IF NOT EXISTS idx_re_export_chains_truncated ON re_export_chains(truncated) WHERE truncated = 1;

    CREATE INDEX IF NOT EXISTS idx_function_params_owner ON function_params(file_path, owner_name);
    CREATE INDEX IF NOT EXISTS idx_function_params_name ON function_params(name);
    CREATE INDEX IF NOT EXISTS idx_function_params_type ON function_params(type_text) WHERE type_text IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_runtime_markers_kind ON runtime_markers(kind);
    CREATE INDEX IF NOT EXISTS idx_runtime_markers_file ON runtime_markers(file_path);
    CREATE INDEX IF NOT EXISTS idx_runtime_markers_detail ON runtime_markers(detail) WHERE detail IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_test_suites_file ON test_suites(file_path);
    CREATE INDEX IF NOT EXISTS idx_test_suites_kind ON test_suites(kind);
    CREATE INDEX IF NOT EXISTS idx_test_suites_parent ON test_suites(parent_suite_id);
    CREATE INDEX IF NOT EXISTS idx_test_suites_skipped ON test_suites(is_skipped) WHERE is_skipped = 1;

    CREATE INDEX IF NOT EXISTS idx_import_specifiers_imported ON import_specifiers(imported_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_import_specifiers_local ON import_specifiers(local_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_import_specifiers_file ON import_specifiers(file_path, line);
    CREATE INDEX IF NOT EXISTS idx_import_specifiers_source ON import_specifiers(source, file_path);
    CREATE INDEX IF NOT EXISTS idx_import_specifiers_import ON import_specifiers(import_id) WHERE import_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_import_specifiers_kind ON import_specifiers(kind, file_path);

    CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(caller_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_calls_scope ON calls(caller_scope, file_path, callee_name);
    CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls(callee_name, file_path);
    CREATE INDEX IF NOT EXISTS idx_calls_file ON calls(file_path);
    CREATE INDEX IF NOT EXISTS idx_calls_position ON calls(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_calls_callee_symbol ON calls(callee_symbol_id)
      WHERE callee_symbol_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_calls_resolution ON calls(callee_resolution_kind, file_path)
      WHERE callee_resolution_kind IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_unresolved_calls_file ON unresolved_calls(file_path, line_start);
    CREATE INDEX IF NOT EXISTS idx_unresolved_calls_callee ON unresolved_calls(callee_name, file_path);

    -- Mirrors the typical join shape symbols.(file_path, name, line_start).
    -- The (file_path, name) prefix also covers GROUP BY file_path scans
    -- used by the bundled files-by-coverage recipe (D2 + D13).
    CREATE INDEX IF NOT EXISTS idx_coverage_file_name ON coverage(file_path, name);

    -- Powers the lazy 90-day prune (DELETE WHERE last_run_at < cutoff) inside
    -- loadRecipeRecency. Tiny table (one row per known recipe id) — index keeps
    -- the prune predictable as project-recipe counts grow.
    CREATE INDEX IF NOT EXISTS idx_recipe_recency_last_run ON recipe_recency(last_run_at);
  `);
}

const schemaRebuildChecks: ReadonlyArray<(db: CodemapDatabase) => boolean> = [
  // Earlier v41 builds lack edge kinds and export provenance.
  (db) =>
    Boolean(
      db
        .query(`
      SELECT 1
      WHERE (SELECT count(*) FROM pragma_table_info('imports') WHERE name = 'kind') <> 1
         OR (SELECT count(*) FROM pragma_table_info('dependencies') WHERE name = 'kind') <> 1
         OR (SELECT count(*) FROM pragma_table_info('exports')
             WHERE name IN ('re_export_resolved_path', 're_export_imported_name', 'local_line', 'local_column')) <> 4
    `)
        .get(),
    ),
  // Earlier v41 builds lack imported token positions.
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('import_specifiers') WHERE name IN ('imported_line', 'imported_column')",
      )
      .all().length !== 2,
  // Earlier v41 builds lack the EventEmitter dispatch substrate. Without it
  // unchanged files never re-parse and emitter edges silently never appear.
  (db) =>
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'evented_calls'",
      )
      .get() == null,
  // Earlier v41 builds lack the scope-qualified
  // receiver identity, so the same-file join cannot distinguish bindings.
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('evented_calls') WHERE name = 'receiver_key'",
      )
      .all().length !== 1,
  // Earlier v41 builds lack the declaration scope for heritage edges.
  (db) =>
    !db
      .query(
        "SELECT name FROM pragma_table_info('type_heritage') WHERE name = 'child_scope_local_id'",
      )
      .get(),
  // Earlier v41 builds lack the statement-start line for re-export rows.
  (db) =>
    !db
      .query(
        "SELECT name FROM pragma_table_info('exports') WHERE name = 'statement_line_start'",
      )
      .get(),
  // Earlier v41 builds reject TypeScript namespace scopes.
  (db) => {
    const scopes = db
      .query<{ sql: string }>(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'scopes'",
      )
      .get();
    return scopes ? !scopes.sql.includes("'namespace'") : false;
  },
  // Earlier v41 builds lack per-row churn provenance. SCHEMA_VERSION stays 41
  // because v41 is unreleased (0.11.7 shipped v40); a v41 index built before
  // `file_churn.source` existed rebuilds once here instead of on a bump.
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('file_churn') WHERE name = 'source'",
      )
      .all().length !== 1,
  // Earlier v41 builds lack the optional-member call proof. SCHEMA_VERSION stays
  // 41 because v41 is unreleased; an index built before
  // `calls.is_optional_member` existed rebuilds once here instead of on a bump.
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('calls') WHERE name = 'is_optional_member'",
      )
      .all().length !== 1,
  // Earlier v41 builds lack the per-occurrence optional-member proof.
  // SCHEMA_VERSION stays 41 because v41 is unreleased; an index built before
  // `references.is_optional_member` existed rebuilds once here instead of on
  // a bump.
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('references') WHERE name = 'is_optional_member'",
      )
      .all().length !== 1,
  // Earlier v41 builds lack the exact source-line columns edit recipes read.
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('symbols') WHERE name = 'line_text'",
      )
      .all().length !== 1,
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('imports') WHERE name IN ('line_text', 'line_end')",
      )
      .all().length !== 2,
  (db) =>
    db
      .query(
        "SELECT name FROM pragma_table_info('import_specifiers') WHERE name IN ('specifier_column_start', 'specifier_column_end')",
      )
      .all().length !== 2,
];

export function schemaNeedsRebuild(db: CodemapDatabase): boolean {
  const hasMeta = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (!hasMeta) return false;

  const version = getMeta(db, "schema_version");
  if (version === undefined) return false;

  return (
    version !== String(SCHEMA_VERSION) ||
    schemaRebuildChecks.some((check) => check(db))
  );
}

export function createSchema(db: CodemapDatabase) {
  if (schemaNeedsRebuild(db)) {
    throw new Error("The index is from an older build. Run `codemap --full`.");
  }

  createTables(db);
  createIndexes(db);
  setMeta(db, "schema_version", String(SCHEMA_VERSION));
}

export function dropAll(db: CodemapDatabase) {
  db.run(`
    DROP TABLE IF EXISTS parse_errors;
    DROP TABLE IF EXISTS jsdoc_tags;
    DROP TABLE IF EXISTS decorators;
    DROP TABLE IF EXISTS try_catch;
    DROP TABLE IF EXISTS async_calls;
    DROP TABLE IF EXISTS evented_calls;
    DROP TABLE IF EXISTS jsx_attributes;
    DROP TABLE IF EXISTS jsx_elements;
    DROP TABLE IF EXISTS module_cycles;
    DROP TABLE IF EXISTS dynamic_imports;
    DROP TABLE IF EXISTS re_export_chains;
    DROP TABLE IF EXISTS function_params;
    DROP TABLE IF EXISTS runtime_markers;
    DROP TABLE IF EXISTS test_suites;
    DROP TABLE IF EXISTS file_metrics;
    DROP TABLE IF EXISTS file_churn;
    DROP TABLE IF EXISTS unresolved_calls;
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
    DROP TABLE IF EXISTS source_fts;
    DROP TABLE IF EXISTS clone_instances;
    DROP TABLE IF EXISTS clone_groups;
    DROP TABLE IF EXISTS clone_token_streams;
    DROP TABLE IF EXISTS boundary_rules;
    DROP TABLE IF EXISTS banned_import_rules;
    DROP TABLE IF EXISTS banned_call_rules;
    DROP TABLE IF EXISTS files;
    DROP TABLE IF EXISTS meta;
  `);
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

/** One row in `boundary_rules`. Shape mirrors the Zod `boundaries` field. */
export interface BoundaryRuleRow {
  name: string;
  from_glob: string;
  to_glob: string;
  action: "deny" | "allow";
}

/**
 * Replace `boundary_rules` with `rules` — config is the single source of
 * truth, this table is a denormalised lookup. Idempotent; cheap (one row
 * per declared boundary).
 *
 * Atomic via SAVEPOINT: a duplicate `name` (PRIMARY KEY collision — Zod
 * doesn't dedupe) would otherwise wipe the previous good state and leave
 * the table half-populated. SAVEPOINT works inside or outside an open
 * transaction, so callers don't need to coordinate.
 */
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

/**
 * Replace `banned_import_rules` / `banned_call_rules` with the resolved config
 * rules — config is the single source of truth, these tables are denormalised
 * lookups. Idempotent; cheap (one row per declared rule).
 *
 * Atomic via SAVEPOINT across both tables: a duplicate `name` — config
 * validation rejects per-kind duplicates, but this function is exported for
 * direct callers — would otherwise wipe the previous good state and leave the
 * tables half-populated. SAVEPOINT works inside or outside an open transaction,
 * so callers don't need to coordinate.
 */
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

export function deleteFileData(db: CodemapDatabase, filePath: string) {
  deleteSourceFts(db, filePath);
  db.run("DELETE FROM files WHERE path = ?", [filePath]);
}

/**
 * Header row for every indexed file; all other rows FK `file_path` here with
 * `ON DELETE CASCADE`. `content_hash` is SHA-256 hex (see `src/hash.ts`) and
 * drives incremental staleness detection + the `files-hashes` recipe.
 */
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
  /** One-based position; zero means unavailable for a thrown parser error. */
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

/**
 * Files with parse diagnostics. 0 when the table is absent: indexes built
 * before `parse_errors` existed keep the same SCHEMA_VERSION and gain the
 * table on their next index run, while reads may use a read-only handle.
 */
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

export function insertFile(db: CodemapDatabase, file: FileRow) {
  db.run(
    `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at, is_barrel, has_side_effects)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

/**
 * Function / const / class / interface / type / enum, plus class members
 * (`method` / `property` / `getter` / `setter`) — class members carry
 * `parent_name`. JSDoc tags in `doc_comment` power the `deprecated-symbols`
 * and `visibility-tags` recipes; `members` is JSON for enums.
 */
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
  /**
   * JSDoc visibility tag: `public` / `private` / `internal` / `alpha` / `beta`.
   * Null when the doc has no visibility tag (or no doc at all). First match
   * in document order wins when multiple tags are present.
   */
  visibility: string | null;
  /**
   * Cyclomatic complexity (1 + branching nodes). Function-shaped symbols
   * only; `null` for non-function kinds (interfaces, types, enums, plain
   * consts) and for symbols without a walked body. Optional for back-
   * compat with callers that built `SymbolRow` literals before the
   * column existed; absence binds as `null`.
   */
  complexity?: number | null;
  /**
   * SonarSource cognitive complexity for function-shaped symbols (same NULL
   * rules as `complexity`). Optional for back-compat; absence binds as `null`.
   */
  cognitive_complexity?: number | null;
  /** 0-based byte column of the symbol-name token start on `line_start` (per [R.6]). Optional for back-compat; defaults to 0. */
  name_column_start?: number;
  /** 0-based byte column one past the symbol-name token end. Optional for back-compat; defaults to 0. */
  name_column_end?: number;
  /** Scope where the NAME is declared (parent of the body's own scope). Joins scopes.local_id. Defaults to 0 (module). */
  scope_local_id?: number;
  /** Body line count (line_end - line_start + 1) for function-shaped symbols. NULL otherwise. */
  body_line_count?: number | null;
  /** Param count for function-shaped symbols. NULL otherwise. */
  param_count?: number | null;
  /** Max nesting depth (conditionals/loops/ternaries) for function-shaped symbols. NULL otherwise. */
  nesting_depth?: number | null;
  /** Stringified return type for function-shaped symbols; NULL when unannotated or N/A. */
  return_type?: string | null;
  is_async?: number;
  is_generator?: number;
  /**
   * SHA-256 of canonicalized function body AST for function-shaped symbols
   * (`function`, `method`, `getter`, `setter`). NULL for non-functions and
   * trivial bodies (`body_line_count < 2`).
   */
  body_hash?: string | null;
  /** Exact source line at `line_start` (edit recipes; captured during parse). */
  line_text?: string | null;
}

// SQLite 3.32+ (2020+) default; bun:sqlite + better-sqlite3 13.x both ship
// with newer SQLite. Older builds default to 999.
const SQLITE_MAX_VARS = 32766;
// Cap rows per batch even when col_count would allow more — keeps per-batch
// JS allocations bounded and avoids pathologically long SQL strings.
const MAX_ROWS_PER_BATCH = 5000;

// Memo per (one, count) tuple — collapses tail-batch placeholder rebuilds (and the
// resulting unique SQL strings hitting stmtCache) to O(1) cache hits.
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

// Memo per `one` (placeholder shape per table) so col-count + batch-size
// math runs once per table, not per call.
const batchSizeCache = new Map<string, number>();

function batchSizeForTuple(one: string): number {
  let n = batchSizeCache.get(one);
  if (n !== undefined) return n;
  let cols = 0;
  // Count `?` chars — placeholder shape is "(?,?,?,...)"; one row's params.
  for (let i = 0; i < one.length; i++) if (one.charCodeAt(i) === 63) cols++;
  n = Math.min(
    MAX_ROWS_PER_BATCH,
    Math.floor(SQLITE_MAX_VARS / Math.max(cols, 1)),
  );
  batchSizeCache.set(one, n);
  return n;
}

function batchInsert<T>(
  db: CodemapDatabase,
  items: T[],
  sqlPrefix: string,
  one: string,
  extract: (item: T, out: BindValues) => void,
) {
  if (items.length === 0) return;
  // Per-table cap: narrow tables (4-col bindings) batch up to 5000 rows;
  // wide tables (24-col symbols) batch up to floor(32766/24) = 1365. Both
  // are much higher than the pre-2026-05 fixed 500 → fewer round-trips
  // through the bun:sqlite / better-sqlite3 binding boundary.
  const batchSize = batchSizeForTuple(one);
  for (let i = 0; i < items.length; i += batchSize) {
    const end = Math.min(i + batchSize, items.length);
    const batchLen = end - i;
    const placeholders = getPlaceholders(one, batchLen);
    const values: BindValues = [];
    for (let j = i; j < end; j++) {
      extract(items[j], values);
    }
    db.run(`${sqlPrefix} VALUES ${placeholders}`, values);
  }
}

export function insertSymbols(db: CodemapDatabase, symbols: SymbolRow[]) {
  batchInsert(
    db,
    symbols,
    "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, members, doc_comment, value, parent_name, visibility, complexity, cognitive_complexity, name_column_start, name_column_end, scope_local_id, body_line_count, param_count, nesting_depth, return_type, is_async, is_generator, body_hash, line_text)",
    "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (s, v) =>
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
        s.line_text ?? null,
      ),
  );
}

export type ImportKind = "import" | "require";

/**
 * Raw `import` statement. `specifiers` is JSON; `resolved_path` is null when
 * the resolver couldn't map `source` to an indexed file (see `dependencies`
 * for the resolved edge view).
 */
export interface ImportRow {
  file_path: string;
  source: string;
  /** Defaults to ESM resolution when omitted. */
  kind?: ImportKind;
  resolved_path: string | null;
  specifiers: string;
  is_type_only: number;
  line_number: number;
  /** Exact source line at `line_number` (edit recipes; captured during parse). */
  line_text?: string | null;
  /** 1-based line where the import statement ends (edit recipes). */
  line_end?: number | null;
}

export function insertImports(db: CodemapDatabase, imports: ImportRow[]) {
  batchInsert(
    db,
    imports,
    "INSERT INTO imports (file_path, source, resolved_path, specifiers, is_type_only, line_number, kind, line_text, line_end)",
    "(?,?,?,?,?,?,?,?,?)",
    (imp, v) =>
      v.push(
        imp.file_path,
        imp.source,
        imp.resolved_path,
        imp.specifiers,
        imp.is_type_only,
        imp.line_number,
        imp.kind ?? "import",
        imp.line_text ?? null,
        imp.line_end ?? null,
      ),
  );
}

/**
 * Named, default, or re-export. `kind` is `value` / `type` / `re-export`;
 * `re_export_source` is non-null only for `re-export` rows.
 */
export interface ExportRow {
  file_path: string;
  name: string;
  kind: string;
  is_default: number;
  re_export_source: string | null;
  /** Indexed target selected by the module resolver. */
  re_export_resolved_path?: string | null;
  /** Source-side name for a named re-export or a local export under another name. */
  re_export_imported_name?: string | null;
  /** 1-based line of the exported name token (per [R.6]). */
  line_start: number;
  /** 1-based line of the export statement end (for multi-line exports). */
  line_end: number;
  /** 0-based byte column of the exported name token start. */
  column_start: number;
  /** 0-based byte column one past the exported name token end. */
  column_end: number;
  /** 1-based line of the local export identifier. */
  local_line?: number | null;
  /** 0-based byte column of the local export identifier. */
  local_column?: number | null;
  /** 1 when the export is `export … from 'mod'` (has `re_export_source`). */
  is_re_export: number;
  /**
   * 1-based line of the `export` keyword for a re-export, NULL for local
   * exports. Shared by every name row of a wrapped `export { … } from`.
   */
  statement_line_start?: number | null;
}

export function insertExports(db: CodemapDatabase, exports: ExportRow[]) {
  batchInsert(
    db,
    exports,
    "INSERT INTO exports (file_path, name, kind, is_default, re_export_source, re_export_resolved_path, re_export_imported_name, line_start, line_end, column_start, column_end, local_line, local_column, is_re_export, statement_line_start)",
    "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
      ),
  );
}

/**
 * React component (PascalCase + JSX return or hook usage). `hooks_used` is
 * JSON, e.g. `'["useState","useEffect"]'`. PascalCase functions that neither
 * return JSX nor call hooks stay in `symbols` only.
 */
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

/**
 * Resolved file-to-file edge derived from `imports.resolved_path`,
 * `exports.re_export_resolved_path`, or a resolved literal dynamic `import()`.
 * Composite PK `(from_path, to_path)`; self-edges and unresolved imports are
 * excluded. `kind` separates static edges (imports + re-exports) from dynamic
 * ones; a static edge wins when a file both imports and dynamically imports
 * the same target.
 */
export interface DependencyRow {
  from_path: string;
  to_path: string;
  /** Defaults to `static` when omitted. */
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

/**
 * `TODO` / `FIXME` / `HACK` / `NOTE` comment from any indexed file (TS, CSS,
 * Markdown, JSON, YAML, …). `content` excludes the marker prefix.
 */
export interface MarkerRow {
  file_path: string;
  line_number: number;
  kind: string;
  content: string;
  /** 0-based byte column where the marker tag (e.g. `TODO`) starts. Optional for back-compat. */
  column_start?: number;
  /** 0-based byte column one past the marker tag end. Optional for back-compat. */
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

/** Suppression marker; `line_number > 0` = next-line scope, `0` = file scope. See markers.ts + the `suppressions` DDL. */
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

/**
 * CSS custom property (`--token: value`). `scope` is `:root`, `@theme`
 * (Tailwind v4), or the selector text where the property was declared.
 */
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

/**
 * Class name from a CSS selector (no leading `.`). `is_module = 1` for
 * `.module.css` files (names get rewritten by bundlers).
 */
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

/** `@keyframes <name>` declaration. */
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

/**
 * Clone-detection substrate (`clone_groups` / `clone_instances` /
 * `clone_token_streams`). Written only when `clones.enabled` is on; the
 * derived pass in `application/clone-detection.ts` owns group/instance
 * ordering and ids.
 */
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

/** One cached token stream joined to its file, ordered by path. */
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

/** Clear the derived clone tables (both directions of the toggle use this). */
export function deleteCloneDetection(db: CodemapDatabase) {
  db.run("DELETE FROM clone_instances");
  db.run("DELETE FROM clone_groups");
}

/**
 * Cache one file's normalised token stream under its content hash. Upsert:
 * the same content indexed twice (identical files, re-run) writes once.
 */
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

/**
 * Every cached stream for `mode`, joined to the files that currently have that
 * content — identical files yield one stream each, and a stale cache row for a
 * deleted file drops out without a join error.
 */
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

/** Drop cached streams whose content no file has any more (bounds growth). */
export function pruneCloneTokenStreams(db: CodemapDatabase) {
  db.run(
    `DELETE FROM clone_token_streams
     WHERE content_hash NOT IN (SELECT content_hash FROM files)`,
  );
}

/**
 * Function-scoped call edge, deduped per `(caller_scope, callee_name)` per
 * file. `caller_scope` is the dot-joined enclosing scope (e.g. `UserService.run`)
 * so same-named methods in different classes stay distinct. Module-level
 * calls are excluded.
 */
export interface CallRow {
  file_path: string;
  caller_name: string;
  caller_scope: string;
  callee_name: string;
  /** 1-based line of the callee identifier token (per [R.6]). */
  line_start: number;
  /** 0-based byte column of the callee identifier start. */
  column_start: number;
  /** 0-based byte column one past the callee identifier end. */
  column_end: number;
  /** NULL when the call includes a spread argument. */
  args_count?: number | null;
  is_method_call?: number;
  is_constructor_call?: number;
  is_optional_chain?: number;
  is_optional_member?: number;
  /** `ast` from parse; `heuristic` from callback-synthesis pass; NULL = legacy ast-era rows. */
  provenance?: "ast" | "heuristic" | null;
}

export function insertCalls(db: CodemapDatabase, calls: CallRow[]) {
  batchInsert(
    db,
    calls,
    "INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end, args_count, is_method_call, is_constructor_call, is_optional_chain, is_optional_member, provenance)",
    "(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (c, v) =>
      v.push(
        c.file_path,
        c.caller_name,
        c.caller_scope,
        c.callee_name,
        c.line_start,
        c.column_start,
        c.column_end,
        c.args_count ?? null,
        c.is_method_call ?? 0,
        c.is_constructor_call ?? 0,
        c.is_optional_chain ?? 0,
        c.is_optional_member ?? 0,
        c.provenance ?? null,
      ),
  );
}

/** Remove synthesized edges before a scoped re-run (incremental index). */
export function deleteHeuristicCalls(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): void {
  if (filePaths && filePaths.length > 0) {
    const placeholders = filePaths.map(() => "?").join(",");
    db.run(
      `DELETE FROM calls WHERE provenance = 'heuristic' AND file_path IN (${placeholders})`,
      [...filePaths],
    );
    return;
  }
  db.run("DELETE FROM calls WHERE provenance = 'heuristic'");
}

/** Staging row for call sites that did not resolve to a symbol in phase 2. */
export interface UnresolvedCallRow {
  file_path: string;
  caller_scope: string | null;
  callee_name: string;
  line_start: number;
  column_start: number | null;
  reference_kind: string;
  created_at: string;
}

export function insertUnresolvedCalls(
  db: CodemapDatabase,
  rows: UnresolvedCallRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO unresolved_calls (file_path, caller_scope, callee_name, line_start, column_start, reference_kind, created_at)",
    "(?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.caller_scope,
        r.callee_name,
        r.line_start,
        r.column_start,
        r.reference_kind,
        r.created_at,
      ),
  );
}

export function clearCallResolutionsForFiles(
  db: CodemapDatabase,
  filePaths: readonly string[],
) {
  if (filePaths.length === 0) return;
  const placeholders = filePaths.map(() => "?").join(",");
  db.run(
    `UPDATE calls SET callee_symbol_id = NULL, callee_resolution_kind = NULL WHERE file_path IN (${placeholders})`,
    [...filePaths],
  );
  db.run(`DELETE FROM unresolved_calls WHERE file_path IN (${placeholders})`, [
    ...filePaths,
  ]);
}

export function clearAllCallResolutions(db: CodemapDatabase) {
  db.run(
    "UPDATE calls SET callee_symbol_id = NULL, callee_resolution_kind = NULL",
  );
  db.run("DELETE FROM unresolved_calls");
}

export function updateCallResolution(
  db: CodemapDatabase,
  callId: number,
  calleeSymbolId: number | null,
  calleeResolutionKind: string,
) {
  db.run(
    "UPDATE calls SET callee_symbol_id = ?, callee_resolution_kind = ? WHERE id = ?",
    [calleeSymbolId, calleeResolutionKind, callId],
  );
}

export interface DynamicImportRow {
  file_path: string;
  line_start: number;
  column_start: number;
  source_kind: "literal" | "template" | "expression";
  source_text: string | null;
  resolved_path: string | null;
  in_async_fn: number;
  scope_local_id: number;
}

export function insertDynamicImports(
  db: CodemapDatabase,
  rows: DynamicImportRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO dynamic_imports (file_path, line_start, column_start, source_kind, source_text, resolved_path, in_async_fn, scope_local_id)",
    "(?,?,?,?,?,?,?,?)",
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

/** One row of the `evented_calls` substrate (registration or emit site). */
export interface EventedCallRow {
  file_path: string;
  method: "on" | "addListener" | "once" | "prependListener" | "emit";
  /** Flattened callee receiver path (`bus`, `this.events`). */
  receiver: string;
  /**
   * Scope-qualified receiver identity used for same-file joins
   * (`local:<declScopeId>:<root><path>`, `import:<root><path>`,
   * `this@class:<classScopeId><path>`, `global:<root><path>`).
   */
  receiver_key: string;
  /** Local import name when the receiver root is a bare imported binding. */
  receiver_import: string | null;
  event_name: string;
  handler_name: string | null;
  handler_kind: "identifier" | "inline" | null;
  caller_name: string;
  caller_scope: string;
  line_start: number;
  column_start: number;
  column_end: number;
  scope_local_id: number;
}

export function insertEventedCalls(
  db: CodemapDatabase,
  rows: EventedCallRow[],
) {
  batchInsert(
    db,
    rows,
    "INSERT INTO evented_calls (file_path, method, receiver, receiver_key, receiver_import, event_name, handler_name, handler_kind, caller_name, caller_scope, line_start, column_start, column_end, scope_local_id)",
    "(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.method,
        r.receiver,
        r.receiver_key,
        r.receiver_import,
        r.event_name,
        r.handler_name,
        r.handler_kind,
        r.caller_name,
        r.caller_scope,
        r.line_start,
        r.column_start,
        r.column_end,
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
  has_finally: number;
}

export function insertTryCatchRows(db: CodemapDatabase, rows: TryCatchRow[]) {
  batchInsert(
    db,
    rows,
    "INSERT INTO try_catch (file_path, containing_scope_local_id, try_line_start, try_line_end, has_catch, catch_param, catch_rethrows, catch_logs_only, has_finally)",
    "(?,?,?,?,?,?,?,?,?)",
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

/**
 * Lexical scope row per [R.11]. `parent_local_id` is `null` for the
 * module scope; `owner_symbol_name` is `null` for module + arrow scopes.
 */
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

/** Identifier use row per [R.11] + [R.13]. */
export interface ReferenceRow {
  file_path: string;
  name: string;
  /** 1-based line of the identifier token. */
  line_start: number;
  column_start: number;
  column_end: number;
  kind: "value" | "type" | "jsx" | "member";
  /** Matches `scopes.local_id` within the same file (`0` = module scope). */
  scope_local_id: number;
  is_write: number;
  /** 1 when this member occurrence is optional access (`obj?.fn`); per occurrence, unlike the deduped `calls` row. */
  is_optional_member?: number;
}

export function insertReferences(db: CodemapDatabase, rows: ReferenceRow[]) {
  batchInsert(
    db,
    rows,
    'INSERT INTO "references" (file_path, name, line_start, column_start, column_end, kind, scope_local_id, is_write, is_optional_member)',
    "(?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.file_path,
        r.name,
        r.line_start,
        r.column_start,
        r.column_end,
        r.kind,
        r.scope_local_id,
        r.is_write,
        r.is_optional_member ?? 0,
      ),
  );
}

/** Per-reference binding row per [R.12]. */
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
    // persistBindings DELETEs orphans first + bindings only runs on full
    // rebuild (table empty after dropAll). No conflicts → plain INSERT.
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

/**
 * Per-file aggregate metrics row. One row per file. NULL `code_lines` /
 * `comment_lines` for files we don't parse with the AST (rare).
 */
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
    // Incremental path: deleteFileData(relPath) deletes from `files`, which
    // CASCADEs through file_metrics' FK before insertFileMetrics runs.
    // Full rebuild: table empty after dropAll. No conflicts → plain INSERT.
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

/** One row per indexed file with git churn metrics (see `file_churn` table). */
export interface FileChurnRow {
  file_path: string;
  commit_count: number;
  weighted_commits: number;
  lines_added: number;
  lines_removed: number;
  last_commit_at: string | null;
  churn_trend: string | null;
  computed_at: string;
}

/** Provenance of one `file_churn` row: the writer that produced it. */
export type ChurnSource = "git" | "config" | "manual";
/** Derived writers own rows they can recompute; manual rows only come from the gap fill. */
export type DerivedChurnSource = Exclude<ChurnSource, "manual">;

const FILE_CHURN_COLUMNS =
  "file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at";
const FILE_CHURN_PROVENANCE_COLUMNS = `${FILE_CHURN_COLUMNS}, source`;

function pushFileChurnValues(r: FileChurnRow, v: BindValues) {
  v.push(
    r.file_path,
    r.commit_count,
    r.weighted_commits,
    r.lines_added,
    r.lines_removed,
    r.last_commit_at,
    r.churn_trend,
    r.computed_at,
  );
}

/**
 * Write derived churn rows, replacing any row already at the same path.
 *
 * `source` is the writer's provenance and every caller passes it: a default
 * would let a non-Git writer (golden fixtures, config JSON) record itself as
 * `git` and misreport who can recompute the row. `INSERT OR REPLACE` is
 * deliberate: a derived writer wins over a manual gap fill for the same path,
 * so a tracked file switches from the hand-ingested value to Git's (or
 * config's) value the moment a derived refresh covers it.
 */
export function insertFileChurn(
  db: CodemapDatabase,
  rows: FileChurnRow[],
  source: ChurnSource,
) {
  batchInsert(
    db,
    rows,
    `INSERT OR REPLACE INTO file_churn (${FILE_CHURN_PROVENANCE_COLUMNS})`,
    "(?,?,?,?,?,?,?,?,?)",
    (r, v) => {
      pushFileChurnValues(r, v);
      v.push(source);
    },
  );
}

function insertChurnCopy(
  db: CodemapDatabase,
  table: "file_churn_ingest" | "file_churn_legacy",
  rows: FileChurnRow[],
  /** The staging copy lets a newer legacy value win over a stale one. */
  conflict: "" | " OR REPLACE" = "",
) {
  batchInsert(
    db,
    rows,
    `INSERT${conflict} INTO ${table} (${FILE_CHURN_COLUMNS})`,
    "(?,?,?,?,?,?,?,?)",
    pushFileChurnValues,
  );
}

/**
 * Fill `file_churn` gaps from the user-ingested copy. One rule: **manual rows
 * fill gaps and never override.**
 *
 * `file_churn_ingest` is user data (survives `dropAll()`, like query_baselines
 * / coverage). `INSERT OR IGNORE` keys on the `file_churn` PK, so every path a
 * derived writer filled — git, config `churn.file`, golden seed — keeps its
 * derived row, and a hand-ingested value appears (tagged `source = 'manual'`)
 * only where nothing derived exists: an untracked file, a non-git project, or a
 * pass whose git log failed.
 *
 * Callers run this after every derived write (`replaceFileChurn` /
 * `mergeFileChurnForPaths` already do) and on the passes that write no derived
 * rows at all (git absent, git log unusable). A derived write replaces the row
 * first, so a path that later gains git history switches to derived.
 *
 * The preserved copy is never pruned against the current `files` snapshot — a
 * thin or empty pass (narrowed include globs, empty checkout) must not destroy
 * rows the user ingested by hand. Paths this pass does not index are filtered
 * here instead, so a later pass with the file back in scope fills them again.
 */
export function fillIngestedChurnGaps(db: CodemapDatabase) {
  db.run(
    `INSERT OR IGNORE INTO file_churn (${FILE_CHURN_PROVENANCE_COLUMNS}) SELECT ${FILE_CHURN_COLUMNS}, 'manual' FROM file_churn_ingest WHERE file_path IN (SELECT path FROM files)`,
  );
}

/**
 * Outcome of {@link adoptLegacyIngestedChurn}: `ok: false` means the rebuild
 * must stop before `dropAll()`, and nothing was written.
 */
export type AdoptLegacyChurnResult =
  | { ok: true }
  | {
      ok: false;
      /** Recovery message shown verbatim; nothing was written. */
      error: string;
    };

/** Recovery text for a legacy index whose churn rows nothing can recompute. */
export function legacyChurnRefusalMessage(rowCount: number): string {
  const one = rowCount === 1;
  const them = one ? "it" : "them";
  return `this index holds ${rowCount} churn row${one ? "" : "s"} from an older version that may include manually ingested data, and the churn refresh this rebuild runs (Git history, or a configured \`churn.file\`) produces no row for ${them}. Nothing was dropped. Keep your churn JSON (or a copy of the values you ingested) first, then re-run \`codemap --full --discard-legacy-churn\` to drop ${them} and \`codemap ingest-churn <your file>\` to restore the values you ingested by hand.`;
}

/**
 * Preserve provable user churn before a rebuild drops `file_churn`, or stop the
 * rebuild when provenance is unknowable.
 *
 * A v41 index that records `file_churn.source` is exact: copy only rows tagged
 * `manual` that the preserved set is missing, before `dropAll()` removes them.
 * No guessing and no probe — a Git/config row never becomes user data.
 *
 * A legacy index without the column (pre-#380 v40, or a dev v41 built before
 * provenance) cannot say who wrote a row, so no row is ever classified or
 * adopted: promoting a Git-recomputable row would turn derived churn into
 * permanent user data, and `dropAll()` would silently destroy a hand-ingested
 * one. The rebuild therefore proceeds only when the derived refresh it runs
 * **produces a row for every** legacy `file_churn.file_path` — the caller
 * computes those paths without writing (`previewDerivedFileChurn`). Tracked-path
 * membership is not the test: a file only staged in the Git index, or one whose
 * commits all predate `churn.since`, is tracked yet yields no derived row, so
 * its legacy value would be dropped with nothing to replace it. Otherwise it
 * returns `{ ok: false }` with a recovery message and writes nothing, so the
 * caller stops before `dropAll()`. `discardLegacyChurn` is the explicit opt-out:
 * it proceeds, adopts nothing, and clears `file_churn_legacy` first and
 * unconditionally — in every schema state, so a rebuild killed after
 * `dropAll()`/`createTables()` cannot promote a discarded set later.
 *
 * Passing the gate only means the preview *expects* a replacement, so the rows
 * are then copied into `file_churn_legacy` ({@link restoreLegacyFileChurn}): the
 * refresh that follows can still disagree with the preview, and any row it does
 * not rewrite is promoted to preserved user data instead of being dropped (#398).
 */
export function adoptLegacyIngestedChurn(
  db: CodemapDatabase,
  options: {
    /**
     * Paths the derived churn refresh this rebuild runs produces a row for,
     * computed without writing. A legacy row is safe to drop only when its path
     * is in here; an absent set means nothing is recomputable. May be a thunk, so
     * an ordinary rebuild spawns no extra process.
     */
    derivedPaths?: Set<string> | (() => Set<string>);
    /** `--discard-legacy-churn`: drop legacy rows instead of stopping. */
    discardLegacyChurn?: boolean;
  },
): AdoptLegacyChurnResult {
  // The user answered for good: drop any staged set first and unconditionally,
  // before every early return below. A rebuild killed after `dropAll()` /
  // `createTables()` leaves `file_churn_legacy` populated (it survives
  // `dropAll`) with `file_churn` empty and already carrying `source`, so no
  // branch below would reach the discard again — and the refresh that follows
  // would promote the discarded rows into permanent manual data.
  if (options.discardLegacyChurn) clearStagedLegacyFileChurn(db);
  // Fresh DB (first full index) or a just-dropped one: nothing to adopt.
  if (!hasTable(db, "meta") || !hasTable(db, "file_churn")) {
    return { ok: true };
  }
  // A row answers `{ "1": 1 }`; a miss answers `null` under `bun:sqlite` and
  // `undefined` under `better-sqlite3` (src/sqlite-db.ts), so test truthiness
  // instead of comparing against either runtime's miss value.
  const hasProvenance = Boolean(
    db
      .query(
        "SELECT 1 FROM pragma_table_info('file_churn') WHERE name = 'source'",
      )
      .get(),
  );
  if (hasProvenance) {
    ensureFileChurnIngestTable(db);
    db.run(
      `INSERT OR IGNORE INTO file_churn_ingest (${FILE_CHURN_COLUMNS}) SELECT ${FILE_CHURN_COLUMNS} FROM file_churn WHERE source = 'manual'`,
    );
    return { ok: true };
  }
  // Legacy rows carry no provenance: never classify, never adopt. The derived
  // rows are computed only when there are rows to judge and the user has not
  // opted out, so an ordinary full rebuild spawns no extra process.
  const legacy = db
    .query<FileChurnRow>(`SELECT ${FILE_CHURN_COLUMNS} FROM file_churn`)
    .all();
  if (legacy.length === 0) return { ok: true };
  // Already cleared above, in every schema state.
  if (options.discardLegacyChurn) return { ok: true };
  const derived =
    typeof options.derivedPaths === "function"
      ? options.derivedPaths()
      : (options.derivedPaths ?? new Set<string>());
  const unrecomputable = legacy.filter((r) => !derived.has(r.file_path)).length;
  if (unrecomputable > 0) {
    return { ok: false, error: legacyChurnRefusalMessage(unrecomputable) };
  }
  // The preview above judged paths against the index snapshot that is about to
  // be replaced, so the refresh can still disagree with it (an include rule
  // drops a previewed path, `churn.file` becomes unreadable, `git log` fails).
  // Copy the rows aside first; `restoreLegacyFileChurn` promotes whatever the
  // refresh does not rewrite, so a mismatch can never lose data.
  stageLegacyFileChurn(db, legacy);
  return { ok: true };
}

function hasTable(db: CodemapDatabase, name: string): boolean {
  // A row answers `{ "1": 1 }`; a miss answers `null` under `bun:sqlite` and
  // `undefined` under `better-sqlite3` (src/sqlite-db.ts), so test truthiness.
  return Boolean(
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name),
  );
}

/** Copy `rows` into the staging table, replacing any left by an earlier run. */
function stageLegacyFileChurn(db: CodemapDatabase, rows: FileChurnRow[]): void {
  if (!hasTable(db, "file_churn_legacy")) db.run(FILE_CHURN_LEGACY_DDL);
  insertChurnCopy(db, "file_churn_legacy", rows, " OR REPLACE");
}

function clearStagedLegacyFileChurn(db: CodemapDatabase): void {
  if (!hasTable(db, "file_churn_legacy")) return;
  db.run("DELETE FROM file_churn_legacy");
}

/**
 * Promote staged legacy churn the derived refresh did not replace, then empty
 * the staging area.
 *
 * `adoptLegacyIngestedChurn` copies a pre-#380 `file_churn` aside before a
 * rebuild drops it, because the gate's preview and the refresh that follows can
 * disagree: the re-indexed `include` may no longer list a previewed path, the
 * configured `churn.file` may become unreadable, or `git log` may fail. A staged
 * row with **no `file_churn` row after the refresh** was not replaced, so it
 * becomes preserved user data (`file_churn_ingest`, tagged `manual` by the gap
 * fill) instead of vanishing. A path the refresh covered — derived or manual
 * gap fill — keeps that row and the staged copy is dropped.
 *
 * Promotion is filtered by the gap fill, not here: a path a thinned index no
 * longer lists stays in the preserved set and reappears when it is in scope
 * again, the same rule manual ingests follow. Returns the number of rows the
 * staging area held.
 */
export function restoreLegacyFileChurn(db: CodemapDatabase): number {
  if (!hasTable(db, "file_churn_legacy")) return 0;
  const staged =
    db.query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn_legacy").get()
      ?.n ?? 0;
  if (staged === 0) return 0;
  ensureFileChurnIngestTable(db);
  const persist = db.transaction(() => {
    db.run(
      `INSERT OR IGNORE INTO file_churn_ingest (${FILE_CHURN_COLUMNS}) SELECT ${FILE_CHURN_COLUMNS} FROM file_churn_legacy WHERE file_path NOT IN (SELECT file_path FROM file_churn)`,
    );
    db.run("DELETE FROM file_churn_legacy");
    fillIngestedChurnGaps(db);
  });
  persist();
  return staged;
}

/**
 * Create the preserved table on a pre-#380 schema — this table alone.
 *
 * A full `createTables()` would be wrong here: it runs every current
 * `CREATE TABLE` / `CREATE INDEX` against a schema that is still legacy, so any
 * statement naming a column that index lacks aborts the rebuild before
 * `dropAll()` can repair it.
 */
function ensureFileChurnIngestTable(db: CodemapDatabase): void {
  if (hasTable(db, "file_churn_ingest")) return;
  db.run(FILE_CHURN_INGEST_DDL);
}

/**
 * Replace the preserved user-ingested churn set, then refresh its manual rows
 * in `file_churn`.
 *
 * `codemap ingest-churn` replaces the whole ingested set (matching the pre-#380
 * replace semantics) so re-ingesting a smaller file list leaves no stale
 * manual rows. Only rows tagged `source = 'manual'` are deleted from
 * `file_churn`; Git/config rows are never touched. The gap fill then writes the
 * new values for every indexed path no derived writer covers, so re-ingesting
 * updated metrics shows up immediately instead of waiting for the next index
 * pass.
 */
export function replaceIngestedFileChurn(
  db: CodemapDatabase,
  rows: FileChurnRow[],
) {
  const persist = db.transaction(() => {
    db.run("DELETE FROM file_churn_ingest");
    insertChurnCopy(db, "file_churn_ingest", rows);
    db.run("DELETE FROM file_churn WHERE source = 'manual'");
    fillIngestedChurnGaps(db);
  });
  persist();
}

/**
 * Replace derived churn rows (full-rebuild git / config ingest, golden
 * seed-file-churn).
 *
 * Only derived rows are deleted (`source <> 'manual'`), so manual gap fills for
 * untracked paths survive a derived refresh. The derived rows are inserted with
 * `INSERT OR REPLACE`, so a derived row wins over a manual row for the same
 * path. Gaps left by the derived write are filled from the preserved copy
 * (`fillIngestedChurnGaps`). `source` is required for the same reason as
 * `insertFileChurn`.
 */
export function replaceFileChurn(
  db: CodemapDatabase,
  rows: FileChurnRow[],
  source: DerivedChurnSource,
) {
  const persist = db.transaction(() => {
    db.run("DELETE FROM file_churn WHERE source <> 'manual'");
    insertFileChurn(db, rows, source);
    fillIngestedChurnGaps(db);
  });
  persist();
}

/** `meta` key: last `HEAD` when `file_churn` was refreshed (idle skip). */
export const META_CHURN_INDEXED_COMMIT = "churn_indexed_commit";
/** `meta` key: `halfLifeDays|since` fingerprint for idle skip after config changes. */
export const META_CHURN_CONFIG_FINGERPRINT = "churn_config_fingerprint";

/**
 * Replace derived churn rows for `scopePaths` only; other paths are unchanged.
 *
 * Each scoped path loses its derived row and is re-inserted, so a scoped path
 * that produced no derived row gets the manual gap fill instead — the same rule
 * as a full pass, applied to the scope. A manual row at a scoped path is left
 * alone unless the derived write covers it (`INSERT OR REPLACE`). `source` is
 * required for the same reason as `insertFileChurn`.
 */
export function mergeFileChurnForPaths(
  db: CodemapDatabase,
  rows: FileChurnRow[],
  scopePaths: Iterable<string>,
  source: DerivedChurnSource,
) {
  const persist = db.transaction(() => {
    for (const p of scopePaths) {
      db.run(
        "DELETE FROM file_churn WHERE file_path = ? AND source <> 'manual'",
        [p],
      );
    }
    insertFileChurn(db, rows, source);
    fillIngestedChurnGaps(db);
  });
  persist();
}

/**
 * Delete every derived churn row, keeping the preserved manual set.
 *
 * Used by the passes with no derived source at all — a checkout that is no
 * longer a Git repository, `git` unresolvable, or a `churn.file` that was
 * removed — where a full refresh can never reproduce the rows a previous Git
 * **or** config pass wrote. Keeping them would feed stale churn to
 * `churn-complexity-hotspots` forever, and `INSERT OR IGNORE` gap fills could
 * never apply a preserved value for the same path. `replaceFileChurn` performs
 * the same delete before its own insert.
 */
export function clearDerivedFileChurn(db: CodemapDatabase) {
  db.run("DELETE FROM file_churn WHERE source <> 'manual'");
}

/**
 * Drop churn rows whose `file_path` is no longer indexed (derived rows and
 * manual gap fills alike).
 *
 * Deliberately does **not** prune `file_churn_ingest`: user data must survive a
 * thin pass. The gap fill filters to indexed paths instead (see
 * `fillIngestedChurnGaps`), so a later pass with the file back in scope
 * restores its manual row.
 */
export function pruneFileChurnOrphans(db: CodemapDatabase) {
  db.run(
    "DELETE FROM file_churn WHERE file_path NOT IN (SELECT path FROM files)",
  );
}

/**
 * One row per leaf parameter binding, ordered by position. Owner-kind
 * lets `(file_path, owner_name, owner_kind)` disambiguate same-name
 * functions vs methods.
 */
export interface FunctionParamRow {
  file_path: string;
  owner_name: string;
  /** 'function' / 'method' / 'arrow' / 'constructor' / 'getter' / 'setter'. */
  owner_kind: string;
  /** 0-based index in the params array. */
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

/**
 * Test suite block — describe / it / test / suite / context with
 * skip/only/todo flags. parent_suite_id stays NULL in the worker output;
 * the orchestrator resolves it after bulk insert (or queries use the
 * line range to infer parent).
 */
export interface TestSuiteRow {
  file_path: string;
  name: string;
  kind: "describe" | "it" | "test" | "suite" | "context";
  line_start: number;
  line_end: number;
  /** Index into the per-file rows array — orchestrator resolves to row id. */
  parent_index: number | null;
  is_skipped: number;
  is_only: number;
  is_todo: number;
  framework: "vitest" | "jest" | "bun-test" | "node-test" | "mocha" | "unknown";
}

export function insertTestSuites(db: CodemapDatabase, rows: TestSuiteRow[]) {
  if (!rows.length) return;
  // Insert in a single transaction; rowids are sequential so the
  // parent_index → real id mapping is `firstId + parent_index`.
  const firstIdRow = db
    .query<{ seq: number | null }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'test_suites'",
    )
    .get();
  const firstId = (firstIdRow?.seq ?? 0) + 1;
  batchInsert(
    db,
    rows,
    "INSERT INTO test_suites (file_path, name, kind, line_start, line_end, parent_suite_id, is_skipped, is_only, is_todo, framework)",
    "(?,?,?,?,?,?,?,?,?,?)",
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
        r.framework,
      ),
  );
}

/** Operational signal — console.log / debugger / throw / process.env. */
export interface RuntimeMarkerRow {
  file_path: string;
  kind: "console" | "debugger" | "throw" | "process-env";
  line_start: number;
  column_start: number;
  column_end: number;
  /** Qualifier — method name for console, env-var name for process-env, expression text for throw, NULL for debugger. */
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

/** Resolved re-export chain — bindings-engine and ad-hoc SQL share this. */
export interface ReExportChainRow {
  from_file: string;
  from_name: string;
  to_file: string;
  to_name: string;
  hops: number;
  /** 1 if the walk could not establish a terminal binding. */
  truncated: number;
}

export function insertReExportChains(
  db: CodemapDatabase,
  rows: ReExportChainRow[],
) {
  batchInsert(
    db,
    rows,
    // persistReExportChains DELETEs all rows first. No conflicts → plain INSERT.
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

/** Per-file SCC assignment per Tarjan's algorithm. */
export interface ModuleCycleRow {
  file_path: string;
  cycle_id: number;
  cycle_size: number;
}

export function insertModuleCycles(
  db: CodemapDatabase,
  rows: ModuleCycleRow[],
) {
  batchInsert(
    db,
    rows,
    // persistModuleCycles DELETEs all rows first. No conflicts → plain INSERT.
    "INSERT INTO module_cycles (file_path, cycle_id, cycle_size)",
    "(?,?,?)",
    (r, v) => v.push(r.file_path, r.cycle_id, r.cycle_size),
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

/**
 * Per-specifier row for `import { foo, bar as baz }` / `import foo from 'mod'`
 * / `import * as ns from 'mod'`. Side-effect imports (`import "mod"`) emit one
 * `kind='side-effect'` row (no binding names). JOIN to `imports` by
 * (file_path, line, source) when the import statement's other fields are needed.
 */
export interface ImportSpecifierRow {
  file_path: string;
  source: string;
  line: number;
  /** 0-based byte column of the local binding token start (per [R.6]). */
  column_start: number;
  column_end: number;
  /** Name as written in the source module (`foo` in `import { foo as bar }`); equals `local_name` when no alias. */
  imported_name: string;
  /** 1-based line and 0-based column of the original named import token. */
  imported_line?: number | null;
  imported_column?: number | null;
  /** Name as bound locally (`bar` in `import { foo as bar }`); equals `imported_name` when no alias. For default + namespace imports, this is the binding name. */
  local_name: string;
  kind: "named" | "default" | "namespace" | "side-effect";
  is_type_only: number;
  /** Index into the parallel `imports[]` array for this file; resolved to `import_id` at insert. */
  import_index: number;
  /** 0-based byte column where this specifier starts (including `type`). */
  specifier_column_start?: number | null;
  /** 0-based byte column one past this specifier's local token. */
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

/**
 * Property / method signature on an interface or object-literal type.
 * `symbol_name` references the parent `symbols.name`; `type` is null when
 * the parser can't reconstruct the annotation.
 */
export interface TypeMemberRow {
  file_path: string;
  symbol_name: string;
  name: string;
  type: string | null;
  is_optional: number;
  is_readonly: number;
}

export function insertTypeMembers(
  db: CodemapDatabase,
  members: TypeMemberRow[],
) {
  batchInsert(
    db,
    members,
    "INSERT INTO type_members (file_path, symbol_name, name, type, is_optional, is_readonly)",
    "(?,?,?,?,?,?)",
    (m, v) =>
      v.push(
        m.file_path,
        m.symbol_name,
        m.name,
        m.type,
        m.is_optional,
        m.is_readonly,
      ),
  );
}

/** One extends/implements edge from a class or interface symbol. */
export interface TypeHeritageRow {
  id?: number;
  child_file_path: string;
  child_name: string;
  child_kind: string;
  child_line_start: number;
  child_scope_local_id?: number;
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
      child_file_path, child_name, child_kind, child_line_start, child_scope_local_id, relation,
      base_simple_name, base_qualified_name, base_file_path, base_symbol_id,
      resolution_kind, type_args
    )`,
    "(?,?,?,?,?,?,?,?,?,?,?,?)",
    (r, v) =>
      v.push(
        r.child_file_path,
        r.child_name,
        r.child_kind,
        r.child_line_start,
        r.child_scope_local_id ?? 0,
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

/**
 * Snapshot of a `query --recipe <id>` (or ad-hoc SQL) result, captured by
 * `--save-baseline` and replayed by `--baseline`. `rows_json` is the
 * canonical JSON.stringify of the row array — set-diff happens in JS by
 * stringifying current rows and comparing membership.
 */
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
  // bun:sqlite returns null for misses; better-sqlite3 returns undefined. Coerce here.
  return (
    db
      .query<QueryBaselineRow>(
        `SELECT name, recipe_id, sql, rows_json, row_count, git_ref, created_at
       FROM query_baselines WHERE name = ?`,
      )
      .get(name) ?? undefined
  );
}

/** Lightweight metadata view of every saved baseline (omits `rows_json`). */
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

/** @returns true if a baseline with that name was deleted. */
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
