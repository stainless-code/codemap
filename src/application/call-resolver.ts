/**
 * Phase-2 call resolution: bind callee names on `calls` rows using the same
 * import / scope / re-export logic as {@link resolveBindings}.
 */

import type { BindingRow, CodemapDatabase, UnresolvedCallRow } from "../db";
import { CALLS_AST_ONLY_SQL } from "../db";
import {
  deleteAllUnresolvedCalls,
  deleteUnresolvedCallsForFiles,
  insertUnresolvedCalls,
  setMeta,
  updateCallResolution,
} from "../db";
import {
  loadBindingIndexContext,
  mergedNamespaceOfSignature,
  resolveExportedSymbol,
  resolveNameAtSite,
  resolveNamespaceValueMember,
} from "./bindings-engine";
import type { BindingIndexContext } from "./bindings-engine";
import { createClassMembers } from "./class-members";
import type { ClassMembers } from "./class-members";
import { createLibraryImportCheck } from "./resolution-coverage";

export const META_UNRESOLVED_CALLS_RESIDUAL = "unresolved_calls_residual";

interface CallRowDb {
  id: number;
  file_path: string;
  caller_scope: string;
  callee_name: string;
  line_start: number;
  column_start: number;
  column_end: number;
  is_method_call: number;
  this_class_scope_id: number | null;
  this_is_static: number;
  callee_symbol_id: number | null;
  callee_resolution_kind: string | null;
}

/** Member / `this` chains: resolve the terminal identifier name. */
export function calleeBindingName(calleeName: string): string {
  if (!calleeName.includes(".")) return calleeName;
  const parts = calleeName.split(".");
  return parts[parts.length - 1] ?? calleeName;
}

export function scopeLocalIdForLine(
  db: CodemapDatabase,
  filePath: string,
  lineStart: number,
): number {
  const row = db
    .query<{ local_id: number }>(
      `SELECT local_id FROM scopes
       WHERE file_path = ? AND line_start <= ? AND line_end >= ?
       ORDER BY (line_end - line_start) ASC, local_id DESC
       LIMIT 1`,
    )
    .get(filePath, lineStart, lineStart);
  return row?.local_id ?? 0;
}

function isCallResolved(
  result: Pick<BindingRow, "resolved_symbol_id" | "resolution_kind">,
): boolean {
  if (result.resolved_symbol_id != null) return true;
  const kind = result.resolution_kind;
  return (
    kind === "imported" ||
    kind === "global" ||
    kind === "re-exported" ||
    kind === "same-file"
  );
}

interface ScopeSpanRow {
  local_id: number;
  line_start: number;
  line_end: number;
}

export const FILE_REFERENCES_SQL = `SELECT line_start, column_start, kind, scope_local_id FROM "references"
         WHERE file_path = ? AND is_write = 0 ORDER BY rowid`;

/**
 * Scope lookup with a single-entry cache: calls arrive grouped by file
 * (insertion order), so one file's references and scopes serve every
 * call in it and are dropped when the file changes. This replaces a
 * database round-trip per call, which scanned the file's references
 * each time — quadratic on a minified file with tens of thousands of
 * calls on one line (#491).
 */
class CallScopeLookup {
  private filePath: string | undefined;
  private refsByToken = new Map<string, number>();
  private spans: ScopeSpanRow[] = [];

  constructor(private readonly db: CodemapDatabase) {}

  /** The token's reference disambiguates scopes sharing a source line. */
  localIdFor(call: CallRowDb): number {
    if (call.file_path !== this.filePath) this.load(call.file_path);
    const kind = call.is_method_call ? "member" : "value";
    const hit = this.refsByToken.get(
      `${call.line_start}:${call.column_start}:${kind}`,
    );
    if (hit !== undefined) return hit;
    // Fallback mirrors scopeLocalIdForLine: innermost containing scope.
    let best: ScopeSpanRow | undefined;
    for (const span of this.spans) {
      if (
        span.line_start > call.line_start ||
        span.line_end < call.line_start
      ) {
        continue;
      }
      const spanLen = span.line_end - span.line_start;
      if (best === undefined) {
        best = span;
        continue;
      }
      const bestLen = best.line_end - best.line_start;
      if (
        spanLen < bestLen ||
        (spanLen === bestLen && span.local_id > best.local_id)
      ) {
        best = span;
      }
    }
    return best?.local_id ?? 0;
  }

