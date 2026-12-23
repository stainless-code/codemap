/**
 * Post-index heuristic call edges.
 *
 * Two passes over the substrate, both tagged `provenance = 'heuristic'` so
 * Moat-A surfaces exclude them by default:
 *
 * 1. JSX parent→child composition (`components` + `jsx_elements`).
 * 2. EventEmitter dispatch (`evented_calls`): a matching `.emit` site calls
 *    every handler registered for the same event name on the same receiver.
 *
 * Matching for pass 2 stays conservative — see
 * `docs/architecture.md` § `calls` for the documented limits:
 *
 * - same-file receivers bind to the same declaration (`receiver_key`: the
 *   declaring scope for locals, the enclosing class for `this.x`), so
 *   `this.events` in two classes or a local `emitter` in two functions are
 *   different emitters;
 * - across files both call sites must import the same `imported_name` from the
 *   same resolved module, and the receiver root must *be* that import (a
 *   shadowing local never matches), with the module exporting the binding —
 *   including `export default bus` and `export { local as bus }`;
 * - the event name is equal after resolving string literals and `const`
 *   initializers visible from the call site's scope at parse time;
 * - the handler is an identifier bound to a function-shaped declaration or
 *   import (in the registration's scope) or an inline function attributed to
 *   its enclosing caller — an inline handler registered at module scope has
 *   no named caller and no edge target, and a registrar self-loop is
 *   dropped. Identifier handlers registered at module scope still target
 *   their handler symbol.
 *
 * Edges are filed under the emitting file (the call site), like JSX edges are
 * filed under the file that renders the child.
 */
import { CALLS_AST_ONLY_SQL, deleteHeuristicCalls, insertCalls } from "../db";
import type { CallRow, CodemapDatabase } from "../db";

/** Cap synthetic edges per file to limit false-positive fan-out. */
const MAX_HEURISTIC_EDGES_PER_FILE = 32;

interface HeuristicEdgeRow {
  file_path: string;
  caller_name: string;
  caller_scope: string;
  callee_name: string;
  line_start: number;
  column_start: number;
  column_end: number;
}

export interface SynthesizeCallbackCallsResult {
  jsxEdges: number;
  emitterEdges: number;
  skippedDuplicate: number;
}

export function synthesizeCallbackCalls(
  db: CodemapDatabase,
  options?: { filePaths?: readonly string[] },
): SynthesizeCallbackCallsResult {
  const requested =
    options?.filePaths && options.filePaths.length > 0
      ? options.filePaths
      : undefined;

  // Scoped re-runs must recompute every edge *filed under* a file whose
  // heuristic rows they delete. Registration changes reach emitting files
  // through a surviving pair, so those emit files join the affected set and
  // are then rebuilt in full — otherwise the untouched handlers of an
  // emitting file would lose their edges.
  const affected = requested
    ? resolveAffectedEmitters(db, requested)
    : undefined;
  deleteHeuristicCalls(db, affected);

  const perFile = new Map<string, number>();
  // One shared `seen` set: JSX and emitter passes can produce the same
  // (file, scope, callee) key, and the second row would duplicate the first.
  const seen = new Set<string>();
  const jsx = dedupeEdges(
    loadJsxComponentEdges(db, affected),
    db,
    perFile,
    seen,
  );
  const emitter = dedupeEdges(
    loadEmitterHandlerEdges(db, affected),
    db,
    perFile,
    seen,
  );
  const insert = [...jsx.insert, ...emitter.insert];
  if (insert.length > 0) insertCalls(db, insert);

  return {
    jsxEdges: jsx.insert.length,
    emitterEdges: emitter.insert.length,
    skippedDuplicate: jsx.skippedDuplicate + emitter.skippedDuplicate,
  };
}

/**
 * Emitting files whose heuristic rows a scoped run must rebuild: the requested
 * files themselves, plus every file that emits an event a requested file
 * registers a handler for.
 */
function resolveAffectedEmitters(
  db: CodemapDatabase,
  requested: readonly string[],
): string[] {
  const placeholders = requested.map(() => "?").join(",");
  const rows = db
    .query<{ file_path: string }>(
      `${registrationCte()}
       SELECT DISTINCT emit.file_path AS file_path
       FROM evented_calls emit
       JOIN regs reg ON ${EMITTER_PAIR_SQL}
       WHERE emit.method = 'emit'
         AND reg.file_path IN (${placeholders})`,
    )
    .all(MAX_HEURISTIC_EDGES_PER_FILE, ...requested) as { file_path: string }[];

  const affected = new Set(requested);
  for (const row of rows) affected.add(row.file_path);
  return [...affected];
}

/**
 * Registration side of the join, pre-narrowed to statically usable rows and
 * capped per (event, file, receiver) group. The cap bounds the join *input*:
 * a common event name with thousands of same-receiver registrations would
 * otherwise produce an N×M pair set that the per-file budget discards anyway.
 */
