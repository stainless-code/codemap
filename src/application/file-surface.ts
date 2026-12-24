/**
 * What other files can see of a file. Their bindings, base classes and call
 * targets are resolved from it, so an edit that leaves it as it was leaves them
 * as they were.
 */

import type {
  CodemapDatabase,
  ScopeRow,
  SymbolRow,
  TypeHeritageRow,
} from "../db";
import { isGlobalAugmentation, isQuotedModule } from "./bindings-engine";
import { memberNameOf } from "./class-members";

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
  | "type_name"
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

/** The declarations of one name in one scope, in source order. */
interface Declarations {
  /** One text for each, without its place in the file. */
  shape: string[];
  /** Positions in `symbols`. */
  members: number[];
}

/** Everything declared under one name at the top level of the file. */
interface Group {
  shape: string[];
  /** Calls can lead through it to a member. */
  isType: boolean;
  /** Its blocks share their members, so their order counts across scopes. */
  isNamespace: boolean;
}

interface Surface {
  groups: Map<string, Group>;
  /** By scope and name. */
  declarations: Map<string, Declarations & { top: string }>;
  /** Names that something visible leads to: exports, types, base classes. */
  mentioned: Set<string>;
}

/** Bodies whose declarations can be reached from outside. */
const OPEN_SCOPES = new Set(["namespace", "class", "interface"]);

/** `declare module "x"` and `declare global` put their content elsewhere. */
const AMBIENT = "";

const declarationKey = (path: string, name: string): string =>
  `${path}\0${name}`;

const rootOf = (name: string): string => name.split(".")[0]!;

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
      group = { shape: [], isType: false, isNamespace: isAmbient };
      groups.set(top, group);
    }
    return { group, top, path: place.path };
  };

  for (const [index, symbol] of symbols.entries()) {
    const { name, kind, type_name } = symbol;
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
      type_name ?? null,
      isStatic,
      isPrivate,
      isGlobalAugmentation(symbol.signature),
      kind === "namespace" && isQuotedModule(symbol.signature),
    ]);
    group.shape.push(shape);
    group.isType ||= OPEN_SCOPES.has(kind) || Boolean(type_name);
    group.isNamespace ||= kind === "namespace";
    const key = declarationKey(path, name);
    let declared = declarations.get(key);
    if (declared === undefined) {
      declared = { top, shape: [], members: [] };
      declarations.set(key, declared);
    }
    declared.shape.push(shape);
    declared.members.push(index);
    if (type_name) mentioned.add(rootOf(type_name));
    if (symbol.is_exported || symbol.is_default_export) mentioned.add(name);
  }

  for (const base of bases) {
    const found = groupAt(base.child_scope_local_id ?? 0, base.child_name);
    if (found === undefined) continue;
    found.group.isType = true;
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

/** The imports and exports of a file as they are stored. */
interface Links {
  /** For each published name, `*` included: where it comes from. */
  exports: Map<string, string>;
  /** For each name that an own declaration publishes: that declaration. */
  published: Map<string, string>;
  /** Names that come from another file; what they are isn't known here. */
  passedOn: Set<string>;
  /** For each imported name: where it comes from. */
  imports: Map<string, string>;
  /** Every edge to another file, with its kind. */
  edges: string;
  /** Every import, also those that lead nowhere. */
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
    specifiers: JSON.stringify(specifiers),
  };
}

/** What an edit changed for other files. */
export interface FileChange {
  /** Published names that lead to another declaration now, or `all` of them. */
  names: "all" | ReadonlySet<string>;
  /** Published names that are new, gone, or come from elsewhere. */
  movedNames: ReadonlySet<string>;
  /** Calls that go through a class or a typed value may lead elsewhere. */
  typesChanged: boolean;
  /** The file depends on other files, or in another way. */
  edgesChanged: boolean;
  /** Other imports, or they lead elsewhere. */
  specifiersChanged: boolean;
}

export interface FileReplacement {
  /**
   * For each new symbol the id of the same declaration in the old rows. Other
   * files point at these ids, so they have to stay.
   */
  keptIds: readonly (number | undefined)[];
  /** Compares with the rows that are stored now. */
  compare(): FileChange;
}

/** Reads the old rows of a file; call it before they are replaced. */
export function planReplacement(
  db: CodemapDatabase,
  path: string,
  next: FileDeclarations,
): FileReplacement {
  const oldSymbols = db
    .query<SurfaceSymbol & { id: number }>(
      `SELECT id, name, kind, signature, is_exported, is_default_export, scope_local_id,
              class_scope_id, body_line_count, type_name, name_column_start, name_column_end
       FROM symbols WHERE file_path = ? ORDER BY id`,
    )
    .all(path);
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
      const mentioned = new Set([
        ...before.mentioned,
        ...after.mentioned,
        ...published.map(([, local]) => local),
      ]);
      const isType = (local: string): boolean =>
        before.groups.get(local)?.isType === true ||
        after.groups.get(local)?.isType === true;
      return {
        names:
          movedNames.has("*") || changedGroups.has(AMBIENT) ? "all" : names,
        movedNames,
        typesChanged:
          [...mentioned].some(
            (local) =>
              (changedGroups.has(local) && isType(local)) ||
              links.imports.get(local) !== linksBefore.imports.get(local),
          ) ||
          [...movedNames].some(
            (name) =>
              links.passedOn.has(name) || linksBefore.passedOn.has(name),
          ),
        edgesChanged: links.edges !== linksBefore.edges,
        specifiersChanged: links.specifiers !== linksBefore.specifiers,
      };
    },
  };
}

function isSame(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((text, index) => text === b[index]);
}

/** Keys that only one map has, or whose values differ. */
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
