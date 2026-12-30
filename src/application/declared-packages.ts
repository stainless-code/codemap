import { readFileSync } from "node:fs";
import { join } from "node:path";

import { indexedFileLookup, insertPackageMentions } from "../db";
import type { CodemapDatabase, PackageMention } from "../db";
import { DEPENDENCY_FIELDS } from "../own-packages";
import { createPackageReader } from "./installed-packages";
import type { PackageReader } from "./installed-packages";
import { insertPackageEntries } from "./package-entries";
import {
  createManifestReader,
  isManifest,
  isRecord,
} from "./package-manifests";
import type { Manifest, ManifestReader } from "./package-manifests";
import {
  importedName,
  isConfigFile,
  namesInConfigFile,
  namesInManifest,
  shortNameOf,
} from "./package-mentions";
import type { FoundNames, SoughtNames } from "./package-mentions";

export function persistPackages(
  db: CodemapDatabase,
  root: string,
  clearedPaths: readonly string[],
  filesMoved: boolean,
): void {
  const read = createManifestReader(root);
  const changedManifests = clearedPaths.filter(isManifest);
  if (!filesMoved && changedManifests.length === 0) {
    const { has } = indexedFileLookup(db);
    const configs = clearedPaths.filter((path) => isConfigFile(path, has));
    if (configs.length > 0) {
      insertMentions(db, root, configs, readNames(db), read);
    }
    return;
  }

  const indexed = readPaths(db, "SELECT path FROM files");
  const known = readPaths(
    db,
    "SELECT declared_in AS path FROM package_entries WHERE kind = 'package'",
  );
  const haveManifestsMoved = changedManifests.some(
    (path) => !known.has(path) || !indexed.has(path),
  );

  const ownNamesBefore = readOwnNames(db, changedManifests);
  db.transaction(() => {
    for (const path of filesMoved
      ? [...indexed].filter(isManifest)
      : changedManifests) {
      db.run("DELETE FROM package_entries WHERE declared_in = ?", [path]);
      const manifest = read(path);
      if (manifest) insertPackageEntries(db, manifest, indexed);
    }

    const namesBefore = readNames(db);
    const factsOf = createPackageReader(db, root, read);
    refreshPackageFacts(
      db,
      factsOf,
      haveManifestsMoved
        ? undefined
        : [...ownNamesBefore, ...readOwnNames(db, changedManifests)],
    );
    for (const path of changedManifests) {
      db.run("DELETE FROM declared_packages WHERE declared_in = ?", [path]);
      const manifest = indexed.has(path) ? read(path) : undefined;
      if (manifest) insertDeclaredPackages(db, manifest, factsOf);
    }

    const names = readNames(db);
    const isConfig = (path: string): boolean =>
      indexed.has(path) && isConfigFile(path, (file) => indexed.has(file));
    if (
      haveManifestsMoved ||
      haveDeclaredPackagesOtherNames(namesBefore, names)
    ) {
      db.run("DELETE FROM package_mentions");
      insertMentions(db, root, [...indexed].filter(isConfig), names, read);
      return;
    }
    db.run(
      "DELETE FROM package_mentions WHERE package NOT IN (SELECT package FROM declared_packages)",
    );
    insertMentions(db, root, clearedPaths.filter(isConfig), names, read);
  })();
}

export function refreshInstalledPackages(
  db: CodemapDatabase,
  root: string,
): void {
  const namesBefore = readNames(db);
  const read = createManifestReader(root);
  db.transaction(() => {
    refreshPackageFacts(db, createPackageReader(db, root, read));
    const names = readNames(db);
    if (!haveDeclaredPackagesOtherNames(namesBefore, names)) return;
    const indexed = readPaths(db, "SELECT path FROM files");
    const isIndexed = (path: string): boolean => indexed.has(path);
    db.run("DELETE FROM package_mentions");
    insertMentions(
      db,
      root,
      [...indexed].filter((path) => isConfigFile(path, isIndexed)),
      names,
      read,
    );
  })();
}

