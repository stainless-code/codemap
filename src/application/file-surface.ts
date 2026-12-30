import type {
  CodemapDatabase,
  ScopeRow,
  SymbolRow,
  TypeHeritageRow,
} from "../db";
import { namesIn, parseValueType } from "../value-type";
import { isGlobalAugmentation, isQuotedModule } from "./bindings-engine";
import { memberNameOf } from "./class-members";
import { namesOfTypes, readBroughtNames } from "./loading-links";

type SurfaceSymbol = Pick<
  SymbolRow,
  | "name"
  | "kind"
  | "signature"
  | "is_exported"
  | "is_default_export"
  | "scope_local_id"
  | "class_scope_id"
  | "body_line_count"
  | "value"
  | "value_type"
  | "name_column_start"
  | "name_column_end"
>;

type SurfaceScope = Pick<
  ScopeRow,
  "local_id" | "parent_local_id" | "kind" | "owner_symbol_name"
>;

type SurfaceBase = Pick<
  TypeHeritageRow,
  | "child_name"
  | "child_kind"
  | "child_scope_local_id"
  | "relation"
  | "base_simple_name"
  | "base_qualified_name"
>;

export interface FileDeclarations {
  symbols: readonly SurfaceSymbol[];
  scopes: readonly SurfaceScope[];
  bases: readonly SurfaceBase[];
}

interface Declarations {
  shape: string[];
  members: number[];
}

interface Group {
  shape: string[];
  isNamespace: boolean;
}

interface Surface {
  groups: Map<string, Group>;
  declarations: Map<string, Declarations & { top: string }>;
  mentioned: Set<string>;
}

const OPEN_SCOPES = new Set(["namespace", "class", "interface"]);

const AMBIENT = "";

const declarationKey = (path: string, name: string): string =>
  `${path}\0${name}`;

const rootOf = (name: string): string => name.split(".")[0]!;

const isTopLevel = ({ scope_local_id }: SurfaceSymbol): boolean =>
  !scope_local_id;

function describe({ symbols, scopes, bases }: FileDeclarations): Surface {
  const groups = new Map<string, Group>();
  const declarations: Surface["declarations"] = new Map();
  const mentioned = new Set<string>([AMBIENT]);
  const isAmbient = symbols.some(
    ({ kind, signature }) =>
      isGlobalAugmentation(signature) ||
      (kind === "namespace" && isQuotedModule(signature)),
  );

  const classNames = new Map<number, string>();
  for (const { kind, name, class_scope_id } of symbols) {
    if ((kind === "class" || kind === "interface") && class_scope_id != null) {
      classNames.set(class_scope_id, name);
    }
  }

  const places = new Map<number, { path: string; top?: string }>([
    [0, { path: "" }],
  ]);
  const seen = new Map<string, number>();
  for (const { local_id, parent_local_id, kind, owner_symbol_name } of scopes) {
    const parent = places.get(parent_local_id ?? 0);
    if (local_id === 0 || parent === undefined || !OPEN_SCOPES.has(kind)) {
      continue;
    }
    const name = classNames.get(local_id) ?? owner_symbol_name ?? AMBIENT;
    const path = `${parent.path}/${kind} ${name}`;
    const nth = seen.get(path) ?? 0;
    seen.set(path, nth + 1);
    places.set(local_id, {
      path: `${path} ${nth}`,
      top: parent.top ?? name,
    });
  }

  const groupAt = (scope: number, name: string) => {
    const place = places.get(scope);
    if (place === undefined) return undefined;
    const top = isAmbient ? AMBIENT : (place.top ?? name);
    let group = groups.get(top);
    if (group === undefined) {
      group = { shape: [], isNamespace: isAmbient };
      groups.set(top, group);
    }
    return { group, top, path: place.path };
  };

  for (const [index, symbol] of symbols.entries()) {
    const { name, kind, value_type } = symbol;
    const declaredIn = symbol.scope_local_id ?? 0;
    const found = groupAt(
      kind === "class" || kind === "interface"
        ? declaredIn
        : (symbol.class_scope_id ?? declaredIn),
      name,
    );
    if (found === undefined) continue;
    const { isStatic, isPrivate } = memberNameOf({
      name,
      signature: symbol.signature,
      name_column_start: symbol.name_column_start ?? 0,
      name_column_end: symbol.name_column_end ?? 0,
    });
    const { group, top, path } = found;
    const shape = JSON.stringify([
      path,
      name,
      kind,
      symbol.is_exported,
      symbol.is_default_export,
      symbol.body_line_count != null,
      value_type ?? null,
      kind === "const" && symbol.is_exported ? symbol.value : null,
      isStatic,
      isPrivate,
      isGlobalAugmentation(symbol.signature),
      kind === "namespace" && isQuotedModule(symbol.signature),
    ]);
    group.shape.push(shape);
    group.isNamespace ||= kind === "namespace";
    const key = declarationKey(path, name);
    let declared = declarations.get(key);
    if (declared === undefined) {
      declared = { top, shape: [], members: [] };
      declarations.set(key, declared);
    }
    declared.shape.push(shape);
    declared.members.push(index);
    if (value_type) {
      for (const root of namesIn(value_type)) mentioned.add(root);
    }
    if (symbol.is_exported || symbol.is_default_export) mentioned.add(name);
  }

  for (const base of bases) {
    const found = groupAt(base.child_scope_local_id ?? 0, base.child_name);
    if (found === undefined) continue;
    found.group.shape.push(
      JSON.stringify([
        found.path,
        base.child_name,
        base.child_kind,
        base.relation,
        base.base_simple_name,
        base.base_qualified_name ?? null,
      ]),
    );
    mentioned.add(rootOf(base.base_qualified_name ?? base.base_simple_name));
  }

  return { groups, declarations, mentioned };
}

