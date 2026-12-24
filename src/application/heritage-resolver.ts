import { appendRows } from "../append-rows";
import type { CodemapDatabase, TypeHeritageRow } from "../db";
import {
  findMergedNamespaceMember,
  isGlobalAugmentation,
  isNamespaceGroupExported,
  loadExportGraph,
  loadScopeIndex,
  resolveNamespaceMemberSymbol,
} from "./bindings-engine";

interface ImportSpec {
  source: string;
  imported_name: string;
}

type ExportGraph = ReturnType<typeof loadExportGraph>;

interface SymbolEntry {
  id: number;
  name: string;
  line_start: number;
  kind: string;
  scope_local_id: number;
  is_exported: number;
  global_augmentation: boolean;
}

const MAX_REEXPORT_DEPTH = 10;

type LookupSpace = "value" | "type";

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

function hasPersistedQualifier(row: TypeHeritageRow): boolean {
  const qualified = row.base_qualified_name;
  return qualified != null && qualified !== "(expression)";
}

function findExport(
  exportGraph: ExportGraph,
  file: string,
  name: string,
): { file: string; name: string } | null {
  const chain = exportGraph.resolve(file, name);
  return chain?.truncated === 0
    ? { file: chain.to_file, name: chain.to_name }
    : null;
}

/**
 * File an unresolved base still depends on: the end of an explicit re-export
 * chain, or `startFile` when that chain is broken. Null once `export *` is
 * involved, because the type recipes match a recorded file by name and could
 * link a private declaration.
 */
function explicitProvider(
  exportGraph: ExportGraph,
  startFile: string,
  startName: string,
): string | null {
  if (
    !exportGraph.localNames.get(startFile)?.has(startName) &&
    !exportGraph.named.get(startFile)?.has(startName)
  )
    return null;
  let file = startFile;
  let name = startName;
  const visited = new Set<string>();
  for (let i = 0; i < MAX_REEXPORT_DEPTH; i++) {
    const key = `${file}|${name}`;
    if (visited.has(key)) return startFile;
    visited.add(key);
    if (exportGraph.localNames.get(file)?.has(name)) return file;
    const entry = exportGraph.named.get(file)?.get(name);
    if (!entry) return exportGraph.starTargets.has(file) ? null : file;
    if (entry.isModuleNamespace) return null;
    if (!entry.file) return startFile;
    file = entry.file;
    name = entry.name;
  }
  return startFile;
}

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

function selectDefaultBase(
  file: string,
  space: LookupSpace,
  defaultExportByFile: Map<string, SymbolEntry>,
): SymbolEntry | null {
  const symbol = defaultExportByFile.get(file);
  return symbol && spaceRank(symbol.kind, space) <= 1 ? symbol : null;
}

function selectExportedBase(
  { file, name }: { file: string; name: string },
  space: LookupSpace,
  symbolsByFile: Map<string, Map<string, SymbolEntry[]>>,
  defaultExportByFile: Map<string, SymbolEntry>,
): SymbolEntry | null {
  if (name === "default")
    return selectDefaultBase(file, space, defaultExportByFile);
  const candidates = symbolsByFile.get(file)?.get(name) ?? [];
  return selectBaseSymbol(
    candidates.filter((symbol) => symbol.scope_local_id === 0),
    space,
  );
}