  private load(filePath: string): void {
    this.filePath = filePath;
    this.refsByToken = new Map();
    for (const ref of this.db
      .query<{
        line_start: number;
        column_start: number;
        kind: string;
        scope_local_id: number;
      }>(FILE_REFERENCES_SQL)
      .all(filePath)) {
      const key = `${ref.line_start}:${ref.column_start}:${ref.kind}`;
      // First row wins, as the old per-call `.get()` returned the scan's first.
      if (!this.refsByToken.has(key)) {
        this.refsByToken.set(key, ref.scope_local_id);
      }
    }
    this.spans = this.db
      .query<ScopeSpanRow>(
        "SELECT local_id, line_start, line_end FROM scopes WHERE file_path = ?",
      )
      .all(filePath);
  }
}

/** `file\0name` of the names that `require` binds to a whole module. */
type ModuleNames = Map<string, { line: number; target: string }[]>;

function loadModuleNames(
  db: CodemapDatabase,
  filePaths: readonly string[] | undefined,
): ModuleNames {
  const scope = filePaths?.length
    ? "AND file_path IN (SELECT value FROM json_each(?))"
    : "";
  const rows = db
    .query<{ file_path: string; line: number; target: string; name: string }>(
      `SELECT i.file_path, i.line_number AS line, i.resolved_path AS target,
              substr(j.value, 6) AS name
       FROM imports i, json_each(i.specifiers) j
       WHERE i.kind = 'require' AND i.resolved_path IS NOT NULL
         AND i.is_type_only = 0 ${scope}`,
    )
    .all(...(scope ? [JSON.stringify(filePaths)] : []));
  const names: ModuleNames = new Map();
  for (const { file_path, name, line, target } of rows) {
    const key = `${file_path}\0${name}`;
    names.set(key, [...(names.get(key) ?? []), { line, target }]);
  }
  return names;
}

/**
 * The function that a bare call of a whole module reaches: what its `export =`
 * hands out. Only the call follows it, so the binding keeps the local name.
 */
function calledModuleExport(
  ctx: BindingIndexContext,
  moduleNames: ModuleNames,
  call: CallRowDb,
  binding: Pick<BindingRow, "resolved_symbol_id" | "resolution_kind">,
): { id: number } | undefined {
  const name = call.callee_name;
  const target =
    namespaceTarget(ctx, call.file_path, name, binding) ??
    requireTarget(ctx, moduleNames, call.file_path, name, binding);
  if (!target) return undefined;
  const symbol = resolveExportedSymbol(ctx, target, "default")?.symbol;
  return symbol?.id === undefined ? undefined : { id: symbol.id };
}

/** `import * as name from "…"` */
function namespaceTarget(
  ctx: BindingIndexContext,
  filePath: string,
  name: string,
  binding: Pick<BindingRow, "resolved_symbol_id" | "resolution_kind">,
): string | null | undefined {
  if (binding.resolution_kind !== "imported") return undefined;
  if (binding.resolved_symbol_id != null) return undefined;
  const imported = ctx.importsByFile.get(filePath)?.get(name);
  return imported?.imported_name === "*" ? imported.resolved_path : undefined;
}

/** `const name = require("…")`, or `import name = require("…")`. */
function requireTarget(
  ctx: BindingIndexContext,
  moduleNames: ModuleNames,
  filePath: string,
  name: string,
  binding: Pick<BindingRow, "resolved_symbol_id" | "resolution_kind">,
): string | undefined {
  const bound = moduleNames.get(`${filePath}\0${name}`);
  if (!bound) return undefined;
  if (binding.resolved_symbol_id == null) {
    // `import =` declares no symbol, so nothing else may answer for the name.
    return binding.resolution_kind === "unresolved"
      ? bound[0]?.target
      : undefined;
  }
  const declaration = ctx.symbolsById(binding.resolved_symbol_id);
  if (declaration?.file_path !== filePath) return undefined;
  // The formatter may put `require(…)` on the line below the name.
  return bound.find(
    ({ line }) =>
      line === declaration.line_start || line === declaration.line_start + 1,
  )?.target;
}

type LibraryNames = ReturnType<typeof createLibraryNames>;

