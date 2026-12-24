/**
 * Type heritage resolver — maps unqualified base names to definition sites
 * using same-file symbols and the import graph (mirrors bindings-engine).
 */

import type { CodemapDatabase, TypeHeritageRow } from "../db";
import {
  findMergedNamespaceMember,
  isGlobalAugmentation,
  isNamespaceGroupExported,
  loadScopeIndex,
  resolveNamespaceMemberSymbol,
} from "./bindings-engine";

interface ImportSpec {
  source: string;
  imported_name: string;
}

interface ReExportEntry {
  target: string | null;
  imported_name: string;
}

interface SymbolEntry {
  id: number;
  name: string;
  line_start: number;
  kind: string;
  scope_local_id: number;
  is_exported: number;
  /**
   * `declare global { namespace X }`: the body is written at module scope, so
   * only the signature tells the global declaration space apart from a
   * file-local one. A file-local declaration shadows the global one.
   */
  global_augmentation: boolean;
}

const MAX_REEXPORT_DEPTH = 10;

/** TypeScript lookup space a heritage clause names. */
type LookupSpace = "value" | "type";

/**
 * Space a heritage clause resolves in: a class's `extends` is an expression,
 * so it names a value; an interface's `extends` and a class's `implements`
 * name types.
 */
function heritageSpace(row: TypeHeritageRow): LookupSpace {
  return row.child_kind === "class" && row.relation === "extends"
    ? "value"
    : "type";
}

/**
 * How well a declaration answers a heritage clause in `space`: `0` when the
 * declaration is exclusive to that space, `1` when it occupies both (a class
 * merges with a type, an enum with a value), `2` when it lives in the other
 * space only. Namespaces are never a base: they hold members, they are not a
 * type or a constructor themselves.
 */
function spaceRank(kind: string, space: LookupSpace): number {
  if (space === "type") {
    if (kind === "interface" || kind === "type" || kind === "type-param")
      return 0;
    return kind === "class" || kind === "enum" ? 1 : 2;
  }
  if (kind === "class") return 0;
  return kind === "const" ||
    kind === "let" ||
    kind === "var" ||
    kind === "function" ||
    kind === "enum"
    ? 1
    : 2;
}

/** A row whose base was written with a qualifier (`API.Base`). */
function hasPersistedQualifier(row: TypeHeritageRow): boolean {
  const qualified = row.base_qualified_name;
  return qualified != null && qualified !== "(expression)";
}

function followReExportChain(
  startFile: string,
  startName: string,
  reExportsByFile: Map<string, Map<string, ReExportEntry>>,
): { file: string; name: string } | null {
  let file = startFile;
  let name = startName;
  const visited = new Set<string>();
  for (let i = 0; i < MAX_REEXPORT_DEPTH; i++) {
    const key = `${file}|${name}`;
    if (visited.has(key)) return null;
    visited.add(key);
    const entry = reExportsByFile.get(file)?.get(name);
    if (!entry) return { file, name };
    if (!entry.target) return null;
    file = entry.target;
    name = entry.imported_name;
  }
  return null;
}

/**
 * Declaration a name reaches when a file publishes it, read in `space`: the
 * declaration exclusive to that space first, then one that occupies both (a
 * class, an enum). A class's `extends` names the value, so `const Base = class
 * {}` beats a merged `interface Base`; an interface's `extends` keeps the
 * interface. Module scope wins over a nested homonym, and a declaration that
 * lives in the other space only answers with `otherSpace` — a value clause may
 * take a type-only declaration, a type clause takes no value-only one — never
 * a namespace.
 */
function selectBaseSymbol(
  candidates: SymbolEntry[],
  space: LookupSpace,
  { otherSpace = false }: { otherSpace?: boolean } = {},
): SymbolEntry | null {
  if (!candidates.length) return null;
  const moduleLevel = candidates.filter((s) => s.scope_local_id === 0);
  const pool = moduleLevel.length ? moduleLevel : candidates;
  let best: SymbolEntry | null = null;
  let bestRank = 3;
  for (const candidate of pool) {
    const rank = spaceRank(candidate.kind, space);
    if (rank < bestRank) {
      best = candidate;
      bestRank = rank;
    }
  }
  if (bestRank <= 1) return best;
  if (!otherSpace) return null;
  // Cross-space binding runs one way only. A lone declaration of the name in
  // the other lookup space is still what a *value* clause names
  // (`class Dog extends Mammal` where `Mammal` is only an interface), so a
  // same-file base keeps it — there is nothing to choose between. A type
  // clause never names a value-only declaration: `interface I extends Foo`
  // with only a `function Foo` has no type to bind, and a wrong base is worse
  // than none. A namespace is never a base, in either space.
  if (space === "type") return null;
  return pool.find((candidate) => candidate.kind !== "namespace") ?? null;
}

/**
 * A file's default export, read in `space`. The default-export map is the only
 * place the name `default` exists, whatever kind the declaration is, so the
 * clause's lookup space decides instead: an interface answers a type-space
 * clause, a value declaration answers a value-space one.
 */