function registrationCte(): string {
  return `WITH regs AS (
    SELECT * FROM (
      SELECT
        id,
        file_path,
        receiver_key,
        receiver_import,
        event_name,
        handler_name,
        handler_kind,
        caller_name,
        line_start,
        column_start,
        ROW_NUMBER() OVER (
          PARTITION BY event_name, file_path, receiver_key
          ORDER BY line_start, column_start
        ) AS reg_rank
      FROM evented_calls
      WHERE method IN ('on', 'addListener', 'once', 'prependListener')
        AND handler_kind IS NOT NULL
        -- Only inline handlers need a named caller to attribute the edge to:
        -- a module-scope inline handler has none. Module-scope *identifier*
        -- handlers still target their handler symbol, so they are kept.
        AND NOT (
          handler_kind = 'inline'
          AND caller_name = '<module>'
        )
        AND (
          handler_kind = 'inline'
          OR EXISTS (
            SELECT 1 FROM symbols handler_symbol
            WHERE handler_symbol.file_path = evented_calls.file_path
              AND handler_symbol.name = evented_calls.handler_name
              AND handler_symbol.kind IN ('function', 'const', 'let', 'var')
          )
          OR EXISTS (
            SELECT 1 FROM import_specifiers handler_import
            WHERE handler_import.file_path = evented_calls.file_path
              AND handler_import.local_name = evented_calls.handler_name
              AND handler_import.is_type_only = 0
          )
        )
    )
    WHERE reg_rank <= ?
  )`;
}

function loadJsxComponentEdges(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): HeuristicEdgeRow[] {
  const fileClause =
    filePaths && filePaths.length > 0
      ? `AND comp.file_path IN (${filePaths.map(() => "?").join(",")})`
      : "";
  // `<Sidebar.Tab>` renders the component `Tab`.
  const rendered = `CASE WHEN je.namespace_prefix IS NULL THEN je.component_name
    ELSE substr(je.component_name, length(je.namespace_prefix) + 2) END`;
  const sql = `
    SELECT
      comp.file_path AS file_path,
      comp.name AS caller_name,
      comp.name AS caller_scope,
      ${rendered} AS callee_name,
      je.line_start AS line_start,
      je.column_start AS column_start,
      je.column_end AS column_end
    FROM components comp
    JOIN symbols host ON host.file_path = comp.file_path
      AND host.name = comp.name
      AND host.kind IN ('function', 'const', 'class')
    JOIN jsx_elements je ON je.file_path = comp.file_path
      AND je.line_start >= host.line_start
      AND je.line_start <= host.line_end
      AND je.is_lowercase = 0
      AND je.is_fragment = 0
      AND ${rendered} != comp.name
    JOIN components child_comp ON child_comp.name = ${rendered}
      AND (
        child_comp.file_path = comp.file_path
        OR EXISTS (
          SELECT 1 FROM imports imp
          WHERE imp.file_path = comp.file_path
            AND imp.resolved_path = child_comp.file_path
        )
      )
    WHERE 1=1
    ${fileClause}
    ORDER BY comp.file_path, je.line_start
  `;
  return db
    .query<HeuristicEdgeRow>(sql)
    .all(...(filePaths ?? [])) as HeuristicEdgeRow[];
}

/**
 * The emit ↔ registration relationship, shared by the affected-set query and
 * the edge query. `regs` is the capped registration CTE from
 * `registrationCte()`.
 *
 * Same-file: both rows carry the same `receiver_key`, which is qualified by
 * the receiver's declaring scope (or enclosing class for `this.x`). Across
 * files: both receivers must be bare imports of the same `imported_name` from
 * the same resolved module, and that module must export the binding — matched
 * through `exports` so `export default bus` and `export { local as bus }`
 * resolve to the underlying symbol.
 */
