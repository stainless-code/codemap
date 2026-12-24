/**
 * Binding resolver per [R.12]. Two-phase: one SELECT per table into
 * memory, then per-reference resolution in scope-walk → imports →
 * globals → unresolved order. Re-export chains defer to Tier 6.
 */

import { appendRows } from "../append-rows";
import type {
  BindingRow,
  CodemapDatabase,
  ReExportChainRow,
  ReferenceRow,
  ScopeRow,
  SymbolRow,
} from "../db";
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

type IndexedSymbol = SymbolEntry &
  Pick<
    SymbolRow,
    | "file_path"
    | "name"
    | "line_start"
    | "is_exported"
    | "kind"
    | "body_line_count"
  > & {
    /**
     * `declare global { namespace X }`. The parser resets an augmentation body
     * to module scope, so only the signature tells the two declaration spaces
     * apart — a file-local `namespace X` must win over it.
     */
    globalAugmentation?: boolean;
    moduleSignature?: boolean;
  };

type NamespaceScope = Pick<
  ScopeRow,
  | "file_path"
  | "local_id"
  | "parent_local_id"
  | "owner_symbol_name"
  | "line_start"
>;

type NamespaceDeclaration = Pick<
  SymbolRow,
  "is_exported" | "signature" | "scope_local_id"
>;

function namespaceDeclarationKey(
  filePath: string,
  name: string | null,
  line: number,
  scopeLocalId: number,
): string {
  // Two same-named namespaces can share a source line (`namespace A {} namespace
  // A {}` nested in different scopes), so the declaring scope is part of the
  // identity. Redeclarations in the SAME scope still merge into one group.
  return JSON.stringify([filePath, name, line, scopeLocalId]);
}

/**
 * Namespace declaration for a scope row, keyed by the declaration's enclosing
 * scope. The scope row's parent is that same scope, except in a global
 * augmentation where the parser resets the declaration to module scope (0).
 */
function takeNamespaceDeclaration(
  declarations: Map<string, NamespaceDeclaration[]>,
  file: string,
  name: string | null,
  line: number,
  parentLocalId: number | null,
): NamespaceDeclaration | undefined {
  for (const scopeLocalId of [parentLocalId ?? 0, 0]) {
    const list = declarations.get(
      namespaceDeclarationKey(file, name, line, scopeLocalId),
    );
    const declaration = list?.shift();
    if (declaration) return declaration;
  }
  return undefined;
}

export function isQuotedModule(
  signature: SymbolRow["signature"] | undefined,
): boolean {
  return /^(?:declare )?module ["']/.test(signature ?? "");
}

/**
 * `declare global { namespace X }`. The parser resets an augmentation body to
 * module scope, so the scope row cannot tell the declaration apart from a
 * file-local `namespace X` and the signature carries the marker instead. The
 * two declare different spaces: a global augmentation never merges with a
 * file-local declaration of the same name.
 */
export function isGlobalAugmentation(
  signature: SymbolRow["signature"] | null | undefined,
): boolean {
  return /^(?:declare )?global /.test(signature ?? "");
}

/**
 * Group keys of one namespace scope. Membership never looks at `export`:
 * TypeScript merges same-named declarations in one scope either way, and the
 * modifier only decides whether the group is published (see
 * `isNamespaceGroupExported`) and how far it reaches (see
 * `assignNamespaceGroups`):
 *
 * - a published group merges across the declarations of its parent, so two
 *   exported `Outer.API` declarations in two `namespace Outer` blocks are one
 *   namespace (`merged`) — only for the declarations that carry `export`
 *   themselves, see `assignNamespaceGroups`;
 * - a group nothing exports stays inside the declaration that holds it, so the
 *   `namespace P` of two `Outer` declarations are two private namespaces and a
 *   member of one is not visible in the other (`local`);
 * - at module level both anchors are the same scope, so the declarations merge
 *   whatever the modifier says.
 *
 * `external` and `globalAugmentation` separate the declaration spaces that
 * reset to module scope: an ambient external module and a `declare global`
 * body each hold their own declarations, which a module-level `namespace` of
 * the same name does not join.
 */
function namespaceGroupKeys(
  file: string,
  parent: number,
  parentAnchor: number | undefined,
  name: string | null,
  external: boolean,
  globalAugmentation: boolean,
): { merged: string; local: string } {
  if (parentAnchor === undefined) {
    const key = JSON.stringify([
      file,
      parent,
      name,
      external,
      globalAugmentation,
    ]);
    return { merged: key, local: key };
  }
  return {
    merged: JSON.stringify([
      file,
      parentAnchor,
      name,
      external,
      globalAugmentation,
    ]),
    local: JSON.stringify([
      file,
      parent,
      name,
      external,
      globalAugmentation,
      "local",
    ]),
  };
}

/** Namespace scope row plus the facts grouping needs, resolved once. */
interface NamespaceScopeFacts {
  scope: NamespaceScope;
  /** Scope that contains the namespace: the key of its declaration row. */
  parent: number;
  external: boolean;
  globalAugmentation: boolean;
  exported: boolean;
  /** Nesting depth, so parents are grouped before their children. */
  depth: number;
}

function scopeDepth(
  parents: ReadonlyMap<number, number | null> | undefined,
  localId: number,
): number {
  let depth = 0;
  const seen = new Set<number>();
  let current = parents?.get(localId) ?? null;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    depth += 1;
    current = parents?.get(current) ?? null;
  }
  return depth;
}

/**
 * Assign every namespace scope to its merged group. A group spans the
 * declarations of one name in one scope, which may sit in different parent
 * declarations; a group is published when any of its declarations is exported,
 * and only then does it merge across those parent declarations.
 *
 * Merging across parent declarations is per declaration, not per name: a
 * declaration with no `export` does not join a published declaration that sits
 * in another block. TypeScript keeps `namespace Outer { namespace API {} }`
 * separate from `namespace Outer { export namespace API {} }` — the private one
 * stays local to its block, while two exported declarations do merge.
 */