function selectDefaultBase(
  file: string,
  space: LookupSpace,
  defaultExportByFile: Map<string, SymbolEntry>,
): SymbolEntry | null {
  const symbol = defaultExportByFile.get(file);
  return symbol && spaceRank(symbol.kind, space) <= 1 ? symbol : null;
}

/**
 * Name a file publishes `exportName` under. A local alias (`export { Internal
 * as API }`, `export default Internal`) lives under the declaration name; a
 * plain export lives under its own name. The export list is the only proof
 * that the file publishes the name at all, so a file that stopped exporting it
 * answers null even when the declaration is still there.
 */
function publishedDeclarationName(
  exportLocalNamesByFile: Map<string, Map<string, string>>,
  file: string,
  exportName: string,
): string | null {
  if (!exportsName(exportLocalNamesByFile, file, exportName)) return null;
  return localExportName(exportLocalNamesByFile, file, exportName);
}

/**
 * Base a child's own lexical chain reaches: the declaration in the innermost
 * scope that has one, then outward through every enclosing scope to module
 * scope. A namespace body answers through its merged group, so a base declared
 * in a sibling declaration of the same namespace is still found. Namespace
 * members are never a fallback for a scope that does not contain them —
 * TypeScript does not put them in module scope, so `class Child extends Base`
 * at module level reaches the import, not `Internal.Base`.
 *
 * A scope prefers the declaration in the clause's own lookup space, so
 * `class C extends Base` takes the class over a same-named interface while
 * `interface I extends Base` keeps the interface. A declaration written in the
 * other space does not stop the walk: a function-local `interface Base` leaves
 * the module-level `class Base` as the base of `class Child extends Base`. Only
 * when no declaration in the clause's own space exists anywhere on the chain
 * does a lone module-scope declaration of the other space answer, which is what
 * `class Dog extends Mammal` names when `Mammal` is an interface; a namespace
 * never does.
 */
function findLexicalBase(
  row: TypeHeritageRow,
  fileSymbols: Map<string, SymbolEntry[]> | undefined,
  scopeParents: ReadonlyMap<number, number | null> | undefined,
  namespaceGroups: ReadonlyMap<number, number> | undefined,
): SymbolEntry | null {
  const candidates = fileSymbols?.get(row.base_simple_name);
  if (!candidates?.length) return null;
  const inheritedScope = row.child_scope_local_id;
  // A row without a scope predates the column; it has no chain to walk.
  if (inheritedScope === undefined)
    return selectBaseSymbol(candidates, heritageSpace(row), {
      otherSpace: true,
    });

  const space = heritageSpace(row);
  const rank = (symbol: SymbolEntry) => spaceRank(symbol.kind, space);
  const seen = new Set<number>();
  let scope: number | null = inheritedScope;
  while (scope !== null && !seen.has(scope)) {
    seen.add(scope);
    const current = scope;
    const inScope = (symbol: SymbolEntry) => symbol.scope_local_id === current;
    // A declaration in the other lookup space does not answer the clause and,
    // like TypeScript's own name lookup, does not stop the search either:
    // `class Base {}` at module scope is still the base of a function-local
    // `class Child extends Base` next to a function-local `interface Base`.
    const candidate =
      candidates.find((symbol) => inScope(symbol) && rank(symbol) === 0) ??
      candidates.find((symbol) => inScope(symbol) && rank(symbol) === 1) ??
      findMergedNamespaceMember(
        candidates,
        current,
        namespaceGroups,
        (symbol) => rank(symbol) === 0,
      ) ??
      findMergedNamespaceMember(
        candidates,
        current,
        namespaceGroups,
        (symbol) => rank(symbol) === 1,
      );
    if (candidate) return candidate;
    // Module scope is the end of the chain, and its parent is null.
    if (scope === 0) break;
    scope = scopeParents?.get(scope) ?? null;
  }
  // Nothing in the clause's own space anywhere on the chain: a declaration in
  // the other space only counts at module scope, where it is the declaration
  // the file publishes under the name. An inner one is a nearer homonym the
  // clause did not name.
  return selectBaseSymbol(
    candidates.filter((symbol) => symbol.scope_local_id === 0),
    space,
    { otherSpace: true },
  );
}

/**
 * Outcome of the qualifier root lookup. `shadowed` is not `missing`: a local
 * declaration of the name that occupies the clause's space hides every outer
 * namespace *and* the import of the same name, so the base stays unresolved
 * instead of binding to a declaration the expression never names.
 */
type NamespaceRoot =
  | { status: "found"; symbol: SymbolEntry }
  | { status: "shadowed" }
  | { status: "missing" };

/**
 * Namespace declarations of one scope, the file-local space first. A global
 * augmentation is written at module scope too, so only the signature tells it
 * apart; TypeScript lets the file-local declaration shadow the global one
 * whatever order the two appear in.
 */
