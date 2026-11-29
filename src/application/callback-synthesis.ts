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
 * - the receiver is the same path in the same file, or — across files — the
 *   same imported binding of a module-level export (aliases allowed);
 * - the event name is equal after resolving string literals and same-file
 *   `const` initializers at parse time;
 * - the handler is a function symbol (same-file or imported) or an inline
 *   function, which is attributed to its enclosing caller.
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

  const emitterRows = loadEmitterHandlerEdges(db, requested);
  // A scoped re-run must also refresh edges filed under an out-of-scope
  // emitting file when one of its registrations was re-indexed.
  const affected = requested ? new Set(requested) : undefined;
  if (affected) {
    for (const row of emitterRows) affected.add(row.file_path);
  }
  const scope = affected ? [...affected] : undefined;

  deleteHeuristicCalls(db, scope);

  const perFile = new Map<string, number>();
  const jsx = dedupeEdges(loadJsxComponentEdges(db, scope), db, perFile);
  const emitter = dedupeEdges(emitterRows, db, perFile);
  const insert = [...jsx.insert, ...emitter.insert];
  if (insert.length > 0) insertCalls(db, insert);

  return {
    jsxEdges: jsx.insert.length,
    emitterEdges: emitter.insert.length,
    skippedDuplicate: jsx.skippedDuplicate + emitter.skippedDuplicate,
  };
}

function loadJsxComponentEdges(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): HeuristicEdgeRow[] {
  const fileClause =
    filePaths && filePaths.length > 0
      ? `AND comp.file_path IN (${filePaths.map(() => "?").join(",")})`
      : "";
  const sql = `
    SELECT
      comp.file_path AS file_path,
      comp.name AS caller_name,
      comp.name AS caller_scope,
      je.component_name AS callee_name,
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
      AND je.component_name != comp.name
    JOIN components child_comp ON child_comp.name = je.component_name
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
 * Emit sites joined to matching registrations on `event_name`.
 *
 * Receiver identity is the same flattened path in the same file, or — across
 * files — the same imported binding: both call sites import the same
 * `imported_name` from the same resolved module, and that module exports the
 * binding at module level. Locally aliased imports still match; member-path
 * receivers (`this.bus`) are same-file only.
 */
function loadEmitterHandlerEdges(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): HeuristicEdgeRow[] {
  const scoped = filePaths && filePaths.length > 0;
  const placeholders = scoped ? filePaths.map(() => "?").join(",") : "";
  const scopeClause = scoped
    ? `AND (emit.file_path IN (${placeholders}) OR reg.file_path IN (${placeholders}))`
    : "";
  const sql = `
    SELECT
      emit.file_path AS file_path,
      emit.caller_name AS caller_name,
      emit.caller_scope AS caller_scope,
      COALESCE(reg.handler_name, reg.caller_name) AS callee_name,
      emit.line_start AS line_start,
      emit.column_start AS column_start,
      emit.column_end AS column_end
    FROM evented_calls emit
    JOIN evented_calls reg
      ON emit.method = 'emit'
     AND reg.method IN ('on', 'addListener', 'once', 'prependListener')
     AND reg.event_name = emit.event_name
     AND reg.handler_kind IS NOT NULL
     AND (
          (reg.file_path = emit.file_path AND reg.receiver = emit.receiver)
       OR (
          reg.file_path <> emit.file_path
          AND EXISTS (
            SELECT 1
            FROM import_specifiers ri
            JOIN imports rimp ON rimp.id = ri.import_id
            JOIN import_specifiers ei
              ON ei.file_path = emit.file_path
             AND ei.local_name = emit.receiver
             AND ei.imported_name = ri.imported_name
             AND ei.is_type_only = 0
            JOIN imports eimp ON eimp.id = ei.import_id
            WHERE ri.file_path = reg.file_path
              AND ri.local_name = reg.receiver
              AND ri.is_type_only = 0
              AND rimp.is_type_only = 0
              AND rimp.resolved_path IS NOT NULL
              AND eimp.resolved_path = rimp.resolved_path
              AND EXISTS (
                SELECT 1 FROM symbols export_symbol
                WHERE export_symbol.file_path = rimp.resolved_path
                  AND export_symbol.name = ri.imported_name
                  AND export_symbol.is_exported = 1
                  AND export_symbol.parent_name IS NULL
                  AND export_symbol.kind IN ('function', 'const', 'let', 'var', 'class')
              )
          )
        )
     )
    WHERE (
        (reg.handler_kind = 'inline' AND reg.caller_name <> '<module>')
     OR (
        reg.handler_kind = 'identifier'
        AND (
          EXISTS (
            SELECT 1 FROM symbols handler_symbol
            WHERE handler_symbol.file_path = reg.file_path
              AND handler_symbol.name = reg.handler_name
              AND handler_symbol.kind IN ('function', 'const', 'let', 'var', 'method')
          )
          OR EXISTS (
            SELECT 1 FROM import_specifiers handler_import
            WHERE handler_import.file_path = reg.file_path
              AND handler_import.local_name = reg.handler_name
              AND handler_import.is_type_only = 0
          )
        )
      )
    )
    ${scopeClause}
    ORDER BY emit.file_path, emit.line_start
  `;
  const bindValues = scoped ? [...filePaths, ...filePaths] : [];
  return db
    .query<HeuristicEdgeRow>(sql)
    .all(...bindValues) as HeuristicEdgeRow[];
}

function dedupeEdges(
  rows: HeuristicEdgeRow[],
  db: CodemapDatabase,
  perFile: Map<string, number>,
): { insert: CallRow[]; skippedDuplicate: number } {
  const seen = new Set<string>();
  const insert: CallRow[] = [];
  let skippedDuplicate = 0;

  for (const row of rows) {
    const count = perFile.get(row.file_path) ?? 0;
    if (count >= MAX_HEURISTIC_EDGES_PER_FILE) continue;

    const edgeKey = `${row.file_path}\0${row.caller_scope}\0${row.callee_name}`;
    if (seen.has(edgeKey)) continue;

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