const EMITTER_PAIR_SQL = `
    emit.event_name = reg.event_name
   AND (reg.handler_kind <> 'inline' OR reg.caller_name <> emit.caller_name)
   AND (
          (reg.file_path = emit.file_path AND reg.receiver_key = emit.receiver_key)
       OR (
          reg.file_path <> emit.file_path
          AND emit.receiver_import IS NOT NULL
          AND reg.receiver_import IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM import_specifiers ri
            JOIN imports rimp ON rimp.id = ri.import_id
            JOIN import_specifiers ei
              ON ei.file_path = emit.file_path
             AND ei.local_name = emit.receiver_import
             AND ei.imported_name = ri.imported_name
             AND ei.is_type_only = 0
            JOIN imports eimp ON eimp.id = ei.import_id
            WHERE ri.file_path = reg.file_path
              AND ri.local_name = reg.receiver_import
              AND ri.is_type_only = 0
              AND rimp.is_type_only = 0
              AND rimp.resolved_path IS NOT NULL
              AND eimp.resolved_path = rimp.resolved_path
              AND EXISTS (
                SELECT 1 FROM symbols export_symbol
                WHERE export_symbol.file_path = rimp.resolved_path
                  AND export_symbol.parent_name IS NULL
                  AND export_symbol.kind IN ('function', 'const', 'let', 'var', 'class')
                  AND (
                    export_symbol.is_exported = 1
                 OR export_symbol.is_default_export = 1
                  )
                  AND export_symbol.name IN (
                    ri.imported_name,
                    COALESCE(
                      (
                        SELECT ex.re_export_imported_name FROM exports ex
                        WHERE ex.file_path = rimp.resolved_path
                          AND ex.is_re_export = 0
                          AND ex.local_line IS NOT NULL
                          AND (
                            ex.name = ri.imported_name
                         OR (ri.imported_name = 'default' AND ex.is_default = 1)
                          )
                        LIMIT 1
                      ),
                      ri.imported_name
                    )
                  )
              )
          )
        )
   )
`;

/**
 * Emit sites joined to matching registrations on `event_name`, capped per emit
 * site so one emit matching many registrations across files cannot fan out
 * unboundedly before the per-file budget applies.
 */
function loadEmitterHandlerEdges(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): HeuristicEdgeRow[] {
  const scoped = filePaths && filePaths.length > 0;
  const placeholders = scoped ? filePaths.map(() => "?").join(",") : "";
  // One IN list only: the affected set is already resolved, so the query
  // never binds the file list twice (halving SQLite's variable budget).
  const emitClause = scoped ? `AND emit.file_path IN (${placeholders})` : "";
  const sql = `
    ${registrationCte()},
    pairs AS (
      SELECT
        emit.file_path AS file_path,
        emit.caller_name AS caller_name,
        emit.caller_scope AS caller_scope,
        COALESCE(reg.handler_name, reg.caller_name) AS callee_name,
        emit.line_start AS line_start,
        emit.column_start AS column_start,
        emit.column_end AS column_end,
        ROW_NUMBER() OVER (
          PARTITION BY emit.id
          ORDER BY reg.file_path, reg.line_start, reg.column_start
        ) AS emit_rank
      FROM evented_calls emit
      JOIN regs reg ON ${EMITTER_PAIR_SQL}
      WHERE emit.method = 'emit'
      ${emitClause}
    )
    SELECT
      file_path, caller_name, caller_scope, callee_name,
      line_start, column_start, column_end
    FROM pairs
    WHERE emit_rank <= ?
    ORDER BY file_path, line_start
  `;
  const bindValues: (string | number)[] = [MAX_HEURISTIC_EDGES_PER_FILE];
  if (scoped) bindValues.push(...filePaths);
  bindValues.push(MAX_HEURISTIC_EDGES_PER_FILE);
  return db
    .query<HeuristicEdgeRow>(sql)
    .all(...bindValues) as HeuristicEdgeRow[];
}

function dedupeEdges(
  rows: HeuristicEdgeRow[],
  db: CodemapDatabase,
  perFile: Map<string, number>,
  seen: Set<string>,
): { insert: CallRow[]; skippedDuplicate: number } {
  const insert: CallRow[] = [];
  let skippedDuplicate = 0;

  for (const row of rows) {
    const count = perFile.get(row.file_path) ?? 0;
    if (count >= MAX_HEURISTIC_EDGES_PER_FILE) continue;

    const edgeKey = `${row.file_path}\0${row.caller_scope}\0${row.callee_name}`;
    if (seen.has(edgeKey)) {
      skippedDuplicate++;
      continue;
    }

    if (astCallExists(db, row)) {
      skippedDuplicate++;
      continue;
    }

    seen.add(edgeKey);
    insert.push({
      file_path: row.file_path,
      caller_name: row.caller_name,
      caller_scope: row.caller_scope,
      callee_name: row.callee_name,
      line_start: row.line_start,
      column_start: row.column_start,
      column_end: row.column_end,
      is_method_call: 0,
      is_constructor_call: 0,
      is_optional_chain: 0,
      is_optional_member: 0,
      provenance: "heuristic",
    });
    perFile.set(row.file_path, count + 1);
  }

  return { insert, skippedDuplicate };
}

function astCallExists(db: CodemapDatabase, row: HeuristicEdgeRow): boolean {
  const hit = db
    .query<{ n: number }>(
      `SELECT 1 AS n FROM calls
       WHERE file_path = ? AND caller_scope = ? AND callee_name = ?
         AND ${CALLS_AST_ONLY_SQL}
       LIMIT 1`,
    )
    .get(row.file_path, row.caller_scope, row.callee_name);
  return hit != null;
}
