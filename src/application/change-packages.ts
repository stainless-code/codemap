import { isBuiltin } from "node:module";
import { posix } from "node:path";

import type { CodemapDatabase } from "../db";
import type { ChangedFile } from "../git-changed";
import { isInFolder } from "../own-packages";
import type { ComparedSide } from "./change-declarations";
import { compareText } from "./change-files";
import type { CallPlace } from "./change-uses";
import { isManifest } from "./package-manifests";
import { importedName } from "./package-mentions";
import { importOfPackage } from "./unread-files";
import type { SearchUnread } from "./unread-files";

export interface PackageFileChange {
  file_path: string;
  kinds_before: string[];
  kinds_now: string[];
}

export interface ChangedPackage {
  name: string;
  package_files: PackageFileChange[];
  other_package_files: number;
  import_files: number;
  undeclared_in: string[];
  possible_uses: CallPlace[];
  named_in: { file_path: string; line_start: number | null }[] | null;
}

interface PackageImport {
  file_path: string;
  module: string;
  is_type_only: number;
}

interface PackageMention {
  file_path: string;
  line_start: number | null;
  package: string;
}

interface DeclaredPackage {
  declared_in: string;
  package: string;
}

export function findChangedPackages(
  before: ComparedSide,
  now: ComparedSide,
  files: readonly ChangedFile[],
  searchUnread: SearchUnread,
): ChangedPackage[] {
  const changes = findChangedDeclarations(before.db, now.db, files);
  if (changes.size === 0) return [];

  const names = [...changes.keys()];
  const modules = JSON.stringify([...new Set(names.map(importedName))]);
  const declared = Map.groupBy(
    now.db
      .query<DeclaredPackage & { module: string }>(
        `SELECT DISTINCT declared_in, package, imported_as AS module
         FROM declared_packages
         WHERE imported_as IN (SELECT value FROM json_each(?))`,
      )
      .all(modules),
    ({ module }) => module,
  );
  const imports = Map.groupBy(
    now.db
      .query<PackageImport>(
        `SELECT file_path, package AS module, MIN(is_type_only) AS is_type_only
         FROM package_imports
         WHERE package IN (SELECT value FROM json_each(?))
         GROUP BY package, file_path
         ORDER BY file_path`,
      )
      .all(modules),
    ({ module }) => module,
  );
  const mentions = Map.groupBy(
    now.db
      .query<PackageMention>(
        `SELECT file_path, line_number AS line_start, package
         FROM package_mentions
         WHERE package IN (SELECT value FROM json_each(?))
         ORDER BY is_possible, file_path`,
      )
      .all(JSON.stringify(names)),
    (mention) => mention.package,
  );

  return names
    .map((name) => {
      const module = importedName(name);
      const package_files = changes.get(name)!;
      const declarations = declared.get(module) ?? [];
      const changed = new Set(package_files.map(({ file_path }) => file_path));
      const declaring = declarations
        .filter((declaration) => declaration.package === name)
        .map(({ declared_in }) => declared_in);
      const others = declaring.filter((path) => !changed.has(path));
      const countsHere = countsForOneOf(changed, others);

      const importers = (imports.get(module) ?? []).filter(countsHere);
      const importing = new Set(importers.map(({ file_path }) => file_path));
      const isOtherFile = (place: { file_path: string }): boolean =>
        countsHere(place) && !importing.has(place.file_path);
      const isDeclared = ({ file_path, is_type_only }: PackageImport) =>
        declarations.some(
          (declaration) =>
            (declaration.package === module ||
              is_type_only === 1 ||
              module === "bun") &&
            isBelow(declaration.declared_in, file_path),
        );
      return {
        name,
        package_files,
        other_package_files: others.length,
        import_files: importers.length,
        undeclared_in: importers
          .filter(
            (importer) =>
              (name === module || importer.is_type_only === 1) &&
              !isDeclared(importer),
          )
          .map(({ file_path }) => file_path),
        possible_uses: [
          ...(isBuiltin(module) ? readImportsLikeNode(now.db, module) : []),
          ...searchUnread([importOfPackage(module)]),
        ].filter(isOtherFile),
        named_in:
          declaring.length === 0
            ? null
            : (mentions.get(name) ?? [])
                .filter(isOtherFile)
                .map(({ file_path, line_start }) => ({
                  file_path,
                  line_start,
                })),
      };
    })
    .sort(byWhatIsMissing);
}