function pickNamespaceAt(
  candidates: readonly SymbolEntry[],
  scope: number,
  namespaceGroups: ReadonlyMap<number, number> | undefined,
): SymbolEntry | undefined {
  const atScope = candidates.filter((c) => c.scope_local_id === scope);
  const local = atScope.find((c) => !c.global_augmentation);
  if (local) return local;
  const fileScoped = atScope[0];
  if (fileScoped) return fileScoped;
  return (
    findMergedNamespaceMember(
      candidates,
      scope,
      namespaceGroups,
      (c) => !c.global_augmentation,
    ) ?? findMergedNamespaceMember(candidates, scope, namespaceGroups)
  );
}

/** Namespace declaration named `name` reachable from `scope` in `file`. */
function findNamespaceRoot(
  file: string,
  name: string,
  scope: number | undefined,
  space: LookupSpace,
  symbolsByFile: Map<string, Map<string, SymbolEntry[]>>,
  scopeParents: ReadonlyMap<number, number | null> | undefined,
  namespaceGroups: ReadonlyMap<number, number> | undefined,
): NamespaceRoot {
  const declarations = symbolsByFile.get(file)?.get(name);
  if (!declarations?.length) return { status: "missing" };
  const candidates = declarations.filter(
    (symbol) => symbol.kind === "namespace",
  );
  // A declaration occupies a lookup space when it is not exclusive to the
  // other one: an interface-only `API` has no value meaning, so it does not
  // hide the namespace a class's `extends` reaches, while a `const API` does.
  // A qualified *type* looks its root up in namespace space, so a type-only
  // declaration in an inner scope is not what `API.Base` names and does not
  // hide the outer namespace either; a class or an enum, which has members of
  // its own, still ends the walk.
  const shadows = (symbol: SymbolEntry) =>
    space === "type"
      ? spaceRank(symbol.kind, space) === 1
      : spaceRank(symbol.kind, space) !== 2;
  // A row without a scope predates the column; module scope is all it has.
  if (scope === undefined) {
    const found = pickNamespaceAt(candidates, 0, namespaceGroups);
    if (found) return { status: "found", symbol: found };
    return declarations.some(
      (symbol) => symbol.scope_local_id === 0 && shadows(symbol),
    )
      ? { status: "shadowed" }
      : { status: "missing" };
  }
  // The qualifier root sits where the child sits: a namespace declared around
  // the child's function or method is on its lexical chain, not at module
  // scope, so the walk covers the same chain a simple base name gets.
  let current: number | undefined = scope;
  while (current !== undefined) {
    const found = pickNamespaceAt(candidates, current, namespaceGroups);
    if (found) return { status: "found", symbol: found };
    // Any other declaration of the name in the clause's own space shadows
    // every outer namespace: `const API = { Base: class {} }` in a function
    // hides the module-level `namespace API`, so `API.Base` has no namespace
    // to walk and stays unresolved instead of linking to the outer
    // declaration's member.
    const shadow =
      declarations.find(
        (symbol) => symbol.scope_local_id === current && shadows(symbol),
      ) ??
      findMergedNamespaceMember(
        declarations,
        current,
        namespaceGroups,
        shadows,
      );
    if (shadow) return { status: "shadowed" };
    current = scopeParents?.get(current) ?? undefined;
  }
  return { status: "missing" };
}

/**
 * The local declaration a module publishes under an exported name:
 * `export { Internal as API }` and `export default Internal` both export the
 * declaration under another name.
 */
function localExportName(
  exportLocalNamesByFile: Map<string, Map<string, string>>,
  file: string,
  name: string,
): string {
  return exportLocalNamesByFile.get(file)?.get(name) ?? name;
}

/** Whether `file` publishes `name` (its own or a re-export it resolves). */
function exportsName(
  exportLocalNamesByFile: Map<string, Map<string, string>>,
  file: string,
  name: string,
): boolean {
  return exportLocalNamesByFile.get(file)?.has(name) ?? false;
}

/**
 * Outcome of walking a qualified base. `resolved` carries the definition site;
 * `provider-only` carries the provider file the qualifier's root was found in
 * when the member path broke, or `null` when the root itself is gone.
 */
type QualifiedBaseResolution =
  | {
      status: "resolved";
      file: string;
      symbol: SymbolEntry;
      kind: "same-file" | "imported";
    }
  | { status: "provider-only"; file: string | null };

/**
 * `class Child extends API.Base` / `interface Shape extends API.Contract`:
 * walk the qualifier from a namespace declaration (same-file or imported) to
 * the exported member it names.
 */
