/**
 * Binding resolver per [R.12]. Two-phase: one SELECT per table into
 * memory, then per-reference resolution in scope-walk → imports →
 * globals → unresolved order. Re-export chains defer to Tier 6.
 */

import type { BindingRow, CodemapDatabase, ReExportChainRow } from "../db";
import { insertBindings, insertReExportChains } from "../db";

// TypeScript built-in type names — `Record`, `Partial`, etc. plus the
// stdlib types DOM exposes (`RegExp`, `Map`, `Set`, …). Used only for
// kind='type' refs.
const TYPE_GLOBALS = new Set([
  "Record",
  "Partial",
  "Required",
  "Readonly",
  "Pick",
  "Omit",
  "Exclude",
  "Extract",
  "NonNullable",
  "Parameters",
  "ReturnType",
  "InstanceType",
  "Awaited",
  "ThisType",
  "ThisParameterType",
  "OmitThisParameter",
  "ConstructorParameters",
  "Uppercase",
  "Lowercase",
  "Capitalize",
  "Uncapitalize",
  "ReadonlyArray",
  "ReadonlyMap",
  "ReadonlySet",
  "Array",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Promise",
  "Date",
  "RegExp",
  "RegExpExecArray",
  "RegExpMatchArray",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "Iterable",
  "IterableIterator",
  "Iterator",
  "AsyncIterable",
  "AsyncIterator",
  "Generator",
  "AsyncGenerator",
  "MessageEvent",
  "Event",
  "EventTarget",
  "Worker",
  "Window",
  "Document",
  "HTMLElement",
  "URL",
  "URLSearchParams",
  "Buffer",
  "Uint8Array",
  "Uint16Array",
  "Uint32Array",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Function",
  "Object",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "BigInt",
  "ErrorEvent",
  "MessagePort",
  "MessageChannel",
  "BroadcastChannel",
  "FormData",
  "FileReader",
  "Headers",
  "Request",
  "Response",
  // DOM HTML element types — TS DOM lib.
  "Element",
  "Node",
  "HTMLDivElement",
  "HTMLSpanElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "HTMLTextAreaElement",
  "HTMLSelectElement",
  "HTMLOptionElement",
  "HTMLAnchorElement",
  "HTMLFormElement",
  "HTMLImageElement",
  "HTMLCanvasElement",
  "HTMLIFrameElement",
  "HTMLParagraphElement",
  "HTMLHeadingElement",
  "HTMLUListElement",
  "HTMLOListElement",
  "HTMLLIElement",
  "HTMLTableElement",
  "HTMLTableRowElement",
  "HTMLTableCellElement",
  "HTMLTableSectionElement",
  "HTMLLabelElement",
  "HTMLDialogElement",
  "HTMLVideoElement",
  "HTMLAudioElement",
  "HTMLMediaElement",
  "HTMLScriptElement",
  "HTMLLinkElement",
  "HTMLStyleElement",
  // SVG types.
  "SVGElement",
  "SVGSVGElement",
  "SVGGElement",
  "SVGPathElement",
  "SVGRectElement",
  "SVGCircleElement",
  "SVGEllipseElement",
  "SVGPolygonElement",
  "SVGPolylineElement",
  "SVGLineElement",
  "SVGTextElement",
  // DOM event types (TS DOM, distinct from React Synthetic events).
  "EventListener",
  "EventListenerOrEventListenerObject",
  "MouseEvent",
  "KeyboardEvent",
  "PointerEvent",
  "TouchEvent",
  "WheelEvent",
  "FocusEvent",
  "ClipboardEvent",
  "DragEvent",
  "InputEvent",
  "SubmitEvent",
  "CustomEvent",
  "AnimationEvent",
  "TransitionEvent",
  "UIEvent",
  "ProgressEvent",
  "PopStateEvent",
  "HashChangeEvent",
  "BeforeUnloadEvent",
  // Web APIs.
  "IntersectionObserver",
  "IntersectionObserverEntry",
  "IntersectionObserverInit",
  "ResizeObserver",
  "ResizeObserverEntry",
  "MutationObserver",
  "MutationRecord",
  "PerformanceObserver",
  "RequestInit",
  "RequestInfo",
  "ResponseInit",
  "Storage",
  "Location",
  "History",
  "Navigator",
  "Screen",
  "FileList",
  "DataTransfer",
  "DataTransferItem",
  "DataTransferItemList",
  "Selection",
  "Range",
  "DOMRect",
  "DOMRectReadOnly",
  "DOMTokenList",
  "NodeList",
  "HTMLCollection",
  "NamedNodeMap",
  "CSSStyleDeclaration",
  "CSSStyleSheet",
  // React ambient types (commonly used without explicit import via
  // `React.X` namespace or implicit `JSX.IntrinsicElements`).
  "ReactNode",
  "ReactElement",
  "ReactChild",
  "ReactChildren",
  "ReactFragment",
  "ReactPortal",
  "ComponentType",
  "ComponentProps",
  "ComponentPropsWithRef",
  "ComponentPropsWithoutRef",
  "PropsWithChildren",
  "PropsWithRef",
  "PropsWithoutRef",
  "FC",
  "FunctionComponent",
  "VFC",
  "VoidFunctionComponent",
  "Dispatch",
  "SetStateAction",
  "Ref",
  "RefObject",
  "MutableRefObject",
  "RefCallback",
  "ForwardedRef",
  "ForwardRefRenderFunction",
  "ForwardRefExoticComponent",
  "ExoticComponent",
  "Context",
  "Provider",
  "Consumer",
  "EffectCallback",
  "DependencyList",
  "Reducer",
  "ReducerAction",
  "ReducerState",
  "JSXElementConstructor",
  "HTMLAttributes",
  "AllHTMLAttributes",
  "DetailedHTMLProps",
  "DOMAttributes",
  "CSSProperties",
  "Key",
  "SyntheticEvent",
  "ChangeEvent",
  "FormEvent",
  "InvalidEvent",
  "ButtonHTMLAttributes",
  "InputHTMLAttributes",
  "TextareaHTMLAttributes",
  "SelectHTMLAttributes",
  "AnchorHTMLAttributes",
  "FormHTMLAttributes",
  "ImgHTMLAttributes",
  "LabelHTMLAttributes",
]);