function findLexicalBase(
  row: TypeHeritageRow,
  fileSymbols: Map<string, SymbolEntry[]> | undefined,
  scopeParents: ReadonlyMap<number, number | null> | undefined,
  namespaceGroups: ReadonlyMap<number, number> | undefined,
): SymbolEntry | null {
  const candidates = fileSymbols?.get(row.base_simple_name);
  if (!candidates?.length) return null;
  const inheritedScope = row.child_scope_local_id;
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

type NamespaceRoot =
  | { status: "found"; symbol: SymbolEntry }
  | { status: "shadowed" }
  | { status: "missing" };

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
  const shadows = (symbol: SymbolEntry) =>
    space === "type"
      ? spaceRank(symbol.kind, space) === 1
      : spaceRank(symbol.kind, space) !== 2;
  if (scope === undefined) {
    const found = pickNamespaceAt(candidates, 0, namespaceGroups);
    if (found) return { status: "found", symbol: found };
    return declarations.some(
      (symbol) => symbol.scope_local_id === 0 && shadows(symbol),
    )
      ? { status: "shadowed" }
      : { status: "missing" };
  }
  let current: number | undefined = scope;
  while (current !== undefined) {
    const found = pickNamespaceAt(candidates, current, namespaceGroups);
    if (found) return { status: "found", symbol: found };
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

type QualifiedBaseResolution =
  | {
      status: "resolved";
      file: string;
      symbol: SymbolEntry;
      kind: "same-file" | "imported";
    }
  | { status: "provider-only"; file: string | null };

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
  exportGraph: ExportGraph,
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
  if (root.status === "shadowed")
    return { status: "provider-only", file: null };

  let remaining = members;

  if (!namespace) {
    const imp = importsByFile.get(childFile)?.get(rootName);
    const targetFile = imp
      ? depsByFile.get(childFile)?.get(imp.source)
      : undefined;
    providerFile = targetFile ?? null;
    if (imp && targetFile) {
      let exported =
        imp.imported_name === "*"
          ? { file: targetFile, name: "*" }
          : findExport(exportGraph, targetFile, imp.imported_name);
      if (!exported) {
        return {
          status: "provider-only",
          file:
            explicitProvider(exportGraph, targetFile, imp.imported_name) ??
            targetFile,
        };
      }
      while (exported.name === "*") {
        const moduleFile: string = exported.file;
        const [exportName, ...rest]: string[] = remaining;
        exported = exportName
          ? findExport(exportGraph, moduleFile, exportName)
          : null;
        if (!exported) return { status: "provider-only", file: moduleFile };
        remaining = rest;
      }
      const { file: exportedFile, name: declarationName } = exported;
      providerFile = exportedFile;
      if (remaining.length === 0) {
        const symbol = selectExportedBase(
          exported,
          space,
          symbolsByFile,
          defaultExportByFile,
        );
        return symbol
          ? {
              status: "resolved",
              file: exportedFile,
              symbol,
              kind: "imported",
            }
          : { status: "provider-only", file: exportedFile };
      }
      const published = findNamespaceRoot(
        exportedFile,
        declarationName,
        undefined,
        space,
        symbolsByFile,
        scopeIndex.scopeParents.get(exportedFile),
        scopeIndex.namespaceGroups.get(exportedFile),
      );
      const publishedByAlias =
        exportGraph.localNames.get(exportedFile)?.get(declarationName) !==
        declarationName;
      if (
        published.status === "found" &&
        (publishedByAlias ||
          isNamespaceGroupExported(
            exportedFile,
            published.symbol,
            (path) => symbolsByFile.get(path),
            scopeIndex.namespaceGroupByDeclaration,
          ))
      ) {
        namespace = published.symbol;
        file = exportedFile;
        kind = "imported";
      }
    }
  }
  if (!namespace) return { status: "provider-only", file: providerFile };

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
    const member = isBase
      ? (resolveMember((candidate) => spaceRank(candidate.kind, space) === 0) ??
        resolveMember((candidate) => spaceRank(candidate.kind, space) === 1))
      : resolveMember((candidate) => candidate.kind === "namespace");
    if (!member)
      return {
        status: "provider-only",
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
  exportGraph: ExportGraph,
): TypeHeritageRow {
  if (row.base_qualified_name === "(expression)") {
    return row;
  }
  if (hasPersistedQualifier(row)) {
    const qualified = resolveQualifiedBase(
      row,
      symbolsByFile,
      defaultExportByFile,
      scopeIndex,
      importsByFile,
      depsByFile,
      exportGraph,
    );
    if (qualified.status === "provider-only") {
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
  if (imp && imp.imported_name !== "*") {
    const targetFile = depsByFile.get(row.child_file_path)?.get(imp.source);
    if (targetFile) {
      const exported = findExport(exportGraph, targetFile, imp.imported_name);
      const symbol =
        exported &&
        selectExportedBase(exported, space, symbolsByFile, defaultExportByFile);
      const baseFile = symbol
        ? exported.file
        : explicitProvider(exportGraph, targetFile, imp.imported_name);
      if (baseFile) {
        return {
          ...row,
          base_file_path: baseFile,
          base_symbol_id: symbol?.id ?? null,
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

export function withBarrels(
  db: CodemapDatabase,
  changedPaths: readonly string[],
): Set<string> {
  const scope = new Set(changedPaths);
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
  for (const path of scope) {
    for (const barrel of barrelsByTarget.get(path) ?? []) scope.add(barrel);
  }
  return scope;
}

export function expandHeritageResolveScope(
  db: CodemapDatabase,
  changedPaths: readonly string[],
): string[] {
  if (changedPaths.length === 0) return [];
  const scope = withBarrels(db, changedPaths);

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

function selectIn<T>(
  db: CodemapDatabase,
  sql: string,
  values: readonly string[],
  suffix = "",
): T[] {
  const rows: T[] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) {
    const chunk = values.slice(i, i + IN_CHUNK);
    appendRows(
      rows,
      db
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
// These kinds are most of the table: `+kind` keeps SQLite from looking up each
// of those rows through an index on `kind`.
const HERITAGE_SYMBOL_KINDS =
  "+kind IN ('class','interface','type','namespace','const','let','var','function','enum')";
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
  const targets = new Set<string>();
  for (const row of selectIn<{ resolved_path: string | null }>(
    db,
    "SELECT resolved_path FROM imports WHERE resolved_path IS NOT NULL AND file_path IN",
    childFiles,
  )) {
    if (row.resolved_path) targets.add(row.resolved_path);
  }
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

function selectHeritageRows(
  db: CodemapDatabase,
  filePaths: readonly string[],
): TypeHeritageRow[] {
  const rows: TypeHeritageRow[] = [];
  for (let i = 0; i < filePaths.length; i += IN_CHUNK) {
    const chunk = filePaths.slice(i, i + IN_CHUNK);
    const list = chunk.map(() => "?").join(",");
    appendRows(
      rows,
      db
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
  const defaultRows = fileScope
    ? selectIn<HeritageSymbolRow>(
        db,
        `${HERITAGE_SYMBOL_SELECT} WHERE is_default_export = 1 AND file_path IN`,
        fileScope.symbolFiles,
        defaultSuffix,
      )
    : db
        .query<HeritageSymbolRow>(
          `${HERITAGE_SYMBOL_SELECT} WHERE is_default_export = 1${defaultSuffix}`,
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

  const exportGraph = loadExportGraph(db, false, undefined, undefined, {
    paths: fileScope?.exportFiles,
    resolveModuleNamespaces: true,
  });

  return rows.map((row) =>
    resolveHeritageRow(
      row,
      symbolsByFile,
      defaultExportByFile,
      { scopeParents, namespaceGroups, namespaceGroupByDeclaration },
      importsByFile,
      depsByFile,
      exportGraph,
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
