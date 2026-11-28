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

interface SymbolEntry {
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
  symbolsByFile: Map<string, Map<string, SymbolEntry[]>>;
  scopeParents: Map<string, Map<number, number | null>>;
  importsByFile: Map<string, Map<string, ImportSpec>>;
  depsByFile: Map<string, Map<string, string>>;
  exportGraph: ReturnType<typeof loadExportGraph>;
}

const SOURCE_EXTS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
];

/**
 * Resolve a relative-path re-export source (`./foo`, `../bar`) against the
 * indexed-paths set. Returns the first matching file path. Bare specifiers
 * (`react`, `lodash`) return null — those are external.
 */
function resolveReExport(
  fromFile: string,
  source: string,
  indexedPaths: Set<string>,
): string | null {
  if (!source.startsWith(".")) return null;
  const fromDir = fromFile.includes("/")
    ? fromFile.slice(0, fromFile.lastIndexOf("/"))
    : "";
  // Posix-join — strip './' / '../' segments without OS-specific helpers.
  const segs: string[] = fromDir ? fromDir.split("/") : [];
  for (const part of source.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      segs.pop();
      continue;
    }
    segs.push(part);
  }
  const base = segs.join("/");
  if (indexedPaths.has(base)) return base;
  for (const ext of SOURCE_EXTS) {
    if (indexedPaths.has(base + ext)) return base + ext;
  }
  for (const ext of SOURCE_EXTS) {
    const idx = `${base}/index${ext}`;
    if (indexedPaths.has(idx)) return idx;
  }
  return null;
}

