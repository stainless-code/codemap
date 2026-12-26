import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { indexedFileLookup, insertPackageMentions } from "../db";
import type { CodemapDatabase, PackageMention } from "../db";
import { DEPENDENCY_FIELDS } from "../own-packages";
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
import type { FirstLineByName, SoughtNames } from "./package-mentions";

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

  db.transaction(() => {
    for (const path of filesMoved
      ? [...indexed].filter(isManifest)
      : changedManifests) {
      db.run("DELETE FROM package_entries WHERE declared_in = ?", [path]);
      const manifest = read(path);
      if (manifest) insertPackageEntries(db, manifest, indexed);
    }

    const namesBefore = readNames(db);
    const commandsOf = createCommandReader(root);
    for (const path of changedManifests) {
      db.run("DELETE FROM declared_packages WHERE declared_in = ?", [path]);
      const manifest = indexed.has(path) ? read(path) : undefined;
      if (manifest) insertDeclaredPackages(db, manifest, commandsOf);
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

export function refreshInstalledCommands(
  db: CodemapDatabase,
  root: string,
): void {
  const namesBefore = readNames(db);
  const commandsOf = createCommandReader(root);
  const rows = db
    .query<{ declared_in: string; package: string; commands: string | null }>(
      "SELECT DISTINCT declared_in, package, commands FROM declared_packages",
    )
    .all();
  db.transaction(() => {
    for (const row of rows) {
      const commands = commandsOf(row.declared_in, row.package);
      if (commands === row.commands) continue;
      db.run(
        "UPDATE declared_packages SET commands = ? WHERE declared_in = ? AND package = ?",
        [commands, row.declared_in, row.package],
      );
    }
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
      createManifestReader(root),
    );
  })();
}

type NamesByPackage = ReadonlyMap<string, ReadonlySet<string>>;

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
  const namesOf = new Map<string, Set<string>>();
  for (const row of rows) {
    let names = namesOf.get(row.package);
    if (names === undefined) {
      names = new Set([row.package, row.imported_as]);
      if (row.short_name !== null) names.add(row.short_name);
      namesOf.set(row.package, names);
    }
    for (const command of JSON.parse(row.commands ?? "[]") as string[]) {
      names.add(command);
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
      old?.size !== names.size || [...names].some((word) => !old.has(word))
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
  const packagesOf = new Map<string, string[]>();
  for (const [name, names] of namesByPackage) {
    for (const word of names) {
      const packages = packagesOf.get(word);
      if (packages) packages.push(name);
      else packagesOf.set(word, [name]);
    }
  }
  const sought = new Set(packagesOf.keys());
  for (const path of configs) {
    const mentions = new Map<string, PackageMention>();
    for (const [word, line] of namesIn(root, path, read, sought)) {
      for (const name of packagesOf.get(word)!) {
        if (!mentions.has(name)) {
          mentions.set(name, { package: name, line, word });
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
): FirstLineByName {
  if (isManifest(path)) {
    const manifest = read(path);
    return manifest ? namesInManifest(manifest, sought) : new Map();
  }
  let text: string;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch {
    // External: an editor or Git can delete the file after it was indexed.
    return new Map();
  }
  return namesInConfigFile(path, text, sought);
}

function insertDeclaredPackages(
  db: CodemapDatabase,
  { path, fields }: Manifest,
  commandsOf: CommandReader,
): void {
  for (const kind of DEPENDENCY_FIELDS) {
    const declared = fields[kind];
    if (!isRecord(declared)) continue;
    for (const [name, version] of Object.entries(declared)) {
      if (typeof version !== "string") continue;
      db.run(
        "INSERT INTO declared_packages (declared_in, package, kind, version, imported_as, short_name, commands) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          path,
          name,
          kind,
          withoutCredentials(version),
          importedName(name),
          shortNameOf(name),
          commandsOf(path, name),
        ],
      );
    }
  }
}

/** `git+https://user:token@host/x?token=y#main` becomes `git+https://host/x#main`. */
function withoutCredentials(version: string): string {
  return version.replace(/(?<=:\/\/)[^/]*@/, "").replace(/\?[^#]*/, "");
}

type JsonList = string;
type CommandReader = (manifest: string, name: string) => JsonList | null;

function createCommandReader(root: string): CommandReader {
  const installFolders = new Map<string, string[]>();
  const known = new Map<string, string | null>();

  function installFoldersAbove(folder: string): string[] {
    let folders = installFolders.get(folder);
    if (folders === undefined) {
      const own = join(folder, "node_modules");
      const parent = dirname(folder);
      folders = [
        ...(existsSync(own) ? [own] : []),
        ...(parent === folder ? [] : installFoldersAbove(parent)),
      ];
      installFolders.set(folder, folders);
    }
    return folders;
  }

  return (manifest, name) => {
    for (const folder of installFoldersAbove(join(root, dirname(manifest)))) {
      const file = join(folder, name, "package.json");
      let commands = known.get(file);
      if (commands === undefined) {
        commands = readCommands(file, name);
        known.set(file, commands);
      }
      if (commands !== null) return commands;
    }
    return null;
  };
}

function readCommands(file: string, name: string): string | null {
  if (!existsSync(file)) return null;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const bin = isRecord(manifest) ? manifest.bin : undefined;
  const commands =
    typeof bin === "string"
      ? [posix.basename(name)]
      : Object.keys(isRecord(bin) ? bin : {});
  return JSON.stringify(commands.sort());
}