function resolveQualifiedBase(
  row: TypeHeritageRow,
  symbolsByFile: Map<string, Map<string, SymbolEntry[]>>,
  defaultExportByFile: Map<string, SymbolEntry>,
  scopeIndex: {
    scopeParents: Map<string, Map<number, number | null>>;
    namespaceGroups: Map<string, Map<number, number>>;
    namespaceGroupByDeclaration: Map<string, Map<string, number>>;
  },
  importsByFile: Map<string, Map<string, ImportSpec>>,
  depsByFile: Map<string, Map<string, string>>,
  exportLocalNamesByFile: Map<string, Map<string, string>>,
  reExportsByFile: Map<string, Map<string, ReExportEntry>>,
): QualifiedBaseResolution {
  const qualified = row.base_qualified_name;
  if (!qualified || qualified === "(expression)")
    return { status: "provider-only", file: null };
  const [rootName, ...members] = qualified.split(".");
  if (!rootName || members.length === 0)
    return { status: "provider-only", file: null };

  const childFile = row.child_file_path;
  const space = heritageSpace(row);
  let file = childFile;
  let kind: "same-file" | "imported" = "same-file";
  // The provider file the root was found in, kept even when the member walk
  // below fails: the consumer still depends on that file.
  let providerFile: string | null = null;
  const root = findNamespaceRoot(
    childFile,
    rootName,
    row.child_scope_local_id,
    space,
    symbolsByFile,
    scopeIndex.scopeParents.get(childFile),
    scopeIndex.namespaceGroups.get(childFile),
  );
  let namespace: SymbolEntry | null =
    root.status === "found" ? root.symbol : null;
  // A local declaration of the name in the clause's space hides the import
  // too: `import { API }` next to a function-local `const API = { Base }`
  // names the local object, whose members the resolver cannot walk.
  if (root.status === "shadowed")
    return { status: "provider-only", file: null };

  // Members still to walk once the root is known; `import * as api` consumes
  // the first persisted segment as a module export instead of a member.
  let remaining = members;

  if (!namespace) {
    const imp = importsByFile.get(childFile)?.get(rootName);
    const targetFile = imp
      ? depsByFile.get(childFile)?.get(imp.source)
      : undefined;
    // The import target is the provider file whether or not it still exports
    // the qualifier root.
    providerFile = targetFile ?? null;
    if (imp && targetFile) {
      if (imp.imported_name === "*") {
        // `import * as api` binds the module namespace: `api.Base` names the
        // module's export `Base`, not a member of a namespace declaration in
        // the provider.
        const [firstMember, ...rest] = members;
        const declarationName = firstMember
          ? publishedDeclarationName(
              exportLocalNamesByFile,
              targetFile,
              firstMember,
            )
          : null;
        // The chain itself decides: a re-export whose target did not resolve
        // publishes nothing, so the barrel's own same-named declaration is
        // never the answer.
        const resolved = declarationName
          ? followReExportChain(targetFile, firstMember, reExportsByFile)
          : null;
        const terminal =
          resolved &&
          publishedDeclarationName(
            exportLocalNamesByFile,
            resolved.file,
            resolved.name,
          );
        if (!resolved || !terminal)
          return { status: "provider-only", file: providerFile };
        providerFile = resolved.file;
        const candidates = symbolsByFile
          .get(resolved.file)
          ?.get(terminal === "default" ? "default" : terminal);
        if (rest.length === 0) {
          const symbol =
            terminal === "default"
              ? selectDefaultBase(resolved.file, space, defaultExportByFile)
              : selectBaseSymbol(candidates ?? [], space);
          return symbol
            ? {
                status: "resolved",
                file: resolved.file,
                symbol,
                kind: "imported",
              }
            : { status: "provider-only", file: resolved.file };
        }
        // The first member has to be a namespace before the rest of the
        // qualifier can name one of its members.
        const member = candidates?.find(
          (candidate) =>
            candidate.kind === "namespace" && candidate.scope_local_id === 0,
        );
        if (!member) return { status: "provider-only", file: resolved.file };
        namespace = member;
        file = resolved.file;
        kind = "imported";
        remaining = rest;
      } else if (
        exportsName(exportLocalNamesByFile, targetFile, imp.imported_name)
      ) {
        const resolved = followReExportChain(
          targetFile,
          imp.imported_name,
          reExportsByFile,
        );
        // A re-export whose chain breaks publishes nothing: the barrel's own
        // `API` is not what the consumer imported, so the qualifier has no
        // root to walk and no target can be bound from it.
        if (!resolved) return { status: "provider-only", file: providerFile };
        providerFile = resolved.file;
        // The chain's terminal file is the one that has to back the qualifier:
        // a barrel still re-exporting a name its provider stopped exporting may
        // not keep the consumer resolved.
        const declarationName = publishedDeclarationName(
          exportLocalNamesByFile,
          resolved.file,
          resolved.name,
        );
        // `export { Internal as API }` / `export default Internal` publish the
        // local declaration under another name: the namespace lives under the
        // declaration name, not the exported one.
        const published = declarationName
          ? findNamespaceRoot(
              resolved.file,
              declarationName,
              undefined,
              space,
              symbolsByFile,
              scopeIndex.scopeParents.get(resolved.file),
              scopeIndex.namespaceGroups.get(resolved.file),
            )
          : null;
        // An exported alias reaches the declaration, so only a declaration
        // published under its own name has to be exported, and its merged
        // group is what carries the modifier.
        if (
          published?.status === "found" &&
          (isNamespaceGroupExported(
            resolved.file,
            published.symbol,
            (path) => symbolsByFile.get(path),
            scopeIndex.namespaceGroupByDeclaration,
          ) ||
            declarationName !== resolved.name)
        ) {
          namespace = published.symbol;
          file = resolved.file;
          kind = "imported";
        }
      }
    }
  }
  if (!namespace) return { status: "provider-only", file: providerFile };

  // The declaration the next segment is read from; never null, so the member
  // lookup below keeps its type inside the closure.
  let current: SymbolEntry = namespace;
  for (const [index, memberName] of remaining.entries()) {
    const isBase = index === remaining.length - 1;
    const resolveMember = (
      matches?: (candidate: SymbolEntry) => boolean,
    ): SymbolEntry | undefined =>
      resolveNamespaceMemberSymbol(
        (path) => symbolsByFile.get(path),
        scopeIndex.namespaceGroups,
        scopeIndex.namespaceGroupByDeclaration,
        {
          file_path: file,
          name: current.name,
          line_start: current.line_start,
          scope_local_id: current.scope_local_id,
        },
        memberName,
        matches,
      );
    // An intermediate member is a namespace; the base is a declaration in the
    // clause's own space, the one exclusive to it first: `class C extends
    // API.Base` takes the class (or the `const` holding a constructor) over a
    // same-named interface, and an interface `extends` keeps the interface.
    const member = isBase
      ? (resolveMember((candidate) => spaceRank(candidate.kind, space) === 0) ??
        resolveMember((candidate) => spaceRank(candidate.kind, space) === 1))
      : resolveMember((candidate) => candidate.kind === "namespace");
    if (!member)
      return {
        status: "provider-only",
        // Only the imported root is a provider file; a same-file root keeps the
        // child in its own scope, so its file needs no pointer here.
        file: kind === "imported" ? file : null,
      };
    if (isBase) return { status: "resolved", file, symbol: member, kind };
    current = member;
  }
  return { status: "provider-only", file: null };
}