interface Links {
  exports: Map<string, string>;
  published: Map<string, string>;
  passedOn: Set<string>;
  imports: Map<string, string>;
  edges: string;
  brought: string;
  specifiers: string;
}

function readLinks(db: CodemapDatabase, path: string): Links {
  const exports = new Map<string, string>();
  const published = new Map<string, string>();
  const passedOn = new Set<string>();
  for (const { name, ...origin } of db
    .query<{
      name: string;
      is_re_export: number;
      re_export_source: string | null;
      re_export_resolved_path: string | null;
      re_export_imported_name: string | null;
    }>(
      `SELECT name, is_re_export, re_export_source, re_export_resolved_path, re_export_imported_name
       FROM exports WHERE file_path = ? ORDER BY id`,
    )
    .all(path)) {
    exports.set(name, `${exports.get(name) ?? ""}${JSON.stringify(origin)}`);
    if (origin.is_re_export === 1 && origin.re_export_source) {
      passedOn.add(name);
    } else published.set(name, origin.re_export_imported_name ?? name);
  }
  const imports = new Map<string, string>();
  for (const { local_name, ...source } of db
    .query<{
      local_name: string;
      source: string;
      imported_name: string;
      resolved_path: string | null;
    }>(
      `SELECT s.local_name, s.source, s.imported_name,
              COALESCE(i.resolved_path, (
                SELECT o.resolved_path FROM imports o
                WHERE o.file_path = s.file_path AND o.source = s.source
                  AND o.resolved_path IS NOT NULL
                ORDER BY o.id DESC LIMIT 1
              )) AS resolved_path
       FROM import_specifiers s LEFT JOIN imports i ON i.id = s.import_id
       WHERE s.file_path = ? ORDER BY s.id`,
    )
    .all(path)) {
    imports.set(
      local_name,
      `${imports.get(local_name) ?? ""}${JSON.stringify(source)}`,
    );
  }
  const edges = db
    .query(
      `WITH file(path) AS (SELECT ?)
       SELECT 'dependency' AS link, to_path AS target, kind AS detail
       FROM file JOIN dependencies ON from_path = path
       UNION SELECT 'import', resolved_path, is_type_only
       FROM file JOIN imports ON file_path = path WHERE resolved_path IS NOT NULL
       UNION SELECT 'export', re_export_resolved_path, is_type_only
       FROM file JOIN exports ON file_path = path WHERE re_export_resolved_path IS NOT NULL
       UNION SELECT 'dynamic', resolved_path, NULL
       FROM file JOIN dynamic_imports ON file_path = path WHERE resolved_path IS NOT NULL
       ORDER BY 1, 2, 3`,
    )
    .all(path);
  const specifiers = db
    .query(
      "SELECT source, resolved_path FROM imports WHERE file_path = ? ORDER BY source, resolved_path",
    )
    .all(path);
  return {
    exports,
    published,
    passedOn,
    imports,
    edges: JSON.stringify(edges),
    brought: JSON.stringify(readBroughtNames(db, [path])),
    specifiers: JSON.stringify(specifiers),
  };
}

export interface FileChange {
  names: "all" | ReadonlySet<string>;
  movedNames: ReadonlySet<string>;
  newNames: ReadonlySet<string>;
  typesChanged: boolean;
  edgesChanged: boolean;
  broughtChanged: boolean;
  movedOrRetyped: ReadonlySet<string>;
  specifiersChanged: boolean;
}

