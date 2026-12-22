import { posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { matchesDefaultTestSuffix } from "../glob-match";
import {
  createPackagesAround,
  exportedFiles,
  isInFolder,
  ownImportLacksSourceEdge,
  packageNameOfSpecifier,
} from "./own-packages";
import type { OwnPackage } from "./own-packages";

/** An import by package name and the project file it resolves to, if any. */
export interface NamedImport {
  file: string;
  specifier: string;
  resolvedPath: string | null;
}

/** The imports between the project's files. */
export interface ImportGraph {
  /** Every file that imports one of `targets`, once per target. */
  importersOf(
    targets: readonly string[],
  ): Iterable<{ importer: string; target: string }>;
  /** Every import of a package by its name, subpaths included. */
  importsOfPackage(name: string): Iterable<NamedImport>;
  isProjectFile(path: string): boolean;
  hasTestSuite(file: string): boolean;
}

/** Files with an import that can't be followed, and what it can depend on. */
interface Dependents {
  /** Folders and files. */
  sources: readonly string[];
  /** The unfollowed import per file, as `specifier (file)`. */
  importers: Map<string, string>;
}

/**
 * Finds the files that depend on a whole own package, because their import of
 * it can't be followed to its source. Returns the same groups for every file of
 * a package, so that a walk can visit each group once.
 */
export function createPackageDependents(
  root: string,
  { importsOfPackage, isProjectFile }: ImportGraph,
) {
  const packagesAround = createPackagesAround(root);
  const known = new Map<string, Dependents[]>();
  const innermost = (folder: string) => packagesAround(folder)[0]?.directory;

  function isFollowed(
    ownPackage: OwnPackage,
    resolvedPath: string | null,
  ): boolean {
    if (resolvedPath === null || !isProjectFile(resolvedPath)) return false;
    if (!ownImportLacksSourceEdge(ownPackage, resolvedPath)) return true;
    // Another folder of the project can hold a package with the same name.
    const namesakes = packagesAround(posix.dirname(resolvedPath)).filter(
      ({ name }) => name === ownPackage.name,
    );
    return (
      namesakes.length > 0 &&
      namesakes.every((other) => !ownImportLacksSourceEdge(other, resolvedPath))
    );
  }

  /**
   * What an import can depend on, as far as the manifest says it for certain:
   * the source files of an entry without a build, the folder of the source that
   * a subpath names next to its build, and else the whole package. Packages
   * inside that one count only if the entry leads there.
   */
  function sourcesOf(ownPackage: OwnPackage, specifier: string): string[] {
    const { name, directory } = ownPackage;
    const subpath = `.${specifier.slice(name.length)}`;
    const targets = entryTargets(ownPackage, subpath)
      .map((target) => posix.join(directory, target))
      .filter((path) => !/\.d\.[cm]?ts$/.test(path));
    // A JavaScript file can be a wrapper around the build.
    const sources = targets.filter(
      (path) =>
        /\.[cm]?tsx?$/.test(path) &&
        isProjectFile(path) &&
        !ownImportLacksSourceEdge(ownPackage, path),
    );
    if (sources.length > 0) {
      if (sources.length === targets.length) return sources;
      if (subpath !== ".") return sources.map((path) => posix.dirname(path));
    }
    return [directory, ...targets.map((path) => innermost(path) ?? directory)];
  }

  function dependentsOf(ownPackage: OwnPackage): Dependents[] {
    const cached = known.get(ownPackage.directory);
    if (cached !== undefined) return cached;
    const groups = new Map<string, Dependents>();
    const sourcesBySpecifier = new Map<string, string[]>();
    for (const { file, specifier, resolvedPath } of importsOfPackage(
      ownPackage.name,
    )) {
      if (isFollowed(ownPackage, resolvedPath)) continue;
      let sources = sourcesBySpecifier.get(specifier);
      if (sources === undefined) {
        sources = [...new Set(sourcesOf(ownPackage, specifier))].sort();
        sourcesBySpecifier.set(specifier, sources);
      }
      const key = sources.join("\0");
      let group = groups.get(key);
      if (group === undefined) {
        group = { sources, importers: new Map() };
        groups.set(key, group);
      }
      addSmallest(group.importers, file, `${specifier} (${file})`);
    }
    const all = [...groups.values()];
    known.set(ownPackage.directory, all);
    return all;
  }

  return (file: string): Dependents[] => {
    // Nothing that a package offers to others comes from its tests.
    if (matchesDefaultTestSuffix(file)) return [];
    const packages = packagesAround(posix.dirname(file));
    return packages
      .flatMap(dependentsOf)
      .filter(({ sources }) =>
        sources.some(
          (source) =>
            isInFolder(source, file) &&
            innermost(source) === packages[0]?.directory,
        ),
      );
  };
}

/** How a walk got to a file. */
export interface ReachedFile {
  depth: number;
  /**
   * The last import on the way that can't be followed, as `specifier (file)`.
   * Absent when every import was followed.
   */
  unfollowedImport: string | undefined;
}

/**
 * Every file within `maxDepth` hops that depends on a changed file: over
 * imports, and over whole packages where an import can't be followed.
 */
export function walkWithPackages(
  { importersOf }: ImportGraph,
  packageDependents: ReturnType<typeof createPackageDependents>,
  changedPaths: readonly string[],
  maxDepth: number,
  goneImporters: ReadonlyMap<string, readonly string[]>,
): Map<string, ReachedFile> {
  const seen = new Map<string, ReachedFile>();
  const visited = new Set<Dependents>();
  let next = new Map<string, string | undefined>();
  const reach = (file: string, unfollowedImport: string | undefined): void => {
    if (seen.has(file)) return;
    const known = next.get(file);
    if (
      !next.has(file) ||
      (known !== undefined &&
        (unfollowedImport === undefined || unfollowedImport < known))
    ) {
      next.set(file, unfollowedImport);
    }
  };
  for (const path of changedPaths) reach(path, undefined);
  for (let depth = 0; next.size > 0; depth++) {
    const frontier = [...next.keys()];
    for (const [file, unfollowedImport] of next) {
      seen.set(file, { depth, unfollowedImport });
    }
    if (depth === maxDepth) break;
    next = new Map();
    for (const { importer, target } of importersOf(frontier)) {
      reach(importer, seen.get(target)?.unfollowedImport);
    }
    for (const file of frontier) {
      for (const importer of goneImporters.get(file) ?? []) {
        reach(importer, seen.get(file)?.unfollowedImport);
      }
      for (const group of packageDependents(file)) {
        if (visited.has(group)) continue;
        visited.add(group);
        for (const [importer, reason] of group.importers) {
          reach(importer, reason);
        }
      }
    }
  }
  return seen;
}

/** Keeps one reason per file, whatever order the imports come in. */
function addSmallest(
  reasons: Map<string, string>,
  file: string,
  reason: string,
): void {
  const known = reasons.get(file);
  if (known === undefined || reason < known) reasons.set(file, reason);
}

/** The files that a manifest names for a subpath (`"."`, `"./v4"`). */
function entryTargets(
  { exports, main, module }: OwnPackage,
  subpath: string,
): string[] {
  if (exports === undefined || exports === null) {
    return subpath === "." ? exportedFiles([main, module]) : [subpath];
  }
  const keys = typeof exports === "object" ? Object.keys(exports) : [];
  if (!keys.some((key) => key.startsWith("."))) {
    return subpath === "." ? exportedFiles(exports) : [];
  }
  const entries = exports as Record<string, unknown>;
  if (subpath in entries) return exportedFiles(entries[subpath]);
  let longest = "";
  let targets: string[] = [];
  for (const key of keys) {
    const [prefix = "", suffix] = key.split("*");
    if (
      suffix === undefined ||
      prefix.length <= longest.length ||
      subpath.length < prefix.length + suffix.length ||
      !subpath.startsWith(prefix) ||
      !subpath.endsWith(suffix)
    ) {
      continue;
    }
    longest = prefix;
    const rest = subpath.slice(prefix.length, subpath.length - suffix.length);
    targets = exportedFiles(entries[key]).map((target) =>
      target.replaceAll("*", rest),
    );
  }
  return targets;
}

/** The graph of a full index. */
export function indexedGraph(db: CodemapDatabase): ImportGraph {
  let byPackage: Map<string, NamedImport[]> | undefined;
  const indexed = db.query("SELECT 1 FROM files WHERE path = ?");
  const suites = db.query("SELECT 1 FROM test_suites WHERE file_path = ?");
  const edges = db.query<{ importer: string; target: string }>(
    `SELECT from_path AS importer, to_path AS target FROM dependencies
     WHERE to_path = ?`,
  );
  return {
    importersOf: (targets) => targets.flatMap((target) => edges.all(target)),
    importsOfPackage: (name) =>
      (byPackage ??= groupByPackage(indexedImports(db))).get(name) ?? [],
    isProjectFile: (path) => Boolean(indexed.get(path)),
    hasTestSuite: (file) => Boolean(suites.get(file)),
  };
}

function indexedImports(db: CodemapDatabase): NamedImport[] {
  return db
    .query<NamedImport>(
      `SELECT file_path AS file, source AS specifier, resolved_path AS resolvedPath
       FROM imports
       UNION ALL
       SELECT file_path, re_export_source, re_export_resolved_path
       FROM exports WHERE re_export_source IS NOT NULL
       UNION ALL
       SELECT file_path, source_text, resolved_path
       FROM dynamic_imports
       WHERE source_kind = 'literal' AND source_text IS NOT NULL`,
    )
    .all();
}

export function groupByPackage<T extends { specifier: string }>(
  imports: Iterable<T>,
): Map<string, T[]> {
  const byPackage = new Map<string, T[]>();
  for (const entry of imports) {
    if (entry.specifier.startsWith(".")) continue;
    const name = packageNameOfSpecifier(entry.specifier);
    const group = byPackage.get(name);
    if (group) group.push(entry);
    else byPackage.set(name, [entry]);
  }
  return byPackage;
}