function resolveHeritageRow(
  row: TypeHeritageRow,
  symbolsByFile: Map<string, Map<string, SymbolEntry[]>>,
  defaultExportByFile: Map<string, SymbolEntry>,
  scopeIndex: {
    scopeParents: Map<string, Map<number, number | null>>;
    namespaceGroups: Map<string, Map<number, number>>;
    namespaceGroupByDeclaration: Map<string, Map<string, number>>;
  },
  importsByFile: Map<string, Map<string, ImportSpec>>,
  depsByFile: Map<string, Map<string, string>>,
  exportLocalNamesByFile: Map<string, Map<string, string>>,
  reExportsByFile: Map<string, Map<string, ReExportEntry>>,
): TypeHeritageRow {
  if (row.base_qualified_name === "(expression)") {
    return row;
  }
  // A persisted qualifier decides the resolution path, not `resolution_kind`:
  // once resolved, a scoped pass would otherwise fall back to simple-name
  // lookup and rebind to a same-named module-level symbol.
  if (hasPersistedQualifier(row)) {
    const qualified = resolveQualifiedBase(
      row,
      symbolsByFile,
      defaultExportByFile,
      scopeIndex,
      importsByFile,
      depsByFile,
      exportLocalNamesByFile,
      reExportsByFile,
    );
    if (qualified.status === "provider-only") {
      // The provider changed under a resolved row (`API` stopped being
      // exported, or its member stopped being a type). Drop the symbol so no
      // stale target survives, but keep the provider file the qualifier's root
      // still reaches: `expandHeritageResolveScope` selects consumers through
      // `base_file_path`, so the row has to stay attached to the file whose
      // next edit brings the base back.
      return {
        ...row,
        base_file_path: qualified.file,
        base_symbol_id: null,
        resolution_kind: "qualified-unresolved",
      };
    }
    return {
      ...row,
      base_file_path: qualified.file,
      base_symbol_id: qualified.symbol.id,
      resolution_kind: qualified.kind,
    };
  }

  const scopeParents = scopeIndex.scopeParents.get(row.child_file_path);
  const namespaceGroups = scopeIndex.namespaceGroups.get(row.child_file_path);
  const space = heritageSpace(row);
  const sameFile =
    row.base_simple_name === "default"
      ? selectDefaultBase(row.child_file_path, space, defaultExportByFile)
      : findLexicalBase(
          row,
          symbolsByFile.get(row.child_file_path),
          scopeParents,
          namespaceGroups,
        );
  if (sameFile) {
    return {
      ...row,
      base_file_path: row.child_file_path,
      base_symbol_id: sameFile.id,
      resolution_kind: "same-file",
    };
  }

  const imp = importsByFile.get(row.child_file_path)?.get(row.base_simple_name);
  // `import * as api` binds the module namespace object, never a base itself.
  if (imp && imp.imported_name !== "*") {
    const targetFile = depsByFile.get(row.child_file_path)?.get(imp.source);
    if (targetFile) {
      const exportName =
        imp.imported_name === "default" ? "default" : imp.imported_name;
      if (exportsName(exportLocalNamesByFile, targetFile, exportName)) {
        const resolved = followReExportChain(
          targetFile,
          exportName,
          reExportsByFile,
        );
        // A broken re-export publishes nothing: `export { Base } from
        // "./provider"` whose provider no longer resolves does not make the
        // barrel's own private `Base` the export. The barrel stays the
        // provider file so its next edit re-resolves the row.
        if (!resolved) {
          return {
            ...row,
            base_file_path: targetFile,
            base_symbol_id: null,
            resolution_kind: "imported",
          };
        }
        // The chain's terminal file — not the barrel the consumer imports —
        // has to still publish the name. Then `export { InternalBase as API }`
        // exports the declaration under the alias, so the symbol lives under
        // the declaration name; a default export keeps its `default` name.
        const declarationName = publishedDeclarationName(
          exportLocalNamesByFile,
          resolved.file,
          resolved.name,
        );
        const sym =
          declarationName === null
            ? null
            : declarationName === "default"
              ? selectDefaultBase(resolved.file, space, defaultExportByFile)
              : selectBaseSymbol(
                  symbolsByFile.get(resolved.file)?.get(declarationName) ?? [],
                  space,
                );
        if (sym) {
          return {
            ...row,
            base_file_path: resolved.file,
            base_symbol_id: sym.id,
            resolution_kind: "imported",
          };
        }
        return {
          ...row,
          base_file_path: resolved.file,
          base_symbol_id: null,
          resolution_kind: "imported",
        };
      }
    }
  }

  return {
    ...row,
    base_file_path: null,
    base_symbol_id: null,
    resolution_kind: "unresolved",
  };
}