// Conservative set — DOM + Node + ES2022 mainline only. Extending bumps
// the false-positive rate on `unresolved` recipes (typo detection).
const GLOBALS = new Set([
  "console",
  "window",
  "document",
  "globalThis",
  "global",
  "process",
  "Buffer",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "fetch",
  "Headers",
  "Request",
  "Response",
  "URL",
  "URLSearchParams",
  "FormData",
  "Blob",
  "File",
  "FileReader",
  "Image",
  "AbortController",
  "AbortSignal",
  "structuredClone",
  "atob",
  "btoa",
  "JSON",
  "Math",
  "Date",
  "Promise",
  "Object",
  "Array",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Symbol",
  "Reflect",
  "Proxy",
  "Number",
  "String",
  "Boolean",
  "BigInt",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "Infinity",
  "NaN",
  "undefined",
  "null",
  "true",
  "false",
  "this",
  "arguments",
  "super",
  "new",
  "void",
  "typeof",
  "instanceof",
  "in",
  "of",
  "isNaN",
  "isFinite",
  "parseInt",
  "parseFloat",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI",
  "performance",
  "import",
  "require",
  "module",
  "exports",
  "__dirname",
  "__filename",
  "self",
  "Bun",
  "Deno",
  "RegExp",
  "Iterator",
  "AsyncIterator",
  // React lifted into value-globals because it's commonly seen as
  // `React.useState(...)` / `React.createElement(...)` in transpiled
  // output and component code without an explicit import.
  "React",
  // Constructor-callable Web APIs (`new IntersectionObserver(…)`, etc.) not
  // already listed above.
  "IntersectionObserver",
  "ResizeObserver",
  "MutationObserver",
  "PerformanceObserver",
  "Event",
  "CustomEvent",
]);

export interface SymbolEntry {
  id: number;
  scope_local_id: number;
}

interface ImportSpec {
  source: string;
  imported_name: string;
  resolved_path?: string | null;
}

/** In-memory indexes shared by reference binding and call-site resolution. */
export interface BindingIndexContext {
  symbolsInFile: (file: string) => Map<string, SymbolEntry[]> | undefined;
  scopeParents: Map<string, Map<number, number | null>>;
  importsByFile: Map<string, Map<string, ImportSpec>>;
  depsByFile: Map<string, Map<string, string>>;
  exportGraph: ReturnType<typeof loadExportGraph>;
}

