import { readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

import type { CodemapDatabase } from "../db";
import { resolveModuleSpecifier } from "../resolver";
import type { SourceReader } from "./rename-source";

/** A module object: its indexed file, or null when it is ours but unknown. */
export interface ModuleValue {
  file: string | null;
  /** Folder of its own package, when the import does not lead to the source. */
  packageDirectory?: string;
}

export type ModuleLookup = ReturnType<typeof createModuleLookup>;

/** A project package: its root-relative directory (`"."` at the root). */
export interface OwnPackage {
  directory: string;
  exports: unknown;
}

/** The project's own packages: imports of them may not resolve without a build. */
export function ownPackages(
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

/**
 * The same own-package map from disk, for callers planning before any index
 * exists. Walks the tree (skipping `node_modules`/`.git`);
 * package.json files are strict JSON, so no JSONC handling is needed.
 */
export function ownPackagesOnDisk(
  projectRoot: string,
): Map<string, OwnPackage> {
  const packages = new Map<string, OwnPackage>();
  const stack: Array<{ abs: string; rel: string }> = [
    { abs: projectRoot, rel: "." },
  ];
  while (stack.length > 0) {
    const { abs, rel } = stack.pop() as { abs: string; rel: string };
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel === "." ? entry.name : `${rel}/${entry.name}`;
      if (entry.name === "package.json" && !entry.isDirectory()) {
        try {
          const manifest: unknown = JSON.parse(
            readFileSync(join(abs, entry.name), "utf8"),
          );
          if (
            typeof manifest === "object" &&
            manifest !== null &&
            typeof Reflect.get(manifest, "name") === "string"
          ) {
            packages.set(Reflect.get(manifest, "name") as string, {
              directory: rel,
              exports: Reflect.get(manifest, "exports"),
            });
          }
        } catch {
          // An unreadable manifest is not a package anyone can import.
        }
      } else if (
        entry.isDirectory() &&
        entry.name !== "node_modules" &&
        entry.name !== ".git"
      ) {
        stack.push({ abs: resolve(abs, entry.name), rel: childRel });
      }
    }
  }
  return packages;
}

/** First path segments that mark build output rather than source. */
const BUILD_OUTPUT_SEGMENTS: ReadonlySet<string> = new Set([
  "dist",
  "build",
  "out",
]);

/**
 * `true` when `subpath` (`"."`, `"./v4"`, …) is a real entry of the package:
 * named by `exports` (exact, pattern, or top-level conditions), or the
 * package root of a `main`-only package. A specifier naming no entry is a
 * broken import, not a build-output gap.
 */
function ownPackageHasEntry(pkg: OwnPackage, subpath: string): boolean {
  const exp = pkg.exports;
  if (exp === undefined || exp === null) return subpath === ".";
  if (typeof exp === "string" || Array.isArray(exp)) return subpath === ".";
  if (typeof exp !== "object") return false;
  const record = exp as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.some((key) => key.startsWith("."))) return subpath === ".";
  if (subpath in record) return true;
  return keys.some((pattern) => {
    const star = pattern.indexOf("*");
    if (star === -1) return false;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    return subpath.startsWith(prefix) && subpath.endsWith(suffix);
  });
}

/**
 * `true` when an import of an own package does not reach its source: it is
 * unresolved (while naming a real entry), resolves outside the package (a
 * `node_modules` copy or link), or resolves to build output (`dist/…`)
 * instead of source.
 */
export function ownImportLacksSourceEdge(
  pkg: OwnPackage,
  specifier: string,
  resolvedPath: string | null,
): boolean {
  if (resolvedPath === null) {
    const name = packageNameOfSpecifier(specifier);
    return ownPackageHasEntry(pkg, `.${specifier.slice(name.length)}`);
  }
  const rel =
    pkg.directory === "."
      ? resolvedPath
      : resolvedPath.startsWith(`${pkg.directory}/`)
        ? resolvedPath.slice(pkg.directory.length + 1)
        : null;
  if (rel === null) return true;
  if (rel === "node_modules" || rel.startsWith("node_modules/")) return true;
  return BUILD_OUTPUT_SEGMENTS.has(rel.split("/")[0] ?? "");
}

/** Package name a bare specifier belongs to: `@scope/name` or one segment. */
export function packageNameOfSpecifier(specifier: string): string {
  return specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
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
  let directories: Set<string> | undefined;
  const ownPackageOf = (source: string): OwnPackage | undefined => {
    packages ??= ownPackages(db, reader);
    return packages.get(packageNameOfSpecifier(source));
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
            indexed.get(path) &&
            !ownImportLacksSourceEdge(ownPackage, source, path),
        ),
    );
    const [target] = targets;
    return target !== undefined && targets.size === 1
      ? { file: target }
      : { file: null, packageDirectory: directory };
  };

  /** Folder of the named package a file belongs to. */
  const packageOf = (file: string): string | undefined => {
    packages ??= ownPackages(db, reader);
    directories ??= new Set(
      [...packages.values()].map(({ directory }) => directory),
    );
    for (let at = posix.dirname(file); ; at = posix.dirname(at)) {
      if (directories.has(at)) return at;
      if (at === "." || at === "/") return undefined;
    }
  };

  /**
   * The module behind a specifier, given the path it resolves to. A build or a
   * copy in `node_modules` stands for the source of our own package.
   */
  const follow = (
    source: string,
    path: string | null,
  ): ModuleValue | undefined => {
    const isRelative = /^\.\.?(\/|$)/.test(source);
    const ownPackage = isRelative ? undefined : ownPackageOf(source);
    if (path !== null && indexed.get(path)) {
      const directory = ownPackage?.directory;
      const isBuild =
        ownPackage !== undefined &&
        (directory === "." || path.startsWith(`${directory}/`)) &&
        ownImportLacksSourceEdge(ownPackage, source, path);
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
      : follow(source, resolveModuleSpecifier(join(projectRoot, from), source));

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
    const { file, packageDirectory } = moduleOf(load) ?? {};
    const targets = [
      ...(file ? [file] : []),
      ...(packageDirectory === undefined ? [] : [packageKey(packageDirectory)]),
    ];
    for (const target of targets) {
      const files = barrels.get(target);
      if (files) files.push(file_path);
      else barrels.set(target, [file_path]);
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
  const moduleOf = ({ source, resolved_path }: Omit<Load, "file_path">) =>
    lookup.follow(source, resolved_path);
  const exposed = filesThatExpose(db, definitionFiles, lookup, moduleOf);
  const files = new Map<string, boolean>();
  const addLoads = (loads: Load[]) => {
    for (const { file_path, ...load } of loads) {
      if (files.get(file_path)) continue;
      const value = moduleOf(load);
      if (value && exposed.leadsTo(value)) {
        files.set(
          file_path,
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
