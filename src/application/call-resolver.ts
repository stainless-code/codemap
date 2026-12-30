import type { BindingRow, CodemapDatabase } from "../db";
import { CALLS_AST_ONLY_SQL } from "../db";
import {
  readCallSources,
  replaceCallSources,
  updateCallResolutions,
} from "../db";
import {
  loadBindingIndexContext,
  mergedNamespaceOf,
  resolveExportedSymbol,
  resolveNameAtSite,
  resolveNamespaceValueMember,
} from "./bindings-engine";
import type { BindingIndexContext } from "./bindings-engine";
import { createMemberCalls } from "./member-calls";
import type { MemberCalls, MemberTarget } from "./member-calls";
import type { Declaration } from "./name-lookup";
import { createExternalImportCheck } from "./resolution-coverage";
import { createTestGlobalCheck } from "./test-globals";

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
  scope_local_id: number;
  receiver_type: string | null;
  callee_symbol_id: number | null;
  callee_resolution_kind: string | null;
  receiver_symbol_id: number | null;
}

interface CallTarget {
  symbolId: number | null;
  kind: string | null;
  receiverId?: number | undefined;
}

const UNKNOWN: CallTarget = { symbolId: null, kind: null };
const UNRESOLVED: CallTarget = { symbolId: null, kind: "unresolved" };