const readImportsLikeNode = (db: CodemapDatabase, module: string) =>
  db
    .query<CallPlace>(
      `SELECT file_path, MIN(line_number) AS line_start FROM imports
       WHERE source IN (?, ? || '/')
       GROUP BY file_path ORDER BY file_path`,
    )
    .all(module, module);

export const isRemoved = ({ package_files }: ChangedPackage): boolean =>
  package_files.every(({ kinds_now }) => kinds_now.length === 0);

function byWhatIsMissing(a: ChangedPackage, b: ChangedPackage): number {
  return (
    b.undeclared_in.length - a.undeclared_in.length ||
    b.possible_uses.length - a.possible_uses.length ||
    Number(isRemoved(a)) - Number(isRemoved(b)) ||
    compareText(a.name, b.name)
  );
}

const isBelow = (manifest: string, path: string): boolean =>
  isInFolder(posix.dirname(manifest), path);

function countsForOneOf(
  changed: ReadonlySet<string>,
  others: readonly string[],
): (place: { file_path: string }) => boolean {
  const deepestFirst = [...changed, ...others].sort(
    (a, b) => b.length - a.length,
  );
  return ({ file_path }) => {
    const nearest = deepestFirst.find((path) => isBelow(path, file_path));
    return nearest === undefined ? others.length === 0 : changed.has(nearest);
  };
}

function findChangedDeclarations(
  baseDb: CodemapDatabase,
  db: CodemapDatabase,
  files: readonly ChangedFile[],
): Map<string, PackageFileChange[]> {
  const found = new Map<string, PackageFileChange[]>();
  const manifests = files.filter(({ before, after }) =>
    isManifest((after ?? before)!),
  );
  if (manifests.length === 0) return found;

  const ownNow = readOwnNames(db);
  const ownBefore = readOwnNames(baseDb);
  const kindsBefore = readDeclaredKinds(
    baseDb,
    manifests.flatMap(({ before }) => before ?? []),
    (name) => ownNow.has(name) || ownBefore.has(name),
  );
  const kindsNow = readDeclaredKinds(
    db,
    manifests.flatMap(({ after }) => after ?? []),
    (name) => ownNow.has(name),
  );
  for (const { before, after } of manifests) {
    const old = before === undefined ? NOTHING : kindsBefore.get(before);
    const current = after === undefined ? NOTHING : kindsNow.get(after);
    if (old === undefined || current === undefined) continue;
    for (const name of new Set([...old.keys(), ...current.keys()])) {
      const kinds_before = old.get(name) ?? [];
      const kinds_now = current.get(name) ?? [];
      if (kinds_before.join() === kinds_now.join()) continue;
      const change = {
        file_path: (after ?? before)!,
        kinds_before,
        kinds_now,
      };
      const known = found.get(name);
      if (known === undefined) found.set(name, [change]);
      else known.push(change);
    }
  }
  for (const changes of found.values()) {
    changes.sort((a, b) => compareText(a.file_path, b.file_path));
  }
  return found;
}

const NOTHING: ReadonlyMap<string, string[]> = new Map();

const readOwnNames = (db: CodemapDatabase): Set<string> =>
  new Set(
    db
      .query<{ name: string }>(
        `SELECT package_name AS name FROM package_entries
         WHERE kind = 'package' AND package_name IS NOT NULL`,
      )
      .all()
      .map(({ name }) => name),
  );

function readDeclaredKinds(
  db: CodemapDatabase,
  paths: readonly string[],
  isLeftOut: (name: string) => boolean,
): Map<string, Map<string, string[]>> {
  const rows = db
    .query<{ path: string; name: string | null; kinds: string }>(
      `SELECT e.declared_in AS path, d.package AS name, group_concat(d.kind) AS kinds
       FROM json_each(?) wanted
       CROSS JOIN package_entries e ON e.declared_in = wanted.value AND e.kind = 'package'
       LEFT JOIN declared_packages d ON d.declared_in = e.declared_in
         AND d.version NOT GLOB 'workspace:*'
       GROUP BY e.declared_in, d.package`,
    )
    .all(JSON.stringify(paths));
  const found = new Map<string, Map<string, string[]>>();
  for (const { path, name, kinds } of rows) {
    const packages = found.get(path) ?? new Map<string, string[]>();
    found.set(path, packages);
    if (name !== null && !isLeftOut(name)) {
      packages.set(name, kinds.split(",").sort());
    }
  }
  return found;
}