/** Tells whether a name in a file was imported or required from a library. */
function createLibraryNames(
  db: CodemapDatabase,
  { importsByFile, symbolsById }: BindingIndexContext,
) {
  const isLibraryImport = createLibraryImportCheck(db);
  const known = new Map<string, boolean>();
  const filesWithRequire = new Map<string, boolean>();
  const anyRequire = db.query(
    "SELECT 1 FROM imports WHERE file_path = ? AND kind = 'require' LIMIT 1",
  );
  const requiresOf = db.query<{
    file_path: string;
    source: string;
    resolved_path: string | null;
  }>(
    `SELECT i.file_path, i.source, i.resolved_path
     FROM symbols s
     JOIN imports i ON i.file_path = s.file_path AND i.kind = 'require'
       AND i.line_number BETWEEN s.line_start AND s.line_end
     WHERE s.id = ? AND s.kind IN ('const', 'let', 'var')`,
  );

  function hasRequire(filePath: string): boolean {
    let found = filesWithRequire.get(filePath);
    if (found === undefined) {
      found = anyRequire.get(filePath) != null;
      filesWithRequire.set(filePath, found);
    }
    return found;
  }

  function isLibrary(filePath: string, name: string, id: number | null) {
    if (id === null) {
      const imported = importsByFile.get(filePath)?.get(name);
      return (
        imported !== undefined &&
        isLibraryImport({
          file_path: filePath,
          source: imported.source,
          resolved_path: imported.resolved_path ?? null,
        })
      );
    }
    if (symbolsById(id)?.file_path !== filePath) return false;
    const rows = requiresOf.all(id);
    return rows.length > 0 && rows.every(isLibraryImport);
  }

  return (
    filePath: string,
    name: string,
    id: number | null | undefined,
  ): boolean => {
    if (id != null && !hasRequire(filePath)) return false;
    const key = `${filePath}\0${name}\0${id}`;
    let found = known.get(key);
    if (found === undefined) {
      found = isLibrary(filePath, name, id ?? null);
      known.set(key, found);
    }
    return found;
  };
}

function resolveOneCall(
  ctx: BindingIndexContext,
  db: CodemapDatabase,
  call: CallRowDb,
  scopeLookup: CallScopeLookup,
  classMembers: ClassMembers,
  moduleNames: ModuleNames,
  isLibraryName: LibraryNames,
  write: (symbolId: number | null, kind: string) => void,
): { resolved: boolean; queue: boolean } {
  if (call.is_method_call) {
    const [receiver, member, ...rest] = call.callee_name.split(".");
    if (!receiver || !member || rest.length)
      return { resolved: false, queue: false };
    if (receiver === "this" || receiver === "super") {
      const target = classMembers.calledThroughThis(call, receiver, member);
      if (!target) return { resolved: false, queue: false };
      write(
        target.id,
        target.file_path === call.file_path ? "same-file" : "imported",
      );
      return { resolved: true, queue: false };
    }
    const imported = ctx.importsByFile.get(call.file_path)?.get(receiver);
    if (imported?.imported_name === "*") {
      const namespace = db
        .query<{ source: string }>(
          `SELECT source FROM import_specifiers
       WHERE file_path = ? AND local_name = ? AND kind = 'namespace'
         AND is_type_only = 0`,
        )
        .get(call.file_path, receiver);
      if (!namespace) return { resolved: false, queue: false };

      const binding = resolveNameAtSite(ctx, {
        file_path: call.file_path,
        name: receiver,
        scope_local_id: scopeLookup.localIdFor(call),
      });
      const target =
        imported.resolved_path === undefined
          ? ctx.depsByFile.get(call.file_path)?.get(namespace.source)
          : imported.resolved_path;
      const symbol =
        binding.resolution_kind === "imported" && target
          ? resolveExportedSymbol(ctx, target, member)?.symbol
          : undefined;
      if (!symbol) {
        // Clear a target left by an earlier pass (e.g. the barrel gained a conflict).
        write(null, "unresolved");
        return { resolved: false, queue: false };
      }

      write(symbol.id, "imported");
      return { resolved: true, queue: false };
    }

    // `Outer.helper()` where `Outer` is a namespace declaration (same file or
    // an imported namespace export) resolves to the exported member symbol.
    const binding = resolveNameAtSite(ctx, {
      file_path: call.file_path,
      name: receiver,
      scope_local_id: scopeLookup.localIdFor(call),
    });
    const boundSymbol =
      binding.resolved_symbol_id == null
        ? undefined
        : ctx.symbolsById(binding.resolved_symbol_id);
    const receiverSymbol =
      boundSymbol &&
      (mergedNamespaceOfSignature(ctx, boundSymbol) ?? boundSymbol);
    if (receiverSymbol?.kind !== "namespace")
      return { resolved: false, queue: false };
    // A scoped run indexes the importer only; the namespace's declaring file
    // (and its merge groups) is outside the scope, so load it on demand.
    ctx.ensureNamespaceIndexForFile(receiverSymbol.file_path);
    const memberSymbol = resolveNamespaceValueMember(
      ctx,
      receiverSymbol,
      member,
    );
    if (!memberSymbol) {
      write(null, "unresolved");
      return { resolved: false, queue: false };
    }
    write(
      memberSymbol.id,
      binding.resolution_kind === "imported" ||
        binding.resolution_kind === "re-exported"
        ? binding.resolution_kind
        : "same-file",
    );
    return { resolved: true, queue: false };
  }

  const bindingName = calleeBindingName(call.callee_name);
  const result = resolveNameAtSite(ctx, {
    file_path: call.file_path,
    name: bindingName,
    scope_local_id: scopeLookup.localIdFor(call),
    kind: "value",
  });

  const assigned = calledModuleExport(ctx, moduleNames, call, result);
  if (assigned) {
    write(assigned.id, "imported");
    return { resolved: true, queue: false };
  }

  if (isCallResolved(result)) {
    write(
      result.resolved_symbol_id,
      isLibraryName(call.file_path, bindingName, result.resolved_symbol_id)
        ? "library"
        : result.resolution_kind,
    );
    return { resolved: true, queue: false };
  }

  write(null, "unresolved");
  return { resolved: false, queue: true };
}