function assignNamespaceGroups(
  facts: readonly NamespaceScopeFacts[],
  groups: Map<string, Map<number, number>>,
  groupIds: Map<string, number>,
  byDeclaration: Map<string, Map<string, number>>,
): void {
  const anchors = new Map<string, Map<number, number>>();
  // Parents before children: a deep scope anchors on the group its parent
  // scope already landed in.
  const ordered = [...facts].sort((a, b) => {
    const file = compareStrings(a.scope.file_path, b.scope.file_path);
    return file !== 0
      ? file
      : a.depth - b.depth || a.scope.local_id - b.scope.local_id;
  });
  for (let index = 0; index < ordered.length;) {
    const file = ordered[index].scope.file_path;
    const depth = ordered[index].depth;
    let end = index;
    while (
      end < ordered.length &&
      ordered[end].scope.file_path === file &&
      ordered[end].depth === depth
    ) {
      end += 1;
    }
    const level = ordered.slice(index, end);
    index = end;

    let fileAnchors = anchors.get(file);
    if (!fileAnchors) {
      fileAnchors = new Map();
      anchors.set(file, fileAnchors);
    }
    const parentAnchors = level.map((entry) => fileAnchors.get(entry.parent));
    const keys = level.map((entry, position) =>
      namespaceGroupKeys(
        file,
        entry.parent,
        parentAnchors[position],
        entry.scope.owner_symbol_name,
        entry.external,
        entry.globalAugmentation,
      ),
    );
    // Which parent declarations a published group reaches: a declaration joins
    // the merged group when it is exported itself, or when it shares its parent
    // declaration with an exported one (the same declaration space, so the two
    // always merge). The whole level is in hand, so one pass answers it.
    const publishedParents = new Map<string, Set<number>>();
    level.forEach((entry, position) => {
      if (!entry.exported) return;
      const merged = keys[position].merged;
      const parents = publishedParents.get(merged);
      if (parents) parents.add(entry.parent);
      else publishedParents.set(merged, new Set([entry.parent]));
    });

    let fileGroups = groups.get(file);
    if (!fileGroups) {
      fileGroups = new Map();
      groups.set(file, fileGroups);
    }
    let fileByDeclaration = byDeclaration.get(file);
    if (!fileByDeclaration) {
      fileByDeclaration = new Map();
      byDeclaration.set(file, fileByDeclaration);
    }
    level.forEach((entry, position) => {
      const merged = keys[position].merged;
      const publishedIn = publishedParents.get(merged);
      const key =
        publishedIn && (entry.exported || publishedIn.has(entry.parent))
          ? merged
          : keys[position].local;
      let group = groupIds.get(key);
      if (group === undefined) {
        // Group IDs are distinct from lexical scope IDs.
        group = -(groupIds.size + 1);
        groupIds.set(key, group);
      }
      fileGroups.set(entry.scope.local_id, group);
      fileAnchors.set(entry.scope.local_id, group);
      fileByDeclaration.set(
        namespaceDeclarationKey(
          file,
          entry.scope.owner_symbol_name,
          entry.scope.line_start,
          entry.parent,
        ),
        group,
      );
    });
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The declaration facts that key a namespace's merged group. */
interface NamespaceDeclarationKeyInput {
  name: string;
  line_start: number;
  scope_local_id: number;
}

/**
 * Merged group a namespace declaration's body belongs to. A declaration row
 * records the scope that *contains* the namespace, so the declaration's own
 * (name, line, containing scope) is what the loaded index keys groups by.
 */
function namespaceGroupOfDeclaration(
  file: string,
  declaration: NamespaceDeclarationKeyInput,
  namespaceGroupByDeclaration: ReadonlyMap<string, ReadonlyMap<string, number>>,
): number | undefined {
  return namespaceGroupByDeclaration
    .get(file)
    ?.get(
      namespaceDeclarationKey(
        file,
        declaration.name,
        declaration.line_start,
        declaration.scope_local_id,
      ),
    );
}

/**
 * Whether a namespace declaration's merged group is exported. TypeScript merges
 * same-named declarations, so one `export` publishes every declaration of the
 * group: `namespace API {}` followed by `export namespace API {}` exports both.
 * The single row a name lookup happens to return may not be the exported one,
 * so the group answers instead of that row. Group membership never looks at the
 * modifier (see `namespaceGroupKeys`): this is the one place exportedness is
 * read for a namespace.
 */
export function isNamespaceGroupExported<
  T extends Pick<
    IndexedSymbol,
    "kind" | "name" | "line_start" | "scope_local_id" | "is_exported"
  >,
>(
  file: string,
  declaration: NamespaceDeclarationKeyInput,
  symbolsInFile: (file: string) => Map<string, T[]> | undefined,
  namespaceGroupByDeclaration: ReadonlyMap<string, ReadonlyMap<string, number>>,
): boolean {
  const group = namespaceGroupOfDeclaration(
    file,
    declaration,
    namespaceGroupByDeclaration,
  );
  const candidates = symbolsInFile(file)
    ?.get(declaration.name)
    ?.filter((symbol) => symbol.kind === "namespace");
  return (
    candidates?.some((candidate) => {
      if (candidate.is_exported !== 1) return false;
      const candidateGroup = namespaceGroupOfDeclaration(
        file,
        candidate,
        namespaceGroupByDeclaration,
      );
      // A declaration the scope index never saw has no group; the containing
      // scope is the coarser answer for that partial load.
      return group === undefined || candidateGroup === undefined
        ? candidate.scope_local_id === declaration.scope_local_id
        : candidateGroup === group;
    }) ?? false
  );
}

/**
 * Member of a merged namespace group at `scope` that satisfies `matches`.
 * A matcher is a hard filter: a sibling declaration in the other TypeScript
 * lookup space is not a fallback candidate.
 */
export function findMergedNamespaceMember<
  T extends Pick<IndexedSymbol, "is_exported" | "scope_local_id">,
>(
  candidates: readonly T[],
  scope: number,
  groups: ReadonlyMap<number, number> | undefined,
  matches?: (candidate: T) => boolean,
): T | undefined {
  const group = groups?.get(scope);
  if (group === undefined) return undefined;

  for (const candidate of candidates) {
    if (
      !candidate.is_exported ||
      groups?.get(candidate.scope_local_id) !== group
    )
      continue;
    if (!matches || matches(candidate)) return candidate;
  }
  return undefined;
}

/** Member of a namespace declaration that is exported through its group. */
export function resolveNamespaceMemberSymbol<
  T extends Pick<IndexedSymbol, "scope_local_id" | "is_exported">,
>(
  symbolsInFile: (file: string) => Map<string, T[]> | undefined,
  namespaceGroups: ReadonlyMap<string, ReadonlyMap<number, number>>,
  namespaceGroupByDeclaration: ReadonlyMap<string, ReadonlyMap<string, number>>,
  namespace: {
    file_path: string;
    name: string;
    line_start: number;
    scope_local_id?: number;
  },
  memberName: string,
  matches?: (candidate: T) => boolean,
): T | undefined {
  const group = namespaceGroupByDeclaration
    .get(namespace.file_path)
    ?.get(
      namespaceDeclarationKey(
        namespace.file_path,
        namespace.name,
        namespace.line_start,
        namespace.scope_local_id ?? 0,
      ),
    );
  if (group === undefined) return undefined;
  const candidates = symbolsInFile(namespace.file_path)?.get(memberName);
  if (!candidates?.length) return undefined;
  const groups = namespaceGroups.get(namespace.file_path);
  return candidates.find(
    (candidate) =>
      candidate.is_exported === 1 &&
      groups?.get(candidate.scope_local_id) === group &&
      (!matches || matches(candidate)),
  );
}

/**
 * Member of a namespace a value reference can reach: exported members that
 * occupy the value space (functions, consts, merged classes, enums).
 */
export function resolveNamespaceValueMember(
  ctx: BindingIndexContext,
  namespace: {
    file_path: string;
    name: string;
    line_start: number;
    scope_local_id?: number;
  },
  memberName: string,
): IndexedSymbol | undefined {
  const member = resolveNamespaceMemberSymbol(
    ctx.symbolsInFile,
    ctx.namespaceGroups,
    ctx.namespaceGroupByDeclaration,
    namespace,
    memberName,
    (candidate) => matchesReferenceSpace(candidate, "value"),
  );
  if (member?.kind !== "function" || member.body_line_count != null) {
    return member;
  }
  // An overload set emits signatures before the implementation; a call lands
  // on the implementation when the same declaration scope provides one, and
  // keeps the signature when the body lives elsewhere (e.g. a .d.ts).
  return (
    resolveNamespaceMemberSymbol(
      ctx.symbolsInFile,
      ctx.namespaceGroups,
      ctx.namespaceGroupByDeclaration,
      namespace,
      memberName,
      (candidate) =>
        matchesReferenceSpace(candidate, "value") &&
        candidate.kind === "function" &&
        candidate.body_line_count != null &&
        candidate.scope_local_id === member.scope_local_id,
    ) ?? member
  );
}

function declarationInSpace(
  declarations: readonly IndexedSymbol[],
  first: IndexedSymbol,
  kind: ReferenceRow["kind"],
): IndexedSymbol {
  if (first.scope_local_id !== 0) return first;
  if (kind === "type") {
    if (!first.moduleSignature) return first;
    return (
      declarations.find(
        (entry) => entry.scope_local_id === 0 && !entry.moduleSignature,
      ) ?? first
    );
  }
  if (!["interface", "type", "namespace"].includes(first.kind)) return first;
  return declarations.find((entry) => entry.moduleSignature) ?? first;
}

export function mergedNamespaceOfSignature(
  ctx: BindingIndexContext,
  symbol: IndexedSymbol,
): IndexedSymbol | undefined {
  if (!symbol.moduleSignature) return undefined;
  return ctx
    .symbolsInFile(symbol.file_path)
    ?.get(symbol.name)
    ?.find(
      (candidate) =>
        candidate.kind === "namespace" &&
        candidate.scope_local_id === 0 &&
        !candidate.globalAugmentation,
    );
}

interface ImportSpec {
  source: string;
  imported_name: string;
  resolved_path?: string | null;
}

/** In-memory indexes shared by reference binding and call-site resolution. */
export interface BindingIndexContext {
  symbolsInFile: (file: string) => Map<string, IndexedSymbol[]> | undefined;
  /** Full symbol row for a resolved id (call-site member receivers). */
  symbolsById: (id: number) => IndexedSymbol | undefined;
  scopeParents: Map<string, Map<number, number | null>>;
  namespaceGroups: Map<string, Map<number, number>>;
  namespaceGroupByDeclaration: Map<string, Map<string, number>>;
  /**
   * Scoped contexts index only the run's files. A namespace receiver can be
   * declared outside that set, so its declaration groups are loaded into the
   * index on demand (same idea as `symbolsInFile` and `exportGraph`).
   */
  ensureNamespaceIndexForFile: (file: string) => void;
  importsByFile: Map<string, Map<string, ImportSpec>>;
  depsByFile: Map<string, Map<string, string>>;
  /**
   * Local identifier of `export { Foo }` / `export default Foo`. The export
   * publishes whatever the name denotes, so it binds in both lookup spaces.
   */
  isExportSite: (file: string, line: number, column: number) => boolean;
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
  if (filePaths.length === 1) {
    return db
      .query<T>(sql + ` AND ${fileColumn} = ?` + order)
      .all(filePaths[0]!);
  }
  // One statement per chunk: a scoped pass can name thousands of files, and
  // SQLite caps the parameters of a single statement.
  const rows: T[] = [];
  for (let i = 0; i < filePaths.length; i += BINDING_IN_CHUNK) {
    const chunk = filePaths.slice(i, i + BINDING_IN_CHUNK);
    appendRows(
      rows,
      db
        .query<T>(
          `${sql} AND ${fileColumn} IN (${chunk.map(() => "?").join(",")})${order}`,
        )
        .all(...chunk),
    );
  }
  return rows;
}

/** SQLite caps one statement's parameters; chunk `IN` lists well under it. */
const BINDING_IN_CHUNK = 400;

export function loadScopeIndex(
  db: CodemapDatabase,
  { filePaths }: { filePaths?: readonly string[] } = {},
) {
  const namespaceDeclarations = new Map<string, NamespaceDeclaration[]>();
  const declarations = bindingRows<
    NamespaceDeclaration & Pick<SymbolRow, "file_path" | "name" | "line_start">
  >(
    db,
    `SELECT file_path, name, line_start, scope_local_id, is_exported, signature
     FROM symbols WHERE kind = 'namespace'`,
    filePaths,
    "file_path",
    " ORDER BY id",
  );
  for (const declaration of declarations) {
    const key = namespaceDeclarationKey(
      declaration.file_path,
      declaration.name,
      declaration.line_start,
      declaration.scope_local_id ?? 0,
    );
    let list = namespaceDeclarations.get(key);
    if (!list) {
      list = [];
      namespaceDeclarations.set(key, list);
    }
    list.push(declaration);
  }

  const scopeParents = new Map<string, Map<number, number | null>>();
  const namespaceGroups = new Map<string, Map<number, number>>();
  const namespaceGroupByDeclaration = new Map<string, Map<string, number>>();
  const groupIds = new Map<string, number>();
  const scopeRows = bindingRows<NamespaceScope & Pick<ScopeRow, "kind">>(
    db,
    `SELECT file_path, local_id, parent_local_id, kind, owner_symbol_name, line_start
     FROM scopes WHERE 1`,
    filePaths,
    "file_path",
    " ORDER BY file_path, local_id",
  );
  const namespaceScopes: NamespaceScopeFacts[] = [];
  for (const s of scopeRows) {
    let m = scopeParents.get(s.file_path);
    if (!m) {
      m = new Map();
      scopeParents.set(s.file_path, m);
    }
    m.set(s.local_id, s.parent_local_id);
    if (s.kind !== "namespace") continue;
    const declaration = takeNamespaceDeclaration(
      namespaceDeclarations,
      s.file_path,
      s.owner_symbol_name,
      s.line_start,
      s.parent_local_id,
    );
    namespaceScopes.push({
      scope: s,
      parent: declaration?.scope_local_id ?? s.parent_local_id ?? 0,
      external: isQuotedModule(declaration?.signature),
      globalAugmentation: isGlobalAugmentation(declaration?.signature),
      exported: declaration?.is_exported === 1,
      depth: scopeDepth(scopeParents.get(s.file_path), s.local_id),
    });
  }
  assignNamespaceGroups(
    namespaceScopes,
    namespaceGroups,
    groupIds,
    namespaceGroupByDeclaration,
  );

  return { scopeParents, namespaceGroups, namespaceGroupByDeclaration };
}

export function loadBindingIndexContext(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): BindingIndexContext {
  const symbolsByFile = new Map<string, Map<string, IndexedSymbol[]>>();
  const symbolsById = new Map<number, IndexedSymbol>();
  const loadedSymbols = new Set<string>();
  const loadSymbols = (paths?: readonly string[]) => {
    const rows = bindingRows<
      IndexedSymbol & Pick<SymbolRow, "file_path" | "name" | "signature">
    >(
      db,
      `SELECT id, file_path, name, line_start, scope_local_id, is_exported, kind,
              body_line_count,
              CASE WHEN kind = 'namespace' OR (
                kind = 'function' AND body_line_count IS NULL AND scope_local_id = 0
              ) THEN signature END AS signature
       FROM symbols WHERE 1`,
      paths,
      "file_path",
      " ORDER BY id",
    );
    for (const s of rows) {
      if (s.kind === "namespace" && isQuotedModule(s.signature)) continue;
      const symbol: IndexedSymbol = {
        id: s.id,
        file_path: s.file_path,
        name: s.name,
        line_start: s.line_start,
        scope_local_id: s.scope_local_id,
        is_exported: s.is_exported,
        kind: s.kind,
        body_line_count: s.body_line_count,
        globalAugmentation:
          s.kind === "namespace" && isGlobalAugmentation(s.signature),
        moduleSignature:
          s.kind === "function" &&
          s.signature !== null &&
          !isGlobalAugmentation(s.signature),
      };
      symbolsById.set(symbol.id, symbol);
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
      list.push(symbol);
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
  // Scoped contexts load files lazily; a receiver symbol can live outside the
  // scope, so fall back to a primary-key read and cache the row.
  const findSymbolById = (id: number): IndexedSymbol | undefined => {
    const cached = symbolsById.get(id);
    if (cached) return cached;
    const row = db
      .query<IndexedSymbol>(
        `SELECT id, file_path, name, line_start, scope_local_id, is_exported, kind, body_line_count
         FROM symbols WHERE id = ?`,
      )
      .get(id);
    if (row) symbolsById.set(row.id, row);
    return row ?? undefined;
  };

  const { scopeParents, namespaceGroups, namespaceGroupByDeclaration } =
    loadScopeIndex(db, { filePaths });
  const namespaceIndexFiles = new Set<string>();
  const ensureNamespaceIndexForFile = (file: string) => {
    if (
      !filePaths ||
      namespaceGroups.has(file) ||
      namespaceIndexFiles.has(file)
    ) {
      return;
    }
    namespaceIndexFiles.add(file);
    const loaded = loadScopeIndex(db, { filePaths: [file] });
    for (const [path, parents] of loaded.scopeParents) {
      if (!scopeParents.has(path)) scopeParents.set(path, parents);
    }
    for (const [path, groups] of loaded.namespaceGroups) {
      if (!namespaceGroups.has(path)) namespaceGroups.set(path, groups);
    }
    for (const [path, byDeclaration] of loaded.namespaceGroupByDeclaration) {
      if (!namespaceGroupByDeclaration.has(path)) {
        namespaceGroupByDeclaration.set(path, byDeclaration);
      }
    }
  };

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

  const exportSites = new Map<string, Set<string>>();
  const exportRows = bindingRows<{
    file_path: string;
    local_line: number | null;
    local_column: number | null;
  }>(
    db,
    `SELECT file_path, local_line, local_column FROM exports
     WHERE is_re_export = 0 AND local_line IS NOT NULL AND local_column IS NOT NULL`,
    filePaths,
    "file_path",
  );
  for (const r of exportRows) {
    if (r.local_line === null || r.local_column === null) continue;
    let sites = exportSites.get(r.file_path);
    if (!sites) {
      sites = new Set();
      exportSites.set(r.file_path, sites);
    }
    sites.add(`${r.local_line}:${r.local_column}`);
  }

  return {
    symbolsInFile,
    symbolsById: findSymbolById,
    scopeParents,
    namespaceGroups,
    namespaceGroupByDeclaration,
    ensureNamespaceIndexForFile,
    importsByFile,
    depsByFile,
    isExportSite: (file, line, column) =>
      exportSites.get(file)?.has(`${line}:${column}`) ?? false,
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
    kind?: ReferenceRow["kind"];
  },
): Pick<BindingRow, "resolved_symbol_id" | "resolution_kind" | "is_external"> {
  const binding = resolveOne(
    {
      id: 0,
      file_path: site.file_path,
      name: site.name,
      scope_local_id: site.scope_local_id,
      kind: site.kind ?? "value",
      // Call sites are not export identifiers: no cross-space fallback.
      line_start: 0,
      column_start: 0,
      is_write: 0,
      unindexed_scope_local_id: null,
      is_qualifier: 0,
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
    const changedAndBarrels = [...scope];
    for (const path of changedAndBarrels) {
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

interface NamesAt {
  names: Set<string>;
  /** Names that arrived through `export *`. */
  starred: Set<string>;
}

/** Follows names from the files that publish them through every re-export. */
function followReExports(
  db: CodemapDatabase,
  published: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, NamesAt> {
  const reExportsOf = db.query<{
    file_path: string;
    name: string;
    imported_name: string | null;
  }>(
    `SELECT e.file_path, e.name, e.re_export_imported_name AS imported_name
     FROM dependencies d
     CROSS JOIN exports e ON e.file_path = d.from_path
       AND e.is_re_export = 1 AND e.re_export_resolved_path = d.to_path
     WHERE d.to_path = ? AND d.kind = 'static'`,
  );
  const reached = new Map<string, NamesAt>();
  const pending: { path: string; added: string[] }[] = [];
  const add = (path: string, more: Iterable<string>, isStar = false): void => {
    let at = reached.get(path);
    if (at === undefined) {
      at = { names: new Set(), starred: new Set() };
      reached.set(path, at);
    }
    const added: string[] = [];
    for (const name of more) {
      if (isStar) at.starred.add(name);
      if (at.names.has(name)) continue;
      at.names.add(name);
      added.push(name);
    }
    if (added.length > 0) pending.push({ path, added });
  };
  for (const [path, names] of published) add(path, names);
  for (const { path, added } of pending) {
    for (const { file_path, name, imported_name } of reExportsOf.all(path)) {
      if (name === "*") {
        add(
          file_path,
          added.filter((other) => other !== "default"),
          true,
        );
      } else if (imported_name === null || added.includes(imported_name)) {
        add(file_path, [name]);
      }
    }
  }
  return reached;
}

/**
 * Files that import one of the names from the file that publishes it, directly
 * or through re-exports.
 */
export function filesImportingNames(
  db: CodemapDatabase,
  published: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  // A whole module may be used for any name.
  const importersOf = db.query<{ file_path: string }>(
    `SELECT DISTINCT i.file_path
     FROM imports i LEFT JOIN import_specifiers s ON s.import_id = i.id
     WHERE i.resolved_path = ? AND (
       s.imported_name = '*'
       OR s.imported_name IN (SELECT value FROM json_each(?))
       OR s.id IS NULL AND i.specifiers <> '[]'
     )`,
  );
  const files = new Set<string>();
  for (const [path, { names }] of followReExports(db, published)) {
    if (names.size === 0) continue;
    for (const row of importersOf.all(path, JSON.stringify([...names]))) {
      files.add(row.file_path);
    }
  }
  return [...files];
}

/**
 * Whether `export *` publishes one of the names next to the same name from
 * another file, there or in the file itself. They hide each other, so a type
 * can appear or vanish.
 */
export function canHideNames(
  db: CodemapDatabase,
  path: string,
  names: ReadonlySet<string>,
): boolean {
  const reached = followReExports(db, new Map([[path, names]]));
  const starred = new Set(
    [...reached.values()].flatMap((at) => [...at.starred]),
  );
  const hasStar =
    db
      .query("SELECT 1 FROM exports WHERE file_path = ? AND name = '*' LIMIT 1")
      .get(path) != null;
  if (hasStar) for (const name of names) starred.add(name);
  if (starred.size === 0) return false;
  return (
    db
      .query(
        `SELECT 1 FROM json_each(?) wanted
         CROSS JOIN exports other ON other.name = wanted.value
         WHERE other.file_path NOT IN (SELECT value FROM json_each(?))
         LIMIT 1`,
      )
      .get(JSON.stringify([...starred]), JSON.stringify([...reached.keys()])) !=
    null
  );
}

interface ReferenceSite {
  id: number;
  file_path: string;
  name: string;
  scope_local_id: number;
  kind: ReferenceRow["kind"];
  line_start: number;
  column_start: number;
  is_write: number;
  unindexed_scope_local_id: number | null;
  is_qualifier: number;
}

// Skip kind='member' refs — property access RHS isn't a binding.
// Consumers querying for member usage filter `kind='member'` directly.
const REFERENCE_SITES_SQL = `SELECT id, file_path, name, scope_local_id, kind, line_start, column_start, is_write, unindexed_scope_local_id, is_qualifier FROM "references" WHERE kind != 'member'`;

export function resolveBindings(
  db: CodemapDatabase,
  filePaths?: string[],
): BindingRow[] {
  if (filePaths?.length === 0) return [];
  // Chunking keeps a scoped pass to one statement per chunk instead of one
  // per path.
  const refs = bindingRows<ReferenceSite>(db, REFERENCE_SITES_SQL, filePaths);

  const ctx = loadBindingIndexContext(db, filePaths);
  return refs.map((ref) => resolveOne(ref, ctx));
}

const MAX_REEXPORT_DEPTH = 10;

/**
 * Star-route cache bounds (#381). A barrel's route table costs one branch
 * reference per (exported name, star target) pair, so heavily overlapping
 * barrels would retain the full cross-product. A barrel whose table does not
 * fit the remaining budget keeps no table and answers each lookup from a file →
 * targets index instead, so retained memory stays bounded. The index has its own
 * budget (`totalReachEntries`); once a pass has spent both, the remaining
 * barrels answer lookups by scanning their targets' reaches. That trades CPU for
 * a hard memory ceiling, and only happens after both budgets are spent. Exported
 * so the regression test can assert the ceilings.
 */
export interface StarRouteCacheLimits {
  /** Branch references retained across every materialised table in one pass. */
  readonly totalBranchRefs: number;
  /**
   * Reach-file entries retained across every on-demand file → targets index in
   * one pass. An index costs one entry per (target, reached file), so this
   * bounds what the table budget cannot: the reach lists themselves.
   */
  readonly totalReachEntries: number;
}

export const STAR_ROUTE_CACHE_LIMITS: StarRouteCacheLimits = {
  totalBranchRefs: 65_536,
  totalReachEntries: 65_536,
};

/** Extra pass options: the cache budget, and nothing else, is settable. */
export interface ReExportChainOptions {
  /**
   * Retention budget override. Tests set it to zero so every star barrel takes
   * the on-demand path and the rows can be compared with the eager pass;
   * production callers leave it out.
   */
  starRouteCache?: Partial<StarRouteCacheLimits>;
}

/** Retained star-route memory accounting, reported by `resolveReExportChains`. */
export interface StarRouteCacheStats {
  /** Name → branches entries retained in memory. */
  materializedEntries: number;
  /** Branch references those entries hold. */
  materializedBranchRefs: number;
  /** Star barrels whose routes are resolved per lookup instead. */
  onDemandBarrels: number;
  /** Reach-file entries those barrels' file → targets indexes retain. */
  onDemandReachEntries: number;
}

/**
 * TypeScript lookup space of a reference kind. Type positions never consult
 * value declarations and vice versa, so a merged-namespace homonym must match
 * the space exactly instead of falling back to the sibling declaration.
 */
function matchesReferenceSpace(
  symbol: IndexedSymbol,
  kind: ReferenceRow["kind"],
): boolean {
  switch (symbol.kind) {
    case "type":
    case "interface":
    case "type-param": {
      return kind === "type";
    }
    // A class member is reached through its object, never by its bare name.
    case "method":
    case "property":
    case "getter":
    case "setter": {
      return false;
    }
    // Class, enum, and namespace declarations occupy both spaces.
    case "class":
    case "enum":
    case "namespace": {
      return true;
    }
    default: {
      return kind !== "type";
    }
  }
}

/**
 * Declaration in the reference's own space at one scope. A namespace creates a
 * namespace name, not a type, so `let record: Model` takes `interface Model`
 * over `namespace Model`. One rule for every type reference: the left side of
 * `Model.Item` is not told apart from a bare `Model` (#383).
 */
function findScopeSpaceMember(
  candidates: readonly IndexedSymbol[],
  inScope: (candidate: IndexedSymbol) => boolean,
  kind: ReferenceRow["kind"],
): IndexedSymbol | undefined {
  if (kind !== "type") {
    return candidates.find(
      (candidate) =>
        inScope(candidate) && matchesReferenceSpace(candidate, kind),
    );
  }
  return candidates.find(
    (candidate) =>
      inScope(candidate) &&
      candidate.kind !== "namespace" &&
      matchesReferenceSpace(candidate, kind),
  );
}

/** Merged-namespace sibling in the reference's own space, same rule. */
function findMergedSpaceMember(
  candidates: readonly IndexedSymbol[],
  scope: number,
  groups: ReadonlyMap<number, number>,
  kind: ReferenceRow["kind"],
): IndexedSymbol | undefined {
  return findMergedNamespaceMember(
    candidates,
    scope,
    groups,
    (candidate) =>
      candidate.kind !== "namespace" && matchesReferenceSpace(candidate, kind),
  );
}

/**
 * Declaration that occupies only the type space at `scope`. Used after the
 * reference's own space misses at an export identifier, which publishes
 * whatever the name denotes.
 */
function findTypeSpaceMember(
  candidates: readonly IndexedSymbol[],
  inScope: (candidate: IndexedSymbol) => boolean,
): IndexedSymbol | undefined {
  return candidates.find(
    (candidate) =>
      inScope(candidate) &&
      matchesReferenceSpace(candidate, "type") &&
      !matchesReferenceSpace(candidate, "value"),
  );
}

function findNamespaceInScope(
  ref: Pick<ReferenceRow, "file_path" | "scope_local_id">,
  { scopeParents }: BindingIndexContext,
  candidates: readonly IndexedSymbol[],
): IndexedSymbol | undefined {
  const parents = scopeParents.get(ref.file_path);
  let scope: number | null = ref.scope_local_id;
  while (scope !== null) {
    const namespace = candidates.find(
      (candidate) =>
        candidate.kind === "namespace" &&
        candidate.scope_local_id === scope &&
        !candidate.globalAugmentation,
    );
    if (namespace || scope === 0) return namespace;
    scope = parents?.get(scope) ?? null;
  }
  return undefined;
}

function resolveOne(
  ref: {
    id: number;
    file_path: string;
    name: string;
    scope_local_id: number;
    kind: ReferenceRow["kind"];
    line_start: number;
    column_start: number;
    is_write: number;
    unindexed_scope_local_id: number | null;
    is_qualifier: number;
  },
  ctx: BindingIndexContext,
): BindingRow {
  const { symbolsInFile, scopeParents, importsByFile, depsByFile } = ctx;
  const exportSite =
    ref.kind !== "type" &&
    ref.is_write === 0 &&
    ctx.isExportSite(ref.file_path, ref.line_start, ref.column_start);
  // Same-file scope walk — innermost match wins (shadow-correct).
  const fileSymbols = symbolsInFile(ref.file_path);
  const candidates = fileSymbols?.get(ref.name);
  if (candidates?.length) {
    const parents = scopeParents.get(ref.file_path);
    const groups = ctx.namespaceGroups.get(ref.file_path);
    let scope: number | null = ref.scope_local_id;
    while (scope !== null && scope !== undefined) {
      if (scope === ref.unindexed_scope_local_id) break;
      // A `declare global` body resets to module scope, so its declarations
      // share the scope row with the file's own: the file-local declaration
      // wins whatever order the two appear in.
      const atScope = (c: IndexedSymbol) => c.scope_local_id === scope;
      const localAtScope = (c: IndexedSymbol) =>
        atScope(c) && !c.globalAugmentation;
      let candidate =
        findScopeSpaceMember(candidates, localAtScope, ref.kind) ??
        findScopeSpaceMember(candidates, atScope, ref.kind);
      if (!candidate && exportSite) {
        candidate =
          findTypeSpaceMember(candidates, localAtScope) ??
          findTypeSpaceMember(candidates, atScope);
      }
      if (!candidate && groups) {
        candidate = findMergedSpaceMember(candidates, scope, groups, ref.kind);
      }
      if (candidate) {
        candidate = declarationInSpace(candidates, candidate, ref.kind);
        if (
          candidate.kind === "function" &&
          candidate.body_line_count == null
        ) {
          const declarationScope = candidate.scope_local_id;
          candidate =
            candidates.find(
              (c) =>
                c.scope_local_id === declarationScope &&
                c.kind === "function" &&
                c.body_line_count != null,
            ) ?? candidate;
        }
        return {
          reference_id: ref.id,
          resolved_symbol_id: candidate.id,
          resolution_kind: "same-file",
          is_external: 0,
        };
      }
      if (scope === 0) break;
      scope = parents?.get(scope) ?? null;
    }
  }
  if (ref.is_qualifier === 1 && ref.unindexed_scope_local_id === null) {
    const namespace = findNamespaceInScope(ref, ctx, candidates ?? []);
    if (namespace) {
      return {
        reference_id: ref.id,
        resolved_symbol_id: namespace.id,
        resolution_kind: "same-file",
        is_external: 0,
      };
    }
  }
  if (ref.unindexed_scope_local_id !== null) {
    return {
      reference_id: ref.id,
      resolved_symbol_id: null,
      resolution_kind: "unresolved",
      is_external: 0,
    };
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
        ref.kind,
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
  kind: ReferenceRow["kind"] = "value",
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
  const declarations = targetSymbols?.get(
    resolved?.to_name ?? localName ?? exportName,
  );
  const first = declarations?.find((entry) => entry.scope_local_id === 0);
  const symbol =
    declarations && first && declarationInSpace(declarations, first, kind);
  return { symbol, reExported: resolved !== null };
}

export function loadExportGraph(
  db: CodemapDatabase,
  scoped = false,
  onWalk?: (queuedSteps: number) => void,
  limits: StarRouteCacheLimits = STAR_ROUTE_CACHE_LIMITS,
  {
    paths: preloadPaths,
    resolveModuleNamespaces = false,
  }: { paths?: readonly string[]; resolveModuleNamespaces?: boolean } = {},
) {
  const localNames = new Map<string, Map<string, string>>();
  const named = new Map<
    string,
    Map<
      string,
      { file: string | null; name: string; isModuleNamespace: boolean }
    >
  >();
  const starTargets = new Map<string, Set<string>>();

  /**
   * Which files export a name: the inverse of `localNames` + `named`, which the
   * pass already holds, so a lookup costs one entry per exporting file instead
   * of a scan over a barrel's whole reach. Built on the first on-demand lookup
   * and kept current for files loaded afterwards (#381).
   */
  const filesExporting = new Map<string, string[]>();
  let exportersReady = false;

  const indexExport = (file: string, name: string) => {
    if (!exportersReady) return;
    const files = filesExporting.get(name);
    if (files) {
      if (!files.includes(file)) files.push(file);
    } else {
      filesExporting.set(name, [file]);
    }
  };
  function buildExporters() {
    if (exportersReady) return;
    exportersReady = true;
    for (const [file, names] of localNames) {
      for (const name of names.keys()) indexExport(file, name);
    }
    for (const [file, names] of named) {
      for (const name of names.keys()) indexExport(file, name);
    }
  }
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
        indexExport(file, row.name);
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
          isModuleNamespace: row.re_export_imported_name === null,
        });
        named.set(file, names);
        indexExport(file, row.name);
      }
    }
  };
  if (!scoped) load(preloadPaths);
  const loadedFiles = new Set<string>();
  const loadFile = (file: string) => {
    if (!scoped || loadedFiles.has(file)) return;
    load([file]);
    loadedFiles.add(file);
  };

  /**
   * Files one star target reaches, in breadth-first order. Retained instead of
   * the names those files export: that union is a (files × exports)
   * cross-product which overlapping barrels duplicate once per relay (#381).
   */
  const reaches = new Map<string, { files: string[]; lastStarDepth: number }>();
  function starReach(target: string) {
    const cached = reaches.get(target);
    if (cached) return cached;

    const files: string[] = [];
    const seen = new Set([target]);
    const queue = [{ file: target, depth: 0 }];
    let lastStarDepth = -1;
    // Breadth-first discovery visits each file once at its shortest star distance.
    for (const { file, depth } of queue) {
      loadFile(file);
      files.push(file);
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
    const reach = { files, lastStarDepth };
    reaches.set(target, reach);
    return reach;
  }

  /** Names a reach exposes, in the order the materialised table used. */
  function* reachNames(reach: { files: readonly string[] }) {
    for (const file of reach.files) {
      loadFile(file);
      for (const name of localNames.get(file)?.keys() ?? []) {
        if (name !== "default") yield name;
      }
      for (const name of named.get(file)?.keys() ?? []) {
        if (name !== "default") yield name;
      }
    }
  }

  /** Whether a reach star-exports `name`; `default` never routes through stars. */
  function reachExports(reach: { files: readonly string[] }, name: string) {
    if (name === "default") return false;
    for (const file of reach.files) {
      if (localNames.get(file)?.has(name) || named.get(file)?.has(name)) {
        return true;
      }
    }
    return false;
  }

  const routeStats: StarRouteCacheStats = {
    materializedEntries: 0,
    materializedBranchRefs: 0,
    onDemandBarrels: 0,
    onDemandReachEntries: 0,
  };

  /** One barrel's routes: retained name → branches, or recomputed per lookup. */
  interface StarRoutes {
    lastStarDepth: number;
    names(): Iterable<string>;
    branchesFor(name: string): string[];
  }

  /**
   * Build one barrel's name → branches table, or null when it cannot fit the
   * pass-wide budget. Runs in its own frame: a rejected table must not sit in
   * the frame that owns the returned route closures, or the closures keep it
   * alive for the rest of the pass (#381).
   */
  function materializeRoutes(
    targetList: readonly string[],
    targetReaches: readonly { files: readonly string[] }[],
  ): Map<string, string[]> | null {
    const byName = new Map<string, string[]>();
    let branchRefs = 0;
    for (const [index, target] of targetList.entries()) {
      // One target visits a name once even when several reachable files export it.
      const seen = new Set<string>();
      for (const name of reachNames(targetReaches[index])) {
        if (seen.has(name)) continue;
        seen.add(name);
        const branches = byName.get(name);
        if (branches) branches.push(target);
        else byName.set(name, [target]);
        branchRefs++;
        // A table past the whole budget can never be retained: stop building
        // instead of growing one the pass would have to throw away (#381).
        if (
          routeStats.materializedBranchRefs + branchRefs >
          limits.totalBranchRefs
        ) {
          return null;
        }
      }
    }
    routeStats.materializedEntries += byName.size;
    routeStats.materializedBranchRefs += branchRefs;
    return byName;
  }

  /**
   * File → star-target indices for one on-demand barrel: which of its branches
   * reach each file. One entry per (target, reached file), so it cannot
   * approach the names × targets product a table would hold, and a lookup then
   * reads only the files that export the name. Null when the pass-wide entry
   * budget is spent; the barrel rescans its reaches per lookup instead.
   */
  function indexReaches(
    targetReaches: readonly { files: readonly string[] }[],
  ): Map<string, number[]> | null {
    let entries = 0;
    for (const reach of targetReaches) entries += reach.files.length;
    if (routeStats.onDemandReachEntries + entries > limits.totalReachEntries) {
      return null;
    }
    const byFile = new Map<string, number[]>();
    targetReaches.forEach((reach, index) => {
      for (const file of reach.files) {
        const indices = byFile.get(file);
        if (indices) indices.push(index);
        else byFile.set(file, [index]);
      }
    });
    routeStats.onDemandReachEntries += entries;
    return byFile;
  }

  const starRoutes = new Map<string, StarRoutes>();
  function getStarRoutes(file: string, targets: Set<string>): StarRoutes {
    const cached = starRoutes.get(file);
    if (cached) return cached;

    const targetList = [...targets];
    const targetReaches = targetList.map((target) => starReach(target));
    let lastStarDepth = 0;
    for (const reach of targetReaches) {
      lastStarDepth = Math.max(lastStarDepth, reach.lastStarDepth + 1);
    }

    const byName = materializeRoutes(targetList, targetReaches);
    let routes: StarRoutes;
    if (byName) {
      routes = {
        lastStarDepth,
        names: () => byName.keys(),
        branchesFor: (name) => byName.get(name) ?? [],
      };
    } else {
      routeStats.onDemandBarrels++;
      buildExporters();
      const byFile = indexReaches(targetReaches);
      routes = {
        lastStarDepth,
        // First-seen order across targets, the order the table was built in.
        *names() {
          const seen = new Set<string>();
          for (const reach of targetReaches) {
            for (const name of reachNames(reach)) {
              if (seen.has(name)) continue;
              seen.add(name);
              yield name;
            }
          }
        },
        // The branches that reach a file exporting the name, in target order:
        // the table's answer, without rescanning every target's reach.
        branchesFor(name) {
          if (!byFile) {
            const branches: string[] = [];
            targetReaches.forEach((reach, index) => {
              if (reachExports(reach, name)) branches.push(targetList[index]);
            });
            return branches;
          }
          const hits: number[] = [];
          for (const file of filesExporting.get(name) ?? []) {
            for (const index of byFile.get(file) ?? []) hits.push(index);
          }
          if (hits.length === 0) return [];
          hits.sort((a, b) => a - b);
          const branches: string[] = [];
          for (const [position, index] of hits.entries()) {
            if (position > 0 && index === hits[position - 1]) continue;
            branches.push(targetList[index]);
          }
          return branches;
        },
      };
    }
    starRoutes.set(file, routes);
    return routes;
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
    let prunedBranch = false;
    let hitDepthCutoff = false;
    for (const step of queue) {
      const { file, name, hops } = step;
      const key = `${file}\0${name}`;
      if (visited.has(key)) continue;
      visited.add(key);

      loadFile(file);
      const localName = localNames.get(file)?.get(name);
      const entry = named.get(file)?.get(name);
      const reached =
        localName !== undefined
          ? { file, name: localName, hops }
          : resolveModuleNamespaces && entry?.isModuleNamespace && entry.file
            ? { file: entry.file, name: "*", hops: hops + 1 }
            : undefined;
      if (reached) {
        if (
          terminal &&
          (terminal.file !== reached.file || terminal.name !== reached.name)
        ) {
          onWalk?.(queue.length);
          return null;
        }
        terminal ??= reached;
        continue;
      }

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
              ? routes.branchesFor(name)
              : targets;
          if (Array.isArray(branches) && branches.length < targets.size) {
            prunedBranch = true;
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
    // Pruning can hide a shortcut to the depth cutoff or change the last
    // queued step of an unresolved walk.
    if (prunedBranch && (hitDepthCutoff || (!incomplete && !terminal))) {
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

  return {
    localNames,
    named,
    starTargets,
    resolve,
    getStarRoutes,
    routeStats,
    loadFile,
  };
}

/** Materialise named re-exports and unambiguous names exposed by star barrels. */
export function resolveReExportChains(
  db: CodemapDatabase,
  onWalk?: (queuedSteps: number) => void,
  onStats?: (stats: StarRouteCacheStats) => void,
  options: ReExportChainOptions = {},
): ReExportChainRow[] {
  const limits: StarRouteCacheLimits = {
    totalBranchRefs:
      options.starRouteCache?.totalBranchRefs ??
      STAR_ROUTE_CACHE_LIMITS.totalBranchRefs,
    totalReachEntries:
      options.starRouteCache?.totalReachEntries ??
      STAR_ROUTE_CACHE_LIMITS.totalReachEntries,
  };
  const { localNames, named, starTargets, resolve, getStarRoutes, routeStats } =
    loadExportGraph(db, false, onWalk, limits);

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
    for (const name of getStarRoutes(file, targets).names()) {
      if (localNames.get(file)?.has(name) || named.get(file)?.has(name))
        continue;
      const chain = resolve(file, name);
      if (chain) out.push(chain);
    }
  }
  onStats?.(routeStats);
  return out;
}

/** Truncates + rewrites `re_export_chains` from current exports/imports. */
export function persistReExportChains(db: CodemapDatabase) {
  db.run("DELETE FROM re_export_chains");
  insertReExportChains(db, resolveReExportChains(db));
}

/** References held in memory at once by {@link rebuildBindings}. */
const BINDING_PAGE_ROWS = 50_000;

/**
 * Resolve and store the bindings of the whole project. A large repository has
 * millions of references, so they are read, resolved and stored page by page
 * instead of all being held in memory.
 */
export function rebuildBindings(
  db: CodemapDatabase,
  pageRows = BINDING_PAGE_ROWS,
): void {
  const ctx = loadBindingIndexContext(db);
  const page = db.query<ReferenceSite>(
    `${REFERENCE_SITES_SQL} AND id > ? ORDER BY id LIMIT ?`,
  );
  db.transaction(() => {
    db.run("DELETE FROM bindings");
    let lastId = 0;
    for (;;) {
      const refs = page.all(lastId, pageRows);
      if (refs.length === 0) return;
      insertBindings(
        db,
        refs.map((ref) => resolveOne(ref, ctx)),
      );
      lastId = refs[refs.length - 1]!.id;
    }
  })();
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