export function loadBindingIndexContext(
  db: CodemapDatabase,
): BindingIndexContext {
  const symbolsByFile = new Map<string, Map<string, SymbolEntry[]>>();
  const symbolRows = db
    .query<{
      id: number;
      file_path: string;
      name: string;
      scope_local_id: number;
    }>("SELECT id, file_path, name, scope_local_id FROM symbols")
    .all();
  for (const s of symbolRows) {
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

  const scopeParents = new Map<string, Map<number, number | null>>();
  const scopeRows = db
    .query<{
      file_path: string;
      local_id: number;
      parent_local_id: number | null;
    }>("SELECT file_path, local_id, parent_local_id FROM scopes")
    .all();
  for (const s of scopeRows) {
    let m = scopeParents.get(s.file_path);
    if (!m) {
      m = new Map();
      scopeParents.set(s.file_path, m);
    }
    m.set(s.local_id, s.parent_local_id);
  }

  const importsByFile = new Map<string, Map<string, ImportSpec>>();
  const impRows = db
    .query<{
      file_path: string;
      source: string;
      imported_name: string;
      local_name: string;
      linked_import_id: number | null;
      resolved_path: string | null;
    }>(
      `SELECT s.file_path, s.source, s.imported_name, s.local_name,
              i.id AS linked_import_id, i.resolved_path
       FROM import_specifiers s LEFT JOIN imports i ON i.id = s.import_id`,
    )
    .all();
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
  const depRows = db
    .query<{ file_path: string; source: string; resolved_path: string | null }>(
      "SELECT file_path, source, resolved_path FROM imports WHERE resolved_path IS NOT NULL",
    )
    .all();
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
    symbolsByFile,
    scopeParents,
    importsByFile,
    depsByFile,
    exportGraph: loadExportGraph(db),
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

/** Include transitive barrels and their direct importers, including deleted targets. */
export function expandBindingResolveScope(
  db: CodemapDatabase,
  changedPaths: string[],
): string[] {
  if (changedPaths.length === 0) return [];
  const indexedPaths = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((r) => r.path),
  );
  for (const path of changedPaths) indexedPaths.add(path);
  const consumers = new Map<string, Set<string>>();
  const add = (target: string, consumer: string) => {
    let paths = consumers.get(target);
    if (!paths) consumers.set(target, (paths = new Set()));
    paths.add(consumer);
  };
  // Re-exports are not dependency edges. Use the binding resolver's path rules
  // on the literal specifier; the parser never emits the `.default` suffix.
  for (const row of db
    .query<{ file_path: string; re_export_source: string }>(
      "SELECT file_path, re_export_source FROM exports WHERE is_re_export = 1 AND re_export_source IS NOT NULL",
    )
    .all()) {
    const target = resolveReExport(
      row.file_path,
      row.re_export_source,
      indexedPaths,
    );
    if (target) add(target, row.file_path);
  }
  const scope = new Set(changedPaths);
  for (const path of scope) {
    for (const consumer of consumers.get(path) ?? []) scope.add(consumer);
  }
  const targets = new Set(scope);
  for (const row of db
    .query<{ file_path: string; resolved_path: string }>(
      "SELECT file_path, resolved_path FROM imports WHERE resolved_path IS NOT NULL",
    )
    .all())
    if (targets.has(row.resolved_path)) scope.add(row.file_path);
  return [...scope];
}

export function resolveBindings(
  db: CodemapDatabase,
  filePaths?: string[],
): BindingRow[] {
  const ctx = loadBindingIndexContext(db);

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
  const {
    symbolsByFile,
    scopeParents,
    importsByFile,
    depsByFile,
    exportGraph,
  } = ctx;
  // Same-file scope walk — innermost match wins (shadow-correct).
  const fileSymbols = symbolsByFile.get(ref.file_path);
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
      const exportName = imp.imported_name;
      const localName = exportGraph.localNames.get(targetFile)?.get(exportName);
      const explicit = exportGraph.named.get(targetFile)?.has(exportName);
      const chain =
        localName === undefined &&
        (explicit || exportGraph.starTargets.has(targetFile))
          ? exportGraph.resolve(targetFile, exportName)
          : null;
      const resolved = chain?.truncated === 0 ? chain : null;
      if (localName !== undefined || explicit || resolved) {
        const targetSymbols = resolved
          ? symbolsByFile.get(resolved.to_file)
          : localName !== undefined
            ? symbolsByFile.get(targetFile)
            : undefined;
        const symList = targetSymbols?.get(
          resolved?.to_name ?? localName ?? exportName,
        );
        const targetSym = symList?.find((s) => s.scope_local_id === 0);
        return {
          reference_id: ref.id,
          resolved_symbol_id: targetSym?.id ?? null,
          resolution_kind: resolved ? "re-exported" : "imported",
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

function loadExportGraph(db: CodemapDatabase) {
  const indexedPaths = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((r) => r.path),
  );
  const localNames = new Map<string, Map<string, string>>();
  const named = new Map<
    string,
    Map<string, { file: string | null; name: string }>
  >();
  const starTargets = new Map<string, Set<string>>();
  const expRows = db
    .query<{
      file_path: string;
      name: string;
      is_re_export: number;
      re_export_source: string | null;
      re_export_imported_name: string | null;
    }>(
      "SELECT file_path, name, is_re_export, re_export_source, re_export_imported_name FROM exports",
    )
    .all();
  for (const row of expRows) {
    const file = row.file_path;
    if (row.is_re_export !== 1 || !row.re_export_source) {
      const names = localNames.get(file) ?? new Map<string, string>();
      names.set(row.name, row.re_export_imported_name ?? row.name);
      localNames.set(file, names);
      continue;
    }

    const target = resolveReExport(file, row.re_export_source, indexedPaths);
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

  const resolve = (
    fromFile: string,
    fromName: string,
  ): ReExportChainRow | null => {
    const queue = [{ file: fromFile, name: fromName, hops: 0 }];
    const visited = new Set<string>();
    let terminal: (typeof queue)[number] | undefined;
    let incomplete: (typeof queue)[number] | undefined;
    for (const step of queue) {
      const { file, name, hops } = step;
      const key = `${file}\0${name}`;
      if (visited.has(key)) continue;
      visited.add(key);

      const localName = localNames.get(file)?.get(name);
      if (localName !== undefined) {
        if (
          terminal &&
          (terminal.file !== file || terminal.name !== localName)
        ) {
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
        }
      } else if (targets?.size) {
        if (hops < MAX_REEXPORT_DEPTH) {
          for (const target of targets) {
            queue.push({ file: target, name, hops: hops + 1 });
          }
        } else {
          incomplete ??= step;
        }
      }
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

  return { localNames, named, starTargets, resolve };
}

/** Materialise named re-exports and unambiguous names exposed by star barrels. */
export function resolveReExportChains(db: CodemapDatabase): ReExportChainRow[] {
  const { localNames, named, starTargets, resolve } = loadExportGraph(db);

  // Breadth-first discovery visits each file once at its shortest star distance.
  const discoverStarNames = (fromFile: string): Set<string> => {
    const names = new Set<string>();
    const visited = new Set([fromFile]);
    let frontier = [fromFile];
    for (
      let depth = 1;
      depth <= MAX_REEXPORT_DEPTH && frontier.length;
      depth++
    ) {
      const next: string[] = [];
      for (const file of frontier) {
        for (const target of starTargets.get(file) ?? []) {
          if (visited.has(target)) continue;
          visited.add(target);
          next.push(target);
          for (const name of localNames.get(target)?.keys() ?? [])
            names.add(name);
          for (const name of named.get(target)?.keys() ?? []) names.add(name);
        }
      }
      frontier = next;
    }
    names.delete("default");
    return names;
  };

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
    for (const name of discoverStarNames(file)) {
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