export interface ResolveCallsResult {
  total: number;
  resolved: number;
  unresolved: number;
}

/**
 * Batch-resolve `calls` for all indexed rows or a scoped file set.
 * Clears prior resolution state for the scope, then repopulates
 * `unresolved_calls` for sites that stay unresolved.
 */
export function resolveCalls(
  db: CodemapDatabase,
  options?: { filePaths?: readonly string[] },
): ResolveCallsResult {
  // One commit for the whole pass; a commit per call took a third of a full index.
  return db.transaction(() => resolveCallsInTransaction(db, options))();
}

/** A `creates` row stands at the name of the member that it leads to. */
function resolveCreatedMembers(
  db: CodemapDatabase,
  filePaths: readonly string[] | undefined,
): void {
  const scope = filePaths?.length
    ? "AND file_path IN (SELECT value FROM json_each(?))"
    : "";
  db.run(
    `UPDATE calls SET
       callee_resolution_kind = 'same-file',
       callee_symbol_id = (
         SELECT s.id FROM symbols s
         WHERE s.name = calls.callee_name AND s.file_path = calls.file_path
           AND s.name_line = calls.line_start
           AND s.name_column_start = calls.column_start
           AND s.kind IN ('method', 'getter', 'setter', 'property')
       )
     WHERE provenance = 'creates' ${scope}`,
    scope ? [JSON.stringify(filePaths)] : [],
  );
}

function resolveCallsInTransaction(
  db: CodemapDatabase,
  options?: { filePaths?: readonly string[] },
): ResolveCallsResult {
  const filePaths = options?.filePaths;
  if (filePaths?.length) {
    deleteUnresolvedCallsForFiles(db, filePaths);
  } else {
    deleteAllUnresolvedCalls(db);
  }

  const ctx = loadBindingIndexContext(
    db,
    filePaths?.length ? filePaths : undefined,
  );
  const createdAt = new Date().toISOString();

  let sql = `SELECT id, file_path, caller_scope, callee_name, line_start, column_start, column_end, is_method_call, this_class_scope_id, this_is_static, callee_symbol_id, callee_resolution_kind FROM calls WHERE ${CALLS_AST_ONLY_SQL}`;
  const params: string[] = [];
  if (filePaths?.length) {
    const placeholders = filePaths.map(() => "?").join(",");
    sql += ` AND file_path IN (${placeholders})`;
    params.push(...filePaths);
  }
  const calls = db.query<CallRowDb>(sql).all(...params);

  resolveCreatedMembers(db, filePaths);

  const unresolvedRows: UnresolvedCallRow[] = [];
  let resolved = 0;

  const scopeLookup = new CallScopeLookup(db);
  const classMembers = createClassMembers(db);
  const moduleNames = loadModuleNames(db, filePaths);
  const isLibraryName = createLibraryNames(db, ctx);
  for (const call of calls) {
    let symbolId: number | null = null;
    let kind: string | null = null;
    const { resolved: ok, queue } = resolveOneCall(
      ctx,
      db,
      call,
      scopeLookup,
      classMembers,
      moduleNames,
      isLibraryName,
      (id, resolutionKind) => {
        symbolId = id;
        kind = resolutionKind;
      },
    );
    // Most rows keep their resolution across an update; writing all of them
    // again costs as much as resolving them.
    if (
      symbolId !== call.callee_symbol_id ||
      kind !== call.callee_resolution_kind
    ) {
      updateCallResolution(db, call.id, symbolId, kind);
    }
    if (ok) {
      resolved++;
    } else if (queue) {
      unresolvedRows.push({
        file_path: call.file_path,
        caller_scope: call.caller_scope,
        callee_name: call.callee_name,
        line_start: call.line_start,
        column_start: call.column_start,
        reference_kind: "call",
        created_at: createdAt,
      });
    }
  }

  if (unresolvedRows.length > 0) {
    insertUnresolvedCalls(db, unresolvedRows);
  }

  const residual = db
    .query<{ n: number }>("SELECT COUNT(*) AS n FROM unresolved_calls")
    .get()!.n;
  setMeta(db, META_UNRESOLVED_CALLS_RESIDUAL, String(residual));

  return {
    total: calls.length,
    resolved,
    unresolved: unresolvedRows.length,
  };
}