function bindingRows<T>(
  db: CodemapDatabase,
  sql: string,
  filePaths: readonly string[] | undefined,
  fileColumn = "file_path",
  order = "",
): T[] {
  if (!filePaths) return db.query<T>(sql + order).all();
  const rows = db.query<T>(sql + ` AND ${fileColumn} = ?` + order);
  return filePaths.flatMap((path) => rows.all(path));
}

export function loadBindingIndexContext(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): BindingIndexContext {
  const symbolsByFile = new Map<string, Map<string, SymbolEntry[]>>();
  const loadedSymbols = new Set<string>();
  const loadSymbols = (paths?: readonly string[]) => {
    const rows = bindingRows<{
      id: number;
      file_path: string;
      name: string;
      scope_local_id: number;
    }>(
      db,
      "SELECT id, file_path, name, scope_local_id FROM symbols WHERE 1",
      paths,
      "file_path",
      " ORDER BY id",
    );
    for (const s of rows) {
      let byName = symbolsByFile.get(s.file_path);
      if (!byName) {
        byName = new Map();
        symbolsByFile.set(s.file_path, byName);
      }
      let list = byName.get(s.name);
      if (!list) {
        list = [];
        byName.set(s.name, list);
      }
      list.push({ id: s.id, scope_local_id: s.scope_local_id });
    }
  };
  if (!filePaths) loadSymbols();
  const symbolsInFile = (file: string) => {
    if (filePaths && !loadedSymbols.has(file)) {
      loadSymbols([file]);
      loadedSymbols.add(file);
    }
    return symbolsByFile.get(file);
  };

  const scopeParents = new Map<string, Map<number, number | null>>();
  const scopeRows = bindingRows<{
    file_path: string;
    local_id: number;
    parent_local_id: number | null;
  }>(
    db,
    "SELECT file_path, local_id, parent_local_id FROM scopes WHERE 1",
    filePaths,
  );
  for (const s of scopeRows) {
    let m = scopeParents.get(s.file_path);
    if (!m) {
      m = new Map();
      scopeParents.set(s.file_path, m);
    }
    m.set(s.local_id, s.parent_local_id);
  }

  const importsByFile = new Map<string, Map<string, ImportSpec>>();
  const impRows = bindingRows<{
    file_path: string;
    source: string;
    imported_name: string;
    local_name: string;
    linked_import_id: number | null;
    resolved_path: string | null;
  }>(
    db,
    `SELECT s.file_path, s.source, s.imported_name, s.local_name,
              i.id AS linked_import_id, i.resolved_path
       FROM import_specifiers s LEFT JOIN imports i ON i.id = s.import_id WHERE 1`,
    filePaths,
    "s.file_path",
    " ORDER BY s.id",
  );
  for (const r of impRows) {
    let m = importsByFile.get(r.file_path);
    if (!m) {
      m = new Map();
      importsByFile.set(r.file_path, m);
    }
    m.set(r.local_name, {
      source: r.source,
      imported_name: r.imported_name,
      resolved_path: r.linked_import_id === null ? undefined : r.resolved_path,
    });
  }

  // Read resolved_path from `imports`, not `dependencies` — the latter
  // is (from_path, to_path)-only, no module specifier.
  const depsByFile = new Map<string, Map<string, string>>();
  const depRows = bindingRows<{
    file_path: string;
    source: string;
    resolved_path: string | null;
  }>(
    db,
    "SELECT file_path, source, resolved_path FROM imports WHERE resolved_path IS NOT NULL",
    filePaths,
    "file_path",
    " ORDER BY id",
  );
  for (const r of depRows) {
    if (!r.resolved_path) continue;
    let m = depsByFile.get(r.file_path);
    if (!m) {
      m = new Map();
      depsByFile.set(r.file_path, m);
    }
    m.set(r.source, r.resolved_path);
  }

  return {
    symbolsInFile,
    scopeParents,
    importsByFile,
    depsByFile,
    exportGraph: loadExportGraph(db, filePaths !== undefined),
  };
}