export function expandHeritageResolveScope(
  db: CodemapDatabase,
  changedPaths: readonly string[],
): string[] {
  if (changedPaths.length === 0) return [];
  const scope = new Set(changedPaths);

  // Re-export edges point from a barrel at the file it re-exports, so following
  // them backwards walks a barrel chain up to its outermost barrel. An edit to
  // the innermost barrel changes what every barrel above it publishes, and the
  // consumer's recorded provider is the old terminal file — not the edited
  // barrel — so one hop would leave that consumer out of the scoped pass.
  const barrelsByTarget = new Map<string, string[]>();
  for (const r of db
    .query<{ file_path: string; re_export_resolved_path: string }>(
      "SELECT file_path, re_export_resolved_path FROM exports WHERE is_re_export = 1 AND re_export_resolved_path IS NOT NULL",
    )
    .all()) {
    const barrels = barrelsByTarget.get(r.re_export_resolved_path);
    if (barrels) barrels.push(r.file_path);
    else barrelsByTarget.set(r.re_export_resolved_path, [r.file_path]);
  }
  const pending = [...changedPaths];
  while (pending.length > 0) {
    const path = pending.pop()!;
    for (const barrel of barrelsByTarget.get(path) ?? []) {
      if (scope.has(barrel)) continue;
      scope.add(barrel);
      pending.push(barrel);
    }
  }

  // A file in scope rebinds the importers that read it and the heritage rows
  // that recorded it as their provider. The reverse-barrel closure makes the
  // scope a transitive superset of the changed paths, so both lists go through
  // the chunked `selectIn` instead of binding every path in one statement.
  const paths = [...scope];
  for (const row of selectIn<{ file_path: string }>(
    db,
    "SELECT DISTINCT file_path FROM imports WHERE resolved_path IN",
    paths,
  )) {
    scope.add(row.file_path);
  }
  for (const row of selectIn<{ child_file_path: string }>(
    db,
    "SELECT DISTINCT child_file_path FROM type_heritage WHERE base_file_path IN",
    paths,
  )) {
    scope.add(row.child_file_path);
  }
  return [...scope];
}

/** SQLite caps one statement's parameters; chunk `IN` lists well under it. */
const IN_CHUNK = 400;

/**
 * Rows of `sql`, which ends with `… AND <column> IN`, for `values`, split into
 * chunks so a scoped pass with thousands of files stays under the limit.
 */
function selectIn<T>(
  db: CodemapDatabase,
  sql: string,
  values: readonly string[],
  suffix = "",
): T[] {
  const rows: T[] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) {
    const chunk = values.slice(i, i + IN_CHUNK);
    rows.push(
      ...db
        .query<T>(`${sql} (${chunk.map(() => "?").join(",")})${suffix}`)
        .all(...chunk),
    );
  }
  return rows;
}

const HERITAGE_SYMBOL_SELECT =
  "SELECT id, file_path, name, line_start, kind, scope_local_id, is_exported, signature FROM symbols";
// Value declaration kinds are here because a base can be one:
// `export const Base = class {}` is imported and extended by name.
const HERITAGE_SYMBOL_KINDS =
  "kind IN ('class','interface','type','namespace','const','let','var','function','enum')";
const HERITAGE_SYMBOL_SQL = `${HERITAGE_SYMBOL_SELECT} WHERE ${HERITAGE_SYMBOL_KINDS}`;