export function calleeBindingName(calleeName: string): string {
  if (!calleeName.includes(".")) return calleeName;
  const parts = calleeName.split(".");
  return parts[parts.length - 1] ?? calleeName;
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
         AND j.value LIKE '* as %'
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

/** Only the call follows it, so the binding keeps the local name. */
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
    // `import =` declares no symbol, so nothing else may answer for the name,
    // and two of them in one file can't be told apart.
    const [first, ...others] = bound;
    return binding.resolution_kind === "unresolved" &&
      others.every(({ target }) => target === first?.target)
      ? first?.target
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

function createLibraryNames(
  db: CodemapDatabase,
  { importsByFile, symbolsById }: BindingIndexContext,
) {
  const isLibraryImport = createExternalImportCheck();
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
       AND (i.line_number BETWEEN s.line_start AND s.line_end
         -- The row of a destructured name covers only the line of the name.
         OR i.line_number > s.line_end AND s.signature NOT LIKE s.kind || ' %'
           AND EXISTS (SELECT 1 FROM json_each(i.specifiers) j WHERE j.value = s.name)
           AND NOT EXISTS (
             SELECT 1 FROM symbols o
             WHERE o.file_path = s.file_path AND o.name = s.name AND o.id != s.id
               AND o.line_start BETWEEN s.line_end AND i.line_number))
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

function leadTo(
  call: CallRowDb,
  { id, file_path, receiverId }: MemberTarget,
): CallTarget {
  return {
    symbolId: id,
    receiverId,
    kind: file_path === call.file_path ? "same-file" : "imported",
  };
}

function resolveOneCall(
  ctx: BindingIndexContext,
  db: CodemapDatabase,
  call: CallRowDb,
  memberCalls: MemberCalls,
  moduleNames: ModuleNames,
  isLibraryName: LibraryNames,
  isTestGlobal: ReturnType<typeof createTestGlobalCheck>,
): CallTarget {
  if (call.is_method_call && call.callee_name.endsWith("]")) {
    const { target, objectId } = memberCalls.resolveKey(
      call,
      call.scope_local_id,
    );
    return target
      ? leadTo(call, target)
      : { symbolId: null, kind: "key", receiverId: objectId };
  }
  if (call.is_method_call) {
    const [receiver, member, ...rest] = call.callee_name.split(".");
    if (!receiver || !member) return UNKNOWN;
    const resolveMember = () => {
      const target = memberCalls.resolve(call, call.scope_local_id);
      return target ? leadTo(call, target) : UNKNOWN;
    };
    if (rest.length || receiver === "this" || receiver === "super") {
      return resolveMember();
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
      if (!namespace) return UNKNOWN;

      const binding = resolveNameAtSite(ctx, {
        file_path: call.file_path,
        name: receiver,
        scope_local_id: call.scope_local_id,
      });
      const target =
        imported.resolved_path === undefined
          ? ctx.depsByFile.get(call.file_path)?.get(namespace.source)
          : imported.resolved_path;
      const symbol =
        binding.resolution_kind === "imported" && target
          ? resolveExportedSymbol(ctx, target, member)?.symbol
          : undefined;
      return symbol ? { symbolId: symbol.id, kind: "imported" } : UNRESOLVED;
    }

    const binding = resolveNameAtSite(ctx, {
      file_path: call.file_path,
      name: receiver,
      scope_local_id: call.scope_local_id,
    });
    const required = requireTarget(
      ctx,
      moduleNames,
      call.file_path,
      receiver,
      binding,
    );
    const requiredExport =
      required && resolveExportedSymbol(ctx, required, member)?.symbol;
    if (requiredExport) {
      return { symbolId: requiredExport.id, kind: "imported" };
    }
    const boundSymbol =
      binding.resolved_symbol_id == null
        ? undefined
        : ctx.symbolsById(binding.resolved_symbol_id);
    if (boundSymbol === undefined) return resolveMember();
    const resolveInNamespace = (
      namespace: Declaration | undefined,
    ): CallTarget | undefined => {
      if (namespace === undefined) return undefined;
      ctx.ensureNamespaceIndexForFile(namespace.file_path);
      const found = resolveNamespaceValueMember(ctx, namespace, member);
      if (found === undefined) return undefined;
      const { resolution_kind: kind } = binding;
      const isImported = kind === "imported" || kind === "re-exported";
      return { symbolId: found.id, kind: isImported ? kind : "same-file" };
    };
    if (boundSymbol.kind === "namespace") {
      return resolveInNamespace(boundSymbol) ?? UNRESOLVED;
    }
    const namespace = mergedNamespaceOf(ctx, boundSymbol);
    if (boundSymbol.moduleSignature && namespace) {
      return resolveInNamespace(namespace) ?? UNRESOLVED;
    }
    const own = resolveMember();
    return own === UNKNOWN && boundSymbol.kind === "class"
      ? (resolveInNamespace(namespace) ?? UNKNOWN)
      : own;
  }

  const bindingName = calleeBindingName(call.callee_name);
  const result = resolveNameAtSite(ctx, {
    file_path: call.file_path,
    name: bindingName,
    scope_local_id: call.scope_local_id,
    kind: "value",
  });

  const assigned = calledModuleExport(ctx, moduleNames, call, result);
  if (assigned) return { symbolId: assigned.id, kind: "imported" };

  if (!isCallResolved(result)) {
    return isTestGlobal(call.file_path, bindingName)
      ? { symbolId: null, kind: "library" }
      : UNRESOLVED;
  }
  const { resolved_symbol_id: symbolId, resolution_kind } = result;
  const variable = symbolId === null ? undefined : ctx.symbolsById(symbolId);
  const loaded =
    variable?.file_path === call.file_path
      ? memberCalls.loadedExport(variable)
      : undefined;
  if (loaded) return leadTo(call, loaded);
  return {
    symbolId,
    kind: isLibraryName(call.file_path, bindingName, symbolId)
      ? "library"
      : resolution_kind,
  };
}

export interface CallScope {
  filePaths?: readonly string[] | undefined;
  wholeIndex?: BindingIndexContext | undefined;
}

export function resolveCalls(db: CodemapDatabase, options?: CallScope): void {
  // One commit for the whole pass.
  db.transaction(() => resolveCallsInTransaction(db, options))();
}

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

function* readCalls(
  db: CodemapDatabase,
  filePaths: readonly string[] | undefined,
): Generator<CallRowDb[]> {
  const sql = `SELECT id, file_path, caller_scope, callee_name, line_start, column_start, column_end, is_method_call, this_class_scope_id, this_is_static, scope_local_id, receiver_type, callee_symbol_id, callee_resolution_kind, receiver_symbol_id FROM calls WHERE ${CALLS_AST_ONLY_SQL}`;
  if (!filePaths?.length) {
    yield db.query<CallRowDb>(sql).all();
    return;
  }
  const callsOf = db.query<CallRowDb>(`${sql} AND file_path = ?`);
  for (const filePath of filePaths) yield callsOf.all(filePath);
}

function resolveCallsInTransaction(
  db: CodemapDatabase,
  options?: CallScope,
): void {
  const filePaths = options?.filePaths;
  const contextFiles = filePaths?.length
    ? [...new Set([...filePaths, ...readCallSources(db, filePaths)])]
    : undefined;
  const ctx =
    (contextFiles ? undefined : options?.wholeIndex) ??
    loadBindingIndexContext(db, contextFiles);

  resolveCreatedMembers(db, filePaths);

  const changed: CallRowDb[] = [];

  const memberCalls = createMemberCalls(
    db,
    ctx,
    contextFiles && new Set(contextFiles),
  );
  const moduleNames = loadModuleNames(db, filePaths);
  const isLibraryName = createLibraryNames(db, ctx);
  const isTestGlobal = createTestGlobalCheck(db);
  for (const calls of readCalls(db, filePaths)) {
    for (const call of calls) {
      const target = resolveOneCall(
        ctx,
        db,
        call,
        memberCalls,
        moduleNames,
        isLibraryName,
        isTestGlobal,
      );
      const receiverId = target.receiverId ?? null;
      if (
        target.symbolId !== call.callee_symbol_id ||
        target.kind !== call.callee_resolution_kind ||
        receiverId !== call.receiver_symbol_id
      ) {
        call.callee_symbol_id = target.symbolId;
        call.callee_resolution_kind = target.kind;
        call.receiver_symbol_id = receiverId;
        changed.push(call);
      }
    }
  }

  updateCallResolutions(db, changed);
  replaceCallSources(
    db,
    filePaths?.length ? filePaths : undefined,
    memberCalls.usedFiles(),
  );
}