/** Resolve a value reference at a scope — shared by bindings and call resolver. */
export function resolveNameAtSite(
  ctx: BindingIndexContext,
  site: {
    file_path: string;
    name: string;
    scope_local_id: number;
    kind?: string;
  },
): Pick<BindingRow, "resolved_symbol_id" | "resolution_kind" | "is_external"> {
  const binding = resolveOne(
    {
      id: 0,
      file_path: site.file_path,
      name: site.name,
      scope_local_id: site.scope_local_id,
      kind: site.kind ?? "value",
    },
    ctx,
  );
  return {
    resolved_symbol_id: binding.resolved_symbol_id,
    resolution_kind: binding.resolution_kind,
    is_external: binding.is_external,
  };
}

/** Track reverse edges across source row replacement within a single index pass. */
export function createBindingResolveScope(db: CodemapDatabase) {
  const barrels = new Map<string, Set<string>>();
  const importers = new Map<string, Set<string>>();
  const exportSql = `SELECT re_export_resolved_path AS target
    FROM exports WHERE is_re_export = 1 AND re_export_resolved_path IS NOT NULL`;
  interface Target {
    target: string;
  }

  // Re-export targets are indexed static dependencies. Exports distinguish
  // barrels from ordinary importers sharing the same dependency index.
  const findBarrels = db.query<{ file_path: string }>(
    `SELECT d.from_path AS file_path FROM dependencies d
     WHERE d.to_path = ? AND d.kind = 'static' AND EXISTS (
       SELECT 1 FROM exports e WHERE e.file_path = d.from_path
         AND e.is_re_export = 1 AND e.re_export_resolved_path = d.to_path
     )`,
  );
  const findImporters = db.query<{ file_path: string }>(
    "SELECT DISTINCT file_path FROM imports WHERE resolved_path = ?",
  );
  const expand = (changedPaths: readonly string[]): string[] => {
    const scope = new Set(changedPaths);
    for (const path of scope) {
      let sources = barrels.get(path);
      if (!sources) {
        sources = new Set(findBarrels.all(path).map((row) => row.file_path));
        barrels.set(path, sources);
      }
      for (const barrel of sources) scope.add(barrel);
    }
    for (const path of [...scope]) {
      let sources = importers.get(path);
      if (!sources) {
        sources = new Set(findImporters.all(path).map((row) => row.file_path));
        importers.set(path, sources);
      }
      for (const source of sources) scope.add(source);
    }
    return [...scope];
  };

  // Preserve cached incoming edges from untouched files. A cache miss after
  // replacement reads the current graph directly.
  const refresh = (changedSources: readonly string[]) => {
    const changed = new Set(changedSources);
    if (!changed.size) return;
    const removeChanged = (edges: Map<string, Set<string>>) => {
      for (const sources of edges.values()) {
        for (const source of sources) {
          if (changed.has(source)) sources.delete(source);
        }
      }
    };
    removeChanged(barrels);
    removeChanged(importers);

    const findBarrelTargets = db.query<Target>(
      `${exportSql} AND file_path = ?`,
    );
    const findTargets = db.query<Target>(
      "SELECT resolved_path AS target FROM imports WHERE file_path = ? AND resolved_path IS NOT NULL",
    );
    for (const source of changed) {
      for (const edge of findBarrelTargets.all(source)) {
        barrels.get(edge.target)?.add(source);
      }
      for (const edge of findTargets.all(source)) {
        importers.get(edge.target)?.add(source);
      }
    }
  };

  return { expand, refresh };
}

export function resolveBindings(
  db: CodemapDatabase,
  filePaths?: string[],
): BindingRow[] {
  // Skip kind='member' refs — property access RHS isn't a binding.
  // Consumers querying for member usage filter `kind='member'` directly.
  if (filePaths?.length === 0) return [];
  const sql = `SELECT id, file_path, name, scope_local_id, kind FROM "references" WHERE kind != 'member'`;
  interface ReferenceSite {
    id: number;
    file_path: string;
    name: string;
    scope_local_id: number;
    kind: string;
  }
  const refs =
    filePaths === undefined
      ? db.query<ReferenceSite>(sql).all()
      : filePaths.flatMap((path) =>
          db.query<ReferenceSite>(`${sql} AND file_path = ?`).all(path),
        );

  const ctx = loadBindingIndexContext(db, filePaths);
  return refs.map((ref) => resolveOne(ref, ctx));
}

const MAX_REEXPORT_DEPTH = 10;