interface HeritageSymbolRow {
  id: number;
  file_path: string;
  name: string;
  line_start: number;
  kind: string;
  scope_local_id: number;
  is_exported: number;
  signature: string | null;
}

function toSymbolEntry(row: HeritageSymbolRow): SymbolEntry {
  return {
    id: row.id,
    name: row.name,
    line_start: row.line_start,
    kind: row.kind,
    scope_local_id: row.scope_local_id,
    is_exported: row.is_exported,
    global_augmentation:
      row.kind === "namespace" && isGlobalAugmentation(row.signature),
  };
}

/**
 * Files one scoped pass has to read. A row resolves against its own file, the
 * file it imports from, and the files a re-export chain reaches from there;
 * nothing else can answer a base. Loading the whole index instead makes time
 * and memory scale with the repository rather than with the pass.
 */
function heritageFileScope(
  db: CodemapDatabase,
  childFiles: readonly string[],
): { symbolFiles: string[]; exportFiles: string[] } {
  const symbolFiles = new Set(childFiles);
  // Import targets are the only files a simple base or a qualifier root can be
  // published by.
  const targets = new Set<string>();
  for (const row of selectIn<{ resolved_path: string | null }>(
    db,
    "SELECT resolved_path FROM imports WHERE resolved_path IS NOT NULL AND file_path IN",
    childFiles,
  )) {
    if (row.resolved_path) targets.add(row.resolved_path);
  }
  // A barrel re-exports from the file it names, so the chain reaches further
  // providers: follow it to its end before deciding which exports to read.
  const exportFiles = new Set<string>();
  let frontier = [...targets];
  while (frontier.length > 0) {
    const fresh = frontier.filter((file) => !exportFiles.has(file));
    if (fresh.length === 0) break;
    for (const file of fresh) exportFiles.add(file);
    const next: string[] = [];
    for (const row of selectIn<{ re_export_resolved_path: string | null }>(
      db,
      "SELECT re_export_resolved_path FROM exports WHERE is_re_export = 1 AND re_export_resolved_path IS NOT NULL AND file_path IN",
      fresh,
    )) {
      const target = row.re_export_resolved_path;
      if (target && !exportFiles.has(target)) next.push(target);
    }
    frontier = next;
  }
  for (const file of exportFiles) symbolFiles.add(file);
  return { symbolFiles: [...symbolFiles], exportFiles: [...exportFiles] };
}

const HERITAGE_ROW_SELECT = `SELECT id, child_file_path, child_name, child_kind, child_line_start, child_scope_local_id, relation,
              base_simple_name, base_qualified_name, base_file_path, base_symbol_id,
              resolution_kind, type_args
       FROM type_heritage`;

/**
 * Heritage rows a scoped pass reads: rows whose child is in scope and rows whose
 * recorded provider is. The same path list binds twice, so the chunk is applied
 * here rather than through `selectIn`.
 */
function selectHeritageRows(
  db: CodemapDatabase,
  filePaths: readonly string[],
): TypeHeritageRow[] {
  const rows: TypeHeritageRow[] = [];
  for (let i = 0; i < filePaths.length; i += IN_CHUNK) {
    const chunk = filePaths.slice(i, i + IN_CHUNK);
    const list = chunk.map(() => "?").join(",");
    rows.push(
      ...db
        .query<TypeHeritageRow>(
          `${HERITAGE_ROW_SELECT} WHERE child_file_path IN (${list})
         OR (base_file_path IS NOT NULL AND base_file_path IN (${list}))`,
        )
        .all(...chunk, ...chunk),
    );
  }
  return rows;
}