export interface FileReplacement {
  keptIds: readonly (number | undefined)[];
  compare(): FileChange;
}

export function planReplacement(
  db: CodemapDatabase,
  path: string,
  next: FileDeclarations,
): FileReplacement {
  const oldSymbols = db
    .query<
      Omit<SurfaceSymbol, "value_type"> & {
        id: number;
        value_type: string | null;
      }
    >(
      `SELECT id, name, kind, signature, is_exported, is_default_export, scope_local_id,
              class_scope_id, body_line_count, value, value_type, name_column_start, name_column_end
       FROM symbols WHERE file_path = ? ORDER BY id`,
    )
    .all(path)
    .map((symbol) => ({
      ...symbol,
      value_type: parseValueType(symbol.value_type),
    }));
  const before = describe({
    symbols: oldSymbols,
    scopes: db
      .query<SurfaceScope>(
        `SELECT local_id, parent_local_id, kind, owner_symbol_name
         FROM scopes WHERE file_path = ? ORDER BY local_id`,
      )
      .all(path),
    bases: db
      .query<SurfaceBase>(
        `SELECT child_name, child_kind, child_scope_local_id, relation, base_simple_name, base_qualified_name
         FROM type_heritage WHERE child_file_path = ? ORDER BY id`,
      )
      .all(path),
  });
  const after = describe(next);
  const typesBefore = namesOfTypes(oldSymbols.filter(isTopLevel));
  const typesNow = namesOfTypes(next.symbols.filter(isTopLevel));
  const linksBefore = readLinks(db, path);

  const changedGroups = new Set(
    changedKeys(before.groups, after.groups, (old, now) =>
      isSame(old.shape, now.shape),
    ),
  );
  const isNamespace = (top: string): boolean =>
    before.groups.get(top)?.isNamespace === true ||
    after.groups.get(top)?.isNamespace === true;
  const changedDeclarations = new Set(
    changedKeys(
      before.declarations,
      after.declarations,
      (old, now) =>
        isSame(old.shape, now.shape) &&
        !(isNamespace(now.top) && changedGroups.has(now.top)),
    ),
  );
  const keptIds: (number | undefined)[] = next.symbols.map(() => undefined);
  for (const [key, { members }] of after.declarations) {
    if (changedDeclarations.has(key)) continue;
    const old = before.declarations.get(key)!.members;
    for (const [nth, index] of members.entries()) {
      keptIds[index] = oldSymbols[old[nth]!]!.id;
    }
  }

  return {
    keptIds,
    compare() {
      const links = readLinks(db, path);
      const movedNames = new Set(
        changedKeys(linksBefore.exports, links.exports),
      );
      const published = [...linksBefore.published, ...links.published];
      const isChanged = (local: string): boolean =>
        changedDeclarations.has(declarationKey("", local)) ||
        (isNamespace(local) && changedGroups.has(local));
      const names = new Set(movedNames);
      for (const [name, local] of published) {
        if (isChanged(local)) names.add(name);
      }
      const seenBefore = new Set([
        ...before.mentioned,
        ...linksBefore.published.values(),
      ]);
      return {
        names:
          movedNames.has("*") || changedGroups.has(AMBIENT) ? "all" : names,
        movedNames,
        newNames: new Set(
          [...names].filter((name) => !linksBefore.exports.has(name)),
        ),
        typesChanged:
          [...seenBefore].some(
            (local) =>
              changedGroups.has(local) ||
              links.imports.get(local) !== linksBefore.imports.get(local),
          ) ||
          [...movedNames].some(
            (name) =>
              links.passedOn.has(name) || linksBefore.passedOn.has(name),
          ),
        edgesChanged: links.edges !== linksBefore.edges,
        broughtChanged: links.brought !== linksBefore.brought,
        movedOrRetyped: new Set([
          ...movedNames,
          ...published
            .filter(
              ([, local]) => typesBefore.has(local) !== typesNow.has(local),
            )
            .map(([name]) => name),
        ]),
        specifiersChanged: links.specifiers !== linksBefore.specifiers,
      };
    },
  };
}

function isSame(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((text, index) => text === b[index]);
}

function changedKeys<T>(
  before: ReadonlyMap<string, T>,
  after: ReadonlyMap<string, T>,
  isEqual: (before: T, after: T) => boolean = Object.is,
): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => {
    const [old, now] = [before.get(key), after.get(key)];
    return old === undefined || now === undefined || !isEqual(old, now);
  });
}