function resolveOne(
  ref: {
    id: number;
    file_path: string;
    name: string;
    scope_local_id: number;
    kind: string;
  },
  ctx: BindingIndexContext,
): BindingRow {
  const { symbolsInFile, scopeParents, importsByFile, depsByFile } = ctx;
  // Same-file scope walk — innermost match wins (shadow-correct).
  const fileSymbols = symbolsInFile(ref.file_path);
  const candidates = fileSymbols?.get(ref.name);
  if (candidates?.length) {
    const parents = scopeParents.get(ref.file_path);
    let scope: number | null = ref.scope_local_id;
    while (scope !== null && scope !== undefined) {
      for (const c of candidates) {
        if (c.scope_local_id === scope) {
          return {
            reference_id: ref.id,
            resolved_symbol_id: c.id,
            resolution_kind: "same-file",
            is_external: 0,
          };
        }
      }
      if (scope === 0) break;
      scope = parents?.get(scope) ?? null;
    }
  }

  const fileImports = importsByFile.get(ref.file_path);
  const imp = fileImports?.get(ref.name);
  if (imp) {
    const targetFile =
      imp.resolved_path === undefined
        ? depsByFile.get(ref.file_path)?.get(imp.source)
        : imp.resolved_path;
    if (targetFile) {
      const exported = resolveExportedSymbol(
        ctx,
        targetFile,
        imp.imported_name,
      );
      if (exported) {
        return {
          reference_id: ref.id,
          resolved_symbol_id: exported.symbol?.id ?? null,
          resolution_kind: exported.reExported ? "re-exported" : "imported",
          is_external: 0,
        };
      }
    }
    // Module resolved outside the indexed set (node_modules, etc.).
    return {
      reference_id: ref.id,
      resolved_symbol_id: null,
      resolution_kind: "imported",
      is_external: 1,
    };
  }

  if (GLOBALS.has(ref.name)) {
    return {
      reference_id: ref.id,
      resolved_symbol_id: null,
      resolution_kind: "global",
      is_external: 1,
    };
  }
  if (ref.kind === "type" && TYPE_GLOBALS.has(ref.name)) {
    return {
      reference_id: ref.id,
      resolved_symbol_id: null,
      resolution_kind: "global",
      is_external: 1,
    };
  }

  return {
    reference_id: ref.id,
    resolved_symbol_id: null,
    resolution_kind: "unresolved",
    is_external: 0,
  };
}

/**
 * Resolve `exportName` as seen by an importer of `targetFile`: a local export,
 * or a fully resolved named / star re-export chain. Null when the file does
 * not export the name (or the chain truncates without an explicit export).
 */
export function resolveExportedSymbol(
  ctx: BindingIndexContext,
  targetFile: string,
  exportName: string,
): { symbol: SymbolEntry | undefined; reExported: boolean } | null {
  const { exportGraph, symbolsInFile } = ctx;
  exportGraph.loadFile(targetFile);
  const localName = exportGraph.localNames.get(targetFile)?.get(exportName);
  const explicit = exportGraph.named.get(targetFile)?.has(exportName);
  const chain =
    localName === undefined &&
    (explicit || exportGraph.starTargets.has(targetFile))
      ? exportGraph.resolve(targetFile, exportName)
      : null;
  const resolved = chain?.truncated === 0 ? chain : null;
  if (localName === undefined && !explicit && !resolved) return null;
  const targetSymbols = resolved
    ? symbolsInFile(resolved.to_file)
    : localName !== undefined
      ? symbolsInFile(targetFile)
      : undefined;
  const symbol = targetSymbols
    ?.get(resolved?.to_name ?? localName ?? exportName)
    ?.find((entry) => entry.scope_local_id === 0);
  return { symbol, reExported: resolved !== null };
}

