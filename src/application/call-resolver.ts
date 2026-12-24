/**
 * Phase-2 call resolution: bind callee names on `calls` rows using the same
 * import / scope / re-export logic as {@link resolveBindings}.
 */

import type { BindingRow, CodemapDatabase, UnresolvedCallRow } from "../db";
import { CALLS_AST_ONLY_SQL } from "../db";
import {
  clearAllCallResolutions,
  clearCallResolutionsForFiles,
  insertUnresolvedCalls,
  setMeta,
  updateCallResolution,
} from "../db";
import {
  loadBindingIndexContext,
  resolveExportedSymbol,
  resolveNameAtSite,
  resolveNamespaceValueMember,
} from "./bindings-engine";
import type { BindingIndexContext } from "./bindings-engine";

export const META_UNRESOLVED_CALLS_RESIDUAL = "unresolved_calls_residual";

interface CallRowDb {
  id: number;
  file_path: string;
  caller_scope: string;
  callee_name: string;
  line_start: number;
  column_start: number;
  is_method_call: number;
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

function callScopeLocalId(db: CodemapDatabase, call: CallRowDb): number {
  // The token's reference disambiguates scopes sharing a source line.
  const ref = db
    .query<{ scope_local_id: number }>(
      `SELECT scope_local_id FROM "references"
     WHERE file_path = ? AND line_start = ? AND column_start = ?
       AND kind = ? AND is_write = 0`,
    )
    .get(
      call.file_path,
      call.line_start,
      call.column_start,
      call.is_method_call ? "member" : "value",
    );
  return (
    ref?.scope_local_id ??
    scopeLocalIdForLine(db, call.file_path, call.line_start)
  );
}

function resolveOneCall(
  ctx: BindingIndexContext,
  db: CodemapDatabase,
  call: CallRowDb,
): { resolved: boolean; queue: boolean } {
  if (call.is_method_call) {
    const [receiver, member, ...rest] = call.callee_name.split(".");
    if (!receiver || !member || rest.length)
      return { resolved: false, queue: false };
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
        scope_local_id: callScopeLocalId(db, call),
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
        updateCallResolution(db, call.id, null, "unresolved");
        return { resolved: false, queue: false };
      }

      updateCallResolution(db, call.id, symbol.id, "imported");
      return { resolved: true, queue: false };
    }

    // `Outer.helper()` where `Outer` is a namespace declaration (same file or
    // an imported namespace export) resolves to the exported member symbol.
    const binding = resolveNameAtSite(ctx, {
      file_path: call.file_path,
      name: receiver,
      scope_local_id: callScopeLocalId(db, call),
    });
    const receiverSymbol =
      binding.resolved_symbol_id == null
        ? undefined
        : ctx.symbolsById(binding.resolved_symbol_id);
    if (!receiverSymbol) return { resolved: false, queue: false };
    // A scoped run indexes the importer only; the namespace's declaring file
    // (and its merge groups) is outside the scope, so load it on demand.
    ctx.ensureNamespaceIndexForFile(receiverSymbol.file_path);
    // A declaration merge (`class Foo {}` / `function Foo` / `enum Foo` plus
    // `namespace Foo {}`) puts the members on the namespace declaration of the
    // same name and scope, so the receiver need not be the namespace row itself
    // and the outcome does not depend on declaration order (#383).
    const namespace =
      receiverSymbol.kind === "namespace"
        ? receiverSymbol
        : ctx
            .symbolsInFile(receiverSymbol.file_path)
            ?.get(receiverSymbol.name)
            ?.find(
              (candidate) =>
                candidate.kind === "namespace" &&
                candidate.scope_local_id === receiverSymbol.scope_local_id,
            );
    if (!namespace) return { resolved: false, queue: false };
    const memberSymbol = resolveNamespaceValueMember(ctx, namespace, member);
    if (!memberSymbol) {
      updateCallResolution(db, call.id, null, "unresolved");
      return { resolved: false, queue: false };
    }
    updateCallResolution(
      db,
      call.id,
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
    scope_local_id: callScopeLocalId(db, call),
    kind: "value",
  });

  if (isCallResolved(result)) {
    updateCallResolution(
      db,
      call.id,
      result.resolved_symbol_id,
      result.resolution_kind,
    );
    return { resolved: true, queue: false };
  }

  updateCallResolution(db, call.id, null, "unresolved");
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
  const filePaths = options?.filePaths;
  if (filePaths?.length) {
    clearCallResolutionsForFiles(db, filePaths);
  } else {
    clearAllCallResolutions(db);
  }

  const ctx = loadBindingIndexContext(
    db,
    filePaths?.length ? filePaths : undefined,
  );
  const createdAt = new Date().toISOString();

  let sql = `SELECT id, file_path, caller_scope, callee_name, line_start, column_start, is_method_call FROM calls WHERE ${CALLS_AST_ONLY_SQL}`;
  const params: string[] = [];
  if (filePaths?.length) {
    const placeholders = filePaths.map(() => "?").join(",");
    sql += ` AND file_path IN (${placeholders})`;
    params.push(...filePaths);
  }
  const calls = db.query<CallRowDb>(sql).all(...params);

  const unresolvedRows: UnresolvedCallRow[] = [];
  let resolved = 0;

  for (const call of calls) {
    const { resolved: ok, queue } = resolveOneCall(ctx, db, call);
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