export function resolveTypeHeritage(
  db: CodemapDatabase,
  filePaths?: readonly string[],
): TypeHeritageRow[] {
  const scoped = filePaths !== undefined && filePaths.length > 0;
  const rows = scoped
    ? selectHeritageRows(db, filePaths)
    : db.query<TypeHeritageRow>(HERITAGE_ROW_SELECT).all();
  if (rows.length === 0) return [];

  const childFiles = [...new Set(rows.map((row) => row.child_file_path))];
  const fileScope = scoped ? heritageFileScope(db, childFiles) : undefined;

  const symbolsByFile = new Map<string, Map<string, SymbolEntry[]>>();
  const symbolRows = fileScope
    ? selectIn<HeritageSymbolRow>(
        db,
        `${HERITAGE_SYMBOL_SQL} AND file_path IN`,
        fileScope.symbolFiles,
      )
    : db.query<HeritageSymbolRow>(HERITAGE_SYMBOL_SQL).all();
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
    list.push(toSymbolEntry(s));
  }

  const defaultExportByFile = new Map<string, SymbolEntry>();
  // A merged `class N {}` and `namespace N {}` both carry the default flag;
  // the class is the heritage base, so it is ordered first and the first row
  // per file wins.
  const defaultSuffix = " ORDER BY (kind = 'class') DESC, id";
  // The file's default export is the module-scope one. A `declare module "x"`
  // body declares the *imported module's* default under its own scope, so its
  // `is_default_export` row is not a heritage base for the file's importers.
  const defaultFilter = " WHERE is_default_export = 1 AND scope_local_id = 0";
  const defaultRows = fileScope
    ? selectIn<HeritageSymbolRow>(
        db,
        `${HERITAGE_SYMBOL_SELECT}${defaultFilter} AND file_path IN`,
        fileScope.symbolFiles,
        defaultSuffix,
      )
    : db
        .query<HeritageSymbolRow>(
          `${HERITAGE_SYMBOL_SELECT}${defaultFilter}${defaultSuffix}`,
        )
        .all();
  for (const s of defaultRows) {
    if (defaultExportByFile.has(s.file_path)) continue;
    defaultExportByFile.set(s.file_path, toSymbolEntry(s));
  }

  // Namespace groups only span namespace scopes, but the lexical walk in
  // `findLexicalBase` needs every scope's parent: a base written inside a
  // function or class nested in a namespace resolves against that namespace's
  // scope before module scope, which a namespace-only parent map truncates.
  const { scopeParents, namespaceGroups, namespaceGroupByDeclaration } =
    fileScope
      ? loadScopeIndex(db, { filePaths: fileScope.symbolFiles })
      : loadScopeIndex(db);

  const importsByFile = new Map<string, Map<string, ImportSpec>>();
  const importRows = fileScope
    ? selectIn<{
        file_path: string;
        source: string;
        imported_name: string;
        local_name: string;
      }>(
        db,
        "SELECT file_path, source, imported_name, local_name FROM import_specifiers WHERE file_path IN",
        childFiles,
      )
    : db
        .query<{
          file_path: string;
          source: string;
          imported_name: string;
          local_name: string;
        }>(
          "SELECT file_path, source, imported_name, local_name FROM import_specifiers",
        )
        .all();
  for (const r of importRows) {
    let m = importsByFile.get(r.file_path);
    if (!m) {
      m = new Map();
      importsByFile.set(r.file_path, m);
    }
    m.set(r.local_name, { source: r.source, imported_name: r.imported_name });
  }

  const depsByFile = new Map<string, Map<string, string>>();
  const depRows = fileScope
    ? selectIn<{
        file_path: string;
        source: string;
        resolved_path: string | null;
      }>(
        db,
        "SELECT file_path, source, resolved_path FROM imports WHERE resolved_path IS NOT NULL AND file_path IN",
        childFiles,
      )
    : db
        .query<{
          file_path: string;
          source: string;
          resolved_path: string | null;
        }>(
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

  const exportLocalNamesByFile = new Map<string, Map<string, string>>();
  const reExportsByFile = new Map<string, Map<string, ReExportEntry>>();
  const exportRows = fileScope
    ? selectIn<{
        file_path: string;
        name: string;
        is_re_export: number;
        re_export_source: string | null;
        re_export_resolved_path: string | null;
        re_export_imported_name: string | null;
      }>(
        db,
        "SELECT file_path, name, is_re_export, re_export_source, re_export_resolved_path, re_export_imported_name FROM exports WHERE file_path IN",
        fileScope.exportFiles,
      )
    : db
        .query<{
          file_path: string;
          name: string;
          is_re_export: number;
          re_export_source: string | null;
          re_export_resolved_path: string | null;
          re_export_imported_name: string | null;
        }>(
          "SELECT file_path, name, is_re_export, re_export_source, re_export_resolved_path, re_export_imported_name FROM exports",
        )
        .all();
  for (const r of exportRows) {
    let s = exportLocalNamesByFile.get(r.file_path);
    if (!s) {
      s = new Map();
      exportLocalNamesByFile.set(r.file_path, s);
    }
    // A local export alias (`export { Internal as API }`, `export default
    // Internal`) publishes the declaration under the exported name.
    s.set(
      r.name,
      r.is_re_export === 0 && r.re_export_imported_name
        ? r.re_export_imported_name
        : r.name,
    );
    if (r.is_re_export === 1 && r.re_export_source) {
      let re = reExportsByFile.get(r.file_path);
      if (!re) {
        re = new Map();
        reExportsByFile.set(r.file_path, re);
      }
      re.set(r.name, {
        target: r.re_export_resolved_path,
        imported_name: r.re_export_imported_name ?? r.name,
      });
    }
  }

  return rows.map((row) =>
    resolveHeritageRow(
      row,
      symbolsByFile,
      defaultExportByFile,
      { scopeParents, namespaceGroups, namespaceGroupByDeclaration },
      importsByFile,
      depsByFile,
      exportLocalNamesByFile,
      reExportsByFile,
    ),
  );
}

export function persistTypeHeritageResolution(
  db: CodemapDatabase,
  rows: TypeHeritageRow[],
) {
  const tx = db.transaction(() => {
    for (const row of rows) {
      if (row.id == null) continue;
      db.run(
        `UPDATE type_heritage
         SET base_file_path = ?, base_symbol_id = ?, resolution_kind = ?
         WHERE id = ?`,
        [row.base_file_path, row.base_symbol_id, row.resolution_kind, row.id],
      );
    }
  });
  tx();
}
