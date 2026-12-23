import { join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import {
  createOwnPackages,
  exportedFiles,
  ownImportLacksSourceEdge,
  packageNameOfSpecifier,
} from "../own-packages";
import type { OwnPackage, OwnPackages } from "../own-packages";
import { resolveModuleSpecifier } from "../resolver";

/** A module object: its indexed file, or null when it is ours but unknown. */
export interface ModuleValue {
  file: string | null;
  /** Folder of its own package, when the import does not lead to the source. */
  packageDirectory?: string;
}

export type ModuleLookup = ReturnType<typeof createModuleLookup>;

/** The project's own packages by name: imports of them may need a build. */
function ownPackagesByName(
  db: CodemapDatabase,
  { packagesAround }: OwnPackages,
): Map<string, OwnPackage> {
  const packages = new Map<string, OwnPackage>();
  for (const { path } of db
    .query<{ path: string }>("SELECT path FROM files ORDER BY path")
    .all()) {
    for (const ownPackage of packagesAround(posix.dirname(path))) {
      packages.set(ownPackage.name, ownPackage);
    }
  }
  return packages;
}

export function createModuleLookup(db: CodemapDatabase, projectRoot: string) {
  const indexed = db.query("SELECT 1 FROM files WHERE path = ?");
  const ownPackages = createOwnPackages(projectRoot);
  let packages: Map<string, OwnPackage> | undefined;
  const ownPackageOf = (
    file: string,
    specifier: string,
    resolvedPath: string | null,
  ): OwnPackage | undefined => {
    packages ??= ownPackagesByName(db, ownPackages);
    const meant = ownPackages.packagesMeantBy(
      { file, specifier, resolvedPath },
      (path) => Boolean(indexed.get(path)),
    );
    return meant?.at(-1) ?? packages.get(packageNameOfSpecifier(specifier));
  };

  /** The source behind an own package, when its `exports` names just one. */
  const sourceOf = (ownPackage: OwnPackage, source: string): ModuleValue => {
    const { directory, exports } = ownPackage;
    const subpath = `.${source.slice(packageNameOfSpecifier(source).length)}`;
    const entry =
      typeof exports === "object" && exports !== null
        ? Reflect.get(exports, subpath)
        : undefined;
    const targets = new Set(
      exportedFiles(entry ?? (subpath === "." ? exports : null))
        .map((path) => posix.join(directory, path))
        .filter(
          (path) =>
            indexed.get(path) && !ownImportLacksSourceEdge(ownPackage, path),
        ),
    );
    const [target] = targets;
    return target !== undefined && targets.size === 1
      ? { file: target }
      : { file: null, packageDirectory: directory };
  };

  /** Folder of the named package a file belongs to. */
  const packageOf = (file: string): string | undefined =>
    ownPackages.packagesAround(posix.dirname(file))[0]?.directory;

  /**
   * The module behind a specifier, given the path it resolves to. A build or a
   * copy in `node_modules` stands for the source of our own package.
   */
  const follow = (
    from: string,
    source: string,
    path: string | null,
  ): ModuleValue | undefined => {
    const isRelative = /^\.\.?(\/|$)/.test(source);
    const ownPackage = isRelative
      ? undefined
      : ownPackageOf(from, source, path);
    if (path !== null && indexed.get(path)) {
      const directory = ownPackage?.directory;
      const isBuild =
        ownPackage !== undefined &&
        (directory === "." || path.startsWith(`${directory}/`)) &&
        ownImportLacksSourceEdge(ownPackage, path);
      return isBuild
        ? { file: path, packageDirectory: directory }
        : { file: path };
    }
    if (ownPackage) return sourceOf(ownPackage, source);
    if (path === null) {
      return /^(\.|#|~|\/|@\/)/.test(source) ? { file: null } : undefined;
    }
    return path.split("/").includes("node_modules")
      ? undefined
      : { file: null, packageDirectory: packageOf(path) };
  };

  const resolve = (
    from: string,
    source: string | undefined,
  ): ModuleValue | undefined =>
    source === undefined
      ? undefined
      : follow(
          from,
          source,
          resolveModuleSpecifier(join(projectRoot, from), source),
        );

  return { resolve, follow, packageOf };
}

/** Names under which some file exports a whole module, like `export * as core`. */
export function namespaceExportNames(db: CodemapDatabase): Set<string> {
  return new Set(
    db
      .query<{ name: string }>(
        `SELECT name FROM exports
         WHERE is_re_export = 1 AND re_export_imported_name IS NULL AND name != '*'
         UNION
         SELECT e.name FROM exports e
         JOIN import_specifiers s ON s.file_path = e.file_path AND s.kind = 'namespace'
           AND s.local_name = COALESCE(e.re_export_imported_name, e.name)
         WHERE e.is_re_export = 0`,
      )
      .all()
      .map((row) => row.name),
  );
}

interface Exposure {
  files: Set<string>;
  /** Whether a load of this module can lead to the definition. */
  leadsTo: (value: ModuleValue) => boolean;
}

/** Files that hand on something of the definition files, through any barrel. */
function filesThatExpose(
  db: CodemapDatabase,
  definitionFiles: ReadonlySet<string>,
  { packageOf }: ModuleLookup,
  moduleOf: (load: Load) => ModuleValue | undefined,
): Exposure {
  const packageKey = (directory: string) => `package:${directory}`;
  const barrels = new Map<string, string[]>();
  for (const load of db
    .query<Load>(
      `SELECT file_path, re_export_source AS source,
              re_export_resolved_path AS resolved_path FROM exports
       WHERE is_re_export = 1 AND re_export_source IS NOT NULL
       UNION
       SELECT e.file_path, i.source, i.resolved_path FROM exports e
       JOIN import_specifiers s ON s.file_path = e.file_path AND s.kind = 'namespace'
         AND s.local_name = COALESCE(e.re_export_imported_name, e.name)
       JOIN imports i ON i.id = s.import_id
       WHERE e.is_re_export = 0`,
    )
    .all()) {
    const { file, packageDirectory } = moduleOf(load) ?? {};
    const targets = [
      ...(file ? [file] : []),
      ...(packageDirectory === undefined ? [] : [packageKey(packageDirectory)]),
    ];
    for (const target of targets) {
      const files = barrels.get(target);
      if (files) files.push(load.file_path);
      else barrels.set(target, [load.file_path]);
    }
  }
  const files = new Set(definitionFiles);
  const packages = new Set<string>();
  for (const file of files) {
    const directory = packageOf(file);
    const targets = [file];
    if (directory !== undefined && !packages.has(directory)) {
      packages.add(directory);
      targets.push(packageKey(directory));
    }
    for (const target of targets) {
      for (const barrel of barrels.get(target) ?? []) files.add(barrel);
    }
  }
  return {
    files,
    leadsTo: ({ file, packageDirectory }) =>
      packageDirectory === undefined
        ? file === null || files.has(file)
        : packages.has(packageDirectory) || (file !== null && files.has(file)),
  };
}

interface Load {
  file_path: string;
  source: string;
  resolved_path: string | null;
}

/**
 * Files that can hold a module object with the old name in it, and whether they
 * load a module that is known to lead to the definition.
 */
export function moduleObjectFiles(
  db: CodemapDatabase,
  oldName: string,
  namespaceNames: ReadonlySet<string>,
  definitionFiles: ReadonlySet<string>,
  lookup: ModuleLookup,
): Map<string, boolean> {
  const moduleOf = ({ file_path, source, resolved_path }: Load) =>
    lookup.follow(file_path, source, resolved_path);
  const exposed = filesThatExpose(db, definitionFiles, lookup, moduleOf);
  const files = new Map<string, boolean>();
  const addLoads = (loads: Load[]) => {
    for (const load of loads) {
      if (files.get(load.file_path)) continue;
      const value = moduleOf(load);
      if (value && exposed.leadsTo(value)) {
        files.set(
          load.file_path,
          value.file !== null || value.packageDirectory !== undefined,
        );
      }
    }
  };
  const addFiles = (rows: { file_path: string }[]) => {
    for (const { file_path } of rows) {
      files.set(file_path, files.get(file_path) ?? false);
    }
  };

  addLoads(
    db
      .query<Load>(
        `SELECT i.file_path, i.source, i.resolved_path FROM imports i
         WHERE i.kind = 'require'
         UNION SELECT i.file_path, i.source, i.resolved_path
         FROM import_specifiers s JOIN imports i ON i.id = s.import_id
         WHERE s.kind = 'namespace'
         UNION SELECT file_path, source_text, resolved_path
         FROM dynamic_imports WHERE source_kind = 'literal'`,
      )
      .all(),
  );
  const importsOf = db.query<Load>(
    `SELECT i.file_path, i.source, i.resolved_path
     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
     WHERE s.imported_name = ?`,
  );
  // `import("./lib").core.fn` in a type: its first name is a reference that
  // belongs to another module.
  const importTypes = db.query<{ file_path: string }>(
    `SELECT DISTINCT file_path FROM "references"
     WHERE name = ? AND unindexed_scope_local_id IS NOT NULL`,
  );
  for (const name of namespaceNames) {
    addLoads(importsOf.all(name));
    addFiles(importTypes.all(name));
  }
  addFiles(importTypes.all(oldName));
  // The recipe follows an import only over links that the index resolved.
  const linked = filesThatExpose(
    db,
    definitionFiles,
    lookup,
    ({ resolved_path }) =>
      resolved_path === null ? undefined : { file: resolved_path },
  );
  addLoads(
    [
      ...importsOf.all(oldName),
      ...db
        .query<Load>(
          `SELECT file_path, re_export_source AS source,
                  re_export_resolved_path AS resolved_path
           FROM exports WHERE is_re_export = 1 AND re_export_imported_name = ?`,
        )
        .all(oldName),
    ].filter(
      ({ resolved_path }) =>
        resolved_path === null || !linked.files.has(resolved_path),
    ),
  );
  addFiles(
    db
      .query<{ file_path: string }>(
        `SELECT DISTINCT file_path FROM calls
         WHERE callee_name LIKE '%mock%' OR callee_name LIKE '%Actual'
         UNION
         SELECT s.file_path FROM symbols s
         JOIN scopes sc ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
         WHERE s.name = ? AND sc.kind = 'namespace'`,
      )
      .all(oldName),
  );
  return files;
}
