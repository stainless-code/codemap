import { join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { resolveModuleSpecifier } from "../resolver";
import type { SourceReader } from "./rename-source";

/** A module object: its indexed file, or null when it is ours but unresolved. */
export interface ModuleValue {
  file: string | null;
  /** Folder of the own package it belongs to, when only the package is known. */
  packageDirectory?: string;
}

export type ModuleLookup = ReturnType<typeof createModuleLookup>;

interface OwnPackage {
  directory: string;
  exports: unknown;
}

/** The project's own packages: imports of them may not resolve without a build. */
function ownPackages(
  db: CodemapDatabase,
  reader: SourceReader,
): Map<string, OwnPackage> {
  const packages = new Map<string, OwnPackage>();
  for (const { path } of db
    .query<{ path: string }>(
      "SELECT path FROM files WHERE path = 'package.json' OR path LIKE '%/package.json'",
    )
    .all()) {
    try {
      const manifest: unknown = JSON.parse(reader.textOf(path) ?? "");
      if (typeof manifest !== "object" || manifest === null) continue;
      const name = Reflect.get(manifest, "name");
      if (typeof name !== "string") continue;
      packages.set(name, {
        directory: posix.dirname(path),
        exports: Reflect.get(manifest, "exports"),
      });
    } catch {
      continue;
    }
  }
  return packages;
}

/** Every file an entry of a package's `exports` names, for any condition. */
function exportedFiles(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  return typeof entry === "object" && entry !== null
    ? Object.values(entry).flatMap(exportedFiles)
    : [];
}

export function createModuleLookup(
  db: CodemapDatabase,
  projectRoot: string,
  reader: SourceReader,
) {
  const indexed = db.query("SELECT 1 FROM files WHERE path = ?");
  let packages: Map<string, OwnPackage> | undefined;

  /** A module of the project whose specifier the resolver can't follow. */
  const unresolved = (source: string): ModuleValue | undefined => {
    if (/^(\.|#|~|\/|@\/)/.test(source)) return { file: null };
    const name = source.split("/", source.startsWith("@") ? 2 : 1).join("/");
    packages ??= ownPackages(db, reader);
    const ownPackage = packages.get(name);
    if (!ownPackage) return undefined;
    const { directory, exports } = ownPackage;
    const subpath = `.${source.slice(name.length)}`;
    const entry =
      typeof exports === "object" && exports !== null
        ? Reflect.get(exports, subpath)
        : undefined;
    const targets = new Set(
      exportedFiles(entry ?? (subpath === "." ? exports : null))
        .map((path) => posix.join(directory, path))
        .filter((path) => indexed.get(path)),
    );
    const [target] = targets;
    return target !== undefined && targets.size === 1
      ? { file: target }
      : { file: null, packageDirectory: directory };
  };

  /** Folder of the named package a file belongs to. */
  const packageOf = (file: string): string | undefined => {
    packages ??= ownPackages(db, reader);
    const directories = new Set(
      [...packages.values()].map(({ directory }) => directory),
    );
    for (let at = posix.dirname(file); ; at = posix.dirname(at)) {
      if (directories.has(at)) return at;
      if (at === "." || at === "/") return undefined;
    }
  };

  const resolve = (
    from: string,
    source: string | undefined,
  ): ModuleValue | undefined => {
    if (source === undefined) return undefined;
    const file = resolveModuleSpecifier(join(projectRoot, from), source);
    if (file !== null && indexed.get(file)) return { file };
    return file?.includes("node_modules/") ? undefined : unresolved(source);
  };

  return { resolve, unresolved, packageOf };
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
  moduleOf: (load: Omit<Load, "file_path">) => ModuleValue | undefined,
): Exposure {
  const packageKey = (directory: string) => `package:${directory}`;
  const barrels = new Map<string, string[]>();
  for (const { file_path, ...load } of db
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
    const value = moduleOf(load);
    const target =
      value?.file ??
      (value?.packageDirectory === undefined
        ? undefined
        : packageKey(value.packageDirectory));
    if (target === undefined) continue;
    const files = barrels.get(target);
    if (files) files.push(file_path);
    else barrels.set(target, [file_path]);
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
      file === null
        ? packageDirectory === undefined || packages.has(packageDirectory)
        : files.has(file),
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
  const moduleOf = ({ source, resolved_path }: Omit<Load, "file_path">) =>
    resolved_path === null
      ? lookup.unresolved(source)
      : { file: resolved_path };
  const exposed = filesThatExpose(db, definitionFiles, lookup, moduleOf);
  const files = new Map<string, boolean>();
  const addLoads = (loads: Load[]) => {
    for (const { file_path, ...load } of loads) {
      if (files.get(file_path)) continue;
      const value = moduleOf(load);
      if (value && exposed.leadsTo(value)) {
        files.set(file_path, value.file !== null);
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