function loadExportGraph(
  db: CodemapDatabase,
  scoped = false,
  onWalk?: (queuedSteps: number) => void,
) {
  const localNames = new Map<string, Map<string, string>>();
  const named = new Map<
    string,
    Map<string, { file: string | null; name: string }>
  >();
  const starTargets = new Map<string, Set<string>>();
  const load = (paths?: readonly string[]) => {
    const expRows = bindingRows<{
      file_path: string;
      name: string;
      is_re_export: number;
      re_export_source: string | null;
      re_export_resolved_path: string | null;
      re_export_imported_name: string | null;
    }>(
      db,
      "SELECT file_path, name, is_re_export, re_export_source, re_export_resolved_path, re_export_imported_name FROM exports WHERE 1",
      paths,
      "file_path",
      " ORDER BY id",
    );
    for (const row of expRows) {
      const file = row.file_path;
      if (row.is_re_export !== 1 || !row.re_export_source) {
        const names = localNames.get(file) ?? new Map<string, string>();
        names.set(row.name, row.re_export_imported_name ?? row.name);
        localNames.set(file, names);
        continue;
      }

      const target = row.re_export_resolved_path;
      if (row.name === "*") {
        const targets = starTargets.get(file) ?? new Set<string>();
        if (target) targets.add(target);
        starTargets.set(file, targets);
      } else {
        const names = named.get(file) ?? new Map();
        names.set(row.name, {
          file: target,
          name: row.re_export_imported_name ?? row.name,
        });
        named.set(file, names);
      }
    }
  };
  if (!scoped) load();
  const loadedFiles = new Set<string>();
  const loadFile = (file: string) => {
    if (!scoped || loadedFiles.has(file)) return;
    load([file]);
    loadedFiles.add(file);
  };

  const summaries = new Map<
    string,
    { names: Set<string>; lastStarDepth: number }
  >();
  function summarizeStarTarget(target: string) {
    const cached = summaries.get(target);
    if (cached) return cached;

    const names = new Set<string>();
    const seen = new Set([target]);
    const queue = [{ file: target, depth: 0 }];
    let lastStarDepth = -1;
    // Breadth-first discovery visits each file once at its shortest star distance.
    for (const { file, depth } of queue) {
      loadFile(file);
      for (const name of localNames.get(file)?.keys() ?? []) names.add(name);
      for (const name of named.get(file)?.keys() ?? []) names.add(name);
      const branches = starTargets.get(file);
      if (!branches?.size) continue;
      lastStarDepth = depth;
      if (depth === MAX_REEXPORT_DEPTH - 1) continue;
      for (const branch of branches) {
        if (seen.has(branch)) continue;
        seen.add(branch);
        queue.push({ file: branch, depth: depth + 1 });
      }
    }
    names.delete("default");
    const summary = { names, lastStarDepth };
    summaries.set(target, summary);
    return summary;
  }

  const starRoutes = new Map<
    string,
    { byName: Map<string, string[]>; lastStarDepth: number }
  >();
  function getStarRoutes(file: string, targets: Set<string>) {
    const cached = starRoutes.get(file);
    if (cached) return cached;

    const byName = new Map<string, string[]>();
    let lastStarDepth = 0;
    for (const target of targets) {
      const summary = summarizeStarTarget(target);
      lastStarDepth = Math.max(lastStarDepth, summary.lastStarDepth + 1);
      for (const name of summary.names) {
        const branches = byName.get(name);
        if (branches) branches.push(target);
        else byName.set(name, [target]);
      }
    }
    const routes = { byName, lastStarDepth };
    starRoutes.set(file, routes);
    return routes;
  }

  const starCycleReachability = new Map<string, boolean>();
  function reachesStarCycle(start: string, maxHops: number): boolean {
    const key = `${start}\0${maxHops}`;
    const cached = starCycleReachability.get(key);
    if (cached !== undefined) return cached;

    const ancestors = new Set<string>();
    const remainingByFile = new Map<string, number>();
    function visit(file: string, remaining: number): boolean {
      if (ancestors.has(file)) return true;
      if (remaining === 0 || (remainingByFile.get(file) ?? 0) >= remaining) {
        return false;
      }
      remainingByFile.set(file, remaining);
      ancestors.add(file);
      loadFile(file);
      for (const target of starTargets.get(file) ?? []) {
        if (visit(target, remaining - 1)) return true;
      }
      ancestors.delete(file);
      return false;
    }
    const reachesCycle = visit(start, maxHops);
    starCycleReachability.set(key, reachesCycle);
    return reachesCycle;
  }

  const resolve = (
    fromFile: string,
    fromName: string,
    prune = true,
  ): ReExportChainRow | null => {
    const queue = [{ file: fromFile, name: fromName, hops: 0 }];
    const visited = new Set<string>();
    let terminal: (typeof queue)[number] | undefined;
    let incomplete: (typeof queue)[number] | undefined;
    const prunedSteps: typeof queue = [];
    let hitDepthCutoff = false;
    for (const step of queue) {
      const { file, name, hops } = step;
      const key = `${file}\0${name}`;
      if (visited.has(key)) continue;
      visited.add(key);

      loadFile(file);
      const localName = localNames.get(file)?.get(name);
      if (localName !== undefined) {
        if (
          terminal &&
          (terminal.file !== file || terminal.name !== localName)
        ) {
          onWalk?.(queue.length);
          return null;
        }
        terminal ??= { file, name: localName, hops };
        continue;
      }

      const entry = named.get(file)?.get(name);
      const targets = name === "default" ? undefined : starTargets.get(file);
      if (entry) {
        if (entry.file && hops < MAX_REEXPORT_DEPTH) {
          queue.push({ file: entry.file, name: entry.name, hops: hops + 1 });
        } else {
          incomplete ??= step;
          if (entry.file) hitDepthCutoff = true;
        }
      } else if (targets?.size) {
        if (hops < MAX_REEXPORT_DEPTH) {
          const routes = prune ? getStarRoutes(file, targets) : undefined;
          // Walk every branch when it could reach the depth cutoff.
          const branches =
            routes && hops + routes.lastStarDepth < MAX_REEXPORT_DEPTH
              ? (routes.byName.get(name) ?? [])
              : targets;
          if (Array.isArray(branches) && branches.length < targets.size) {
            prunedSteps.push(step);
          }
          for (const target of branches) {
            queue.push({ file: target, name, hops: hops + 1 });
          }
        } else {
          incomplete ??= step;
          hitDepthCutoff = true;
        }
      }
    }

    onWalk?.(queue.length);
    // A pruned shortcut can delay a visit past the depth limit. A walk with
    // only a star cycle left also needs the full queue to report its endpoint.
    if (
      prunedSteps.length > 0 &&
      (hitDepthCutoff ||
        (!incomplete &&
          !terminal &&
          prunedSteps.some(({ file, hops }) =>
            reachesStarCycle(file, MAX_REEXPORT_DEPTH - hops),
          )))
    ) {
      return resolve(fromFile, fromName, false);
    }
    const end = incomplete ?? terminal ?? queue.at(-1);
    if (!end) return null;
    return {
      from_file: fromFile,
      from_name: fromName,
      to_file: end.file,
      to_name: end.name,
      hops: end.hops,
      truncated: terminal && !incomplete ? 0 : 1,
    };
  };

  return { localNames, named, starTargets, resolve, getStarRoutes, loadFile };
}