function readOwnNames(
  db: CodemapDatabase,
  manifests: readonly string[],
): string[] {
  return db
    .query<{ name: string }>(
      `SELECT package_name AS name FROM package_entries
       WHERE kind = 'package' AND package_name IS NOT NULL
         AND declared_in IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(manifests))
    .map(({ name }) => name);
}

function refreshPackageFacts(
  db: CodemapDatabase,
  factsOf: PackageReader,
  onlyNames?: readonly string[],
): void {
  const rows = db
    .query<{
      declared_in: string;
      package: string;
      commands: string | null;
      required_peers: string | null;
    }>(
      `SELECT DISTINCT declared_in, package, commands, required_peers
       FROM declared_packages
       ${onlyNames === undefined ? "" : "WHERE package IN (SELECT value FROM json_each(?))"}`,
    )
    .all(...(onlyNames === undefined ? [] : [JSON.stringify(onlyNames)]));
  for (const row of rows) {
    const { commands, required_peers } = factsOf(row.declared_in, row.package);
    if (commands === row.commands && required_peers === row.required_peers) {
      continue;
    }
    db.run(
      "UPDATE declared_packages SET commands = ?, required_peers = ? WHERE declared_in = ? AND package = ?",
      [commands, required_peers, row.declared_in, row.package],
    );
  }
}

type CanBeRun = boolean;
type NamesByPackage = ReadonlyMap<string, ReadonlyMap<string, CanBeRun>>;

function readNames(db: CodemapDatabase): NamesByPackage {
  const rows = db
    .query<{
      package: string;
      imported_as: string;
      short_name: string | null;
      commands: string | null;
    }>(
      "SELECT package, imported_as, short_name, commands FROM declared_packages",
    )
    .all();
  const namesOf = new Map<string, Map<string, CanBeRun>>();
  for (const row of rows) {
    let names = namesOf.get(row.package);
    if (names === undefined) {
      names = new Map([
        [row.imported_as, false],
        [row.package, false],
      ]);
      if (row.short_name !== null) names.set(row.short_name, false);
      namesOf.set(row.package, names);
    }
    const canBeRunByItsName = row.commands !== "[]";
    if (canBeRunByItsName) names.set(row.package, true);
    for (const command of JSON.parse(row.commands ?? "[]") as string[]) {
      names.set(command, true);
    }
  }
  return namesOf;
}

function haveDeclaredPackagesOtherNames(
  before: NamesByPackage,
  now: NamesByPackage,
): boolean {
  return [...now].some(([name, names]) => {
    const old = before.get(name);
    return (
      old?.size !== names.size ||
      [...names].some(([word, canBeRun]) => old.get(word) !== canBeRun)
    );
  });
}

function insertMentions(
  db: CodemapDatabase,
  root: string,
  configs: readonly string[],
  namesByPackage: NamesByPackage,
  read: ManifestReader,
): void {
  const packagesOf = new Map<string, { name: string; canBeRun: CanBeRun }[]>();
  for (const [name, names] of namesByPackage) {
    for (const [word, canBeRun] of names) {
      const packages = packagesOf.get(word);
      if (packages) packages.push({ name, canBeRun });
      else packagesOf.set(word, [{ name, canBeRun }]);
    }
  }
  const sought = new Set(packagesOf.keys());
  for (const path of configs) {
    const mentions = new Map<string, PackageMention>();
    for (const [word, { line, stands }] of namesIn(root, path, read, sought)) {
      for (const { name, canBeRun } of packagesOf.get(word)!) {
        const isPossible =
          stands === "in other text" ||
          (stands === "as a command" && !canBeRun);
        const known = mentions.get(name);
        if (known === undefined || (known.isPossible && !isPossible)) {
          mentions.set(name, { package: name, line, word, isPossible });
        }
      }
    }
    insertPackageMentions(db, path, [...mentions.values()]);
  }
}

function readPaths(db: CodemapDatabase, sql: string): Set<string> {
  const rows = db.query<{ path: string }>(sql).all();
  return new Set(rows.map(({ path }) => path));
}

function namesIn(
  root: string,
  path: string,
  read: ManifestReader,
  sought: SoughtNames,
): FoundNames {
  if (isManifest(path)) {
    const manifest = read(path);
    return manifest ? namesInManifest(manifest, sought) : new Map();
  }
  const text = readIndexedText(root, path);
  return text === undefined ? new Map() : namesInConfigFile(path, text, sought);
}

export function readIndexedText(
  root: string,
  path: string,
): string | undefined {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    // External: an editor or Git can delete the file after it was indexed.
    return undefined;
  }
}

function insertDeclaredPackages(
  db: CodemapDatabase,
  { path, fields }: Manifest,
  factsOf: PackageReader,
): void {
  for (const kind of DEPENDENCY_FIELDS) {
    const declared = fields[kind];
    if (!isRecord(declared)) continue;
    for (const [name, version] of Object.entries(declared)) {
      if (typeof version !== "string") continue;
      const { commands, required_peers } = factsOf(path, name);
      db.run(
        "INSERT INTO declared_packages (declared_in, package, kind, version, imported_as, short_name, commands, required_peers) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          path,
          name,
          kind,
          withoutUrlDetails(version),
          importedName(name),
          shortNameOf(name),
          commands,
          required_peers,
        ],
      );
    }
  }
}

/** `git+https://user:token@host/x#main` becomes `git+https://host`. */
function withoutUrlDetails(version: string): string {
  return version.replace(/(?<=:\/\/)(?:[^/]*@)?([\w.-]*).*/s, "$1");
}