/** Materialise named re-exports and unambiguous names exposed by star barrels. */
export function resolveReExportChains(
  db: CodemapDatabase,
  onWalk?: (queuedSteps: number) => void,
): ReExportChainRow[] {
  const { localNames, named, starTargets, resolve, getStarRoutes } =
    loadExportGraph(db, false, onWalk);

  const out: ReExportChainRow[] = [];
  for (const [file, names] of named) {
    for (const name of names.keys()) {
      const chain = resolve(file, name);
      if (chain) out.push(chain);
    }
  }
  for (const [file, targets] of starTargets) {
    if (targets.size === 0) {
      out.push({
        from_file: file,
        from_name: "*",
        to_file: file,
        to_name: "*",
        hops: 0,
        truncated: 1,
      });
      continue;
    }
    for (const name of getStarRoutes(file, targets).byName.keys()) {
      if (localNames.get(file)?.has(name) || named.get(file)?.has(name))
        continue;
      const chain = resolve(file, name);
      if (chain) out.push(chain);
    }
  }
  return out;
}

/** Truncates + rewrites `re_export_chains` from current exports/imports. */
export function persistReExportChains(db: CodemapDatabase) {
  db.run("DELETE FROM re_export_chains");
  insertReExportChains(db, resolveReExportChains(db));
}

/** Replace bindings for the resolved scope, including references now unresolved. */
export function persistBindings(
  db: CodemapDatabase,
  rows: BindingRow[],
  filePaths?: string[],
) {
  db.transaction(() => {
    if (filePaths === undefined) {
      db.run("DELETE FROM bindings");
    } else {
      for (const path of filePaths) {
        db.run(
          'DELETE FROM bindings WHERE reference_id IN (SELECT id FROM "references" WHERE file_path = ?)',
          [path],
        );
      }
    }
    insertBindings(db, rows);
  })();
}
