import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { indexedFileLookup } from "../db";
import type { CodemapDatabase } from "../db";
import { DEPENDENCY_FIELDS } from "../own-packages";
import {
  importedName,
  isConfigFile,
  shortNameOf,
  wordsInConfigFile,
  wordsInManifest,
} from "./config-words";
import type { FirstLineByWord } from "./config-words";
import { insertPackageEntries } from "./package-entries";
import {
  createManifestReader,
  isManifest,
  isRecord,
} from "./package-manifests";
import type { Manifest, ManifestReader } from "./package-manifests";

export function persistPackages(
  db: CodemapDatabase,
  root: string,
  clearedPaths: readonly string[],
  filesMoved: boolean,
): void {
  const read = createManifestReader(root);
  const insertWords = (configs: readonly string[]): void => {
    for (const path of configs) {
      for (const [word, line] of readWords(root, path, read)) {
        db.run(
          "INSERT INTO config_words (file_path, word, line_number) VALUES (?, ?, ?)",
          [path, word, line],
        );
      }
    }
  };
  const changedManifests = clearedPaths.filter(isManifest);
  if (!filesMoved && changedManifests.length === 0) {
    const { has } = indexedFileLookup(db);
    insertWords(clearedPaths.filter((path) => isConfigFile(path, has)));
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
  const isConfig = (path: string): boolean =>
    isConfigFile(path, (file) => indexed.has(file));

  db.transaction(() => {
    for (const path of filesMoved
      ? [...indexed].filter(isManifest)
      : changedManifests) {
      db.run("DELETE FROM package_entries WHERE declared_in = ?", [path]);
      const manifest = read(path);
      if (manifest) insertPackageEntries(db, manifest, indexed);
    }

    const commandsOf = createCommandReader(root);
    for (const path of changedManifests) {
      const manifest = indexed.has(path) ? read(path) : undefined;
      if (manifest) insertDeclaredPackages(db, manifest, commandsOf);
    }

    if (haveManifestsMoved) db.run("DELETE FROM config_words");
    insertWords(
      haveManifestsMoved
        ? [...indexed].filter(isConfig)
        : clearedPaths.filter((path) => indexed.has(path) && isConfig(path)),
    );
  })();
}

export function refreshInstalledCommands(
  db: CodemapDatabase,
  root: string,
): void {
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
  })();
}

function readPaths(db: CodemapDatabase, sql: string): Set<string> {
  const rows = db.query<{ path: string }>(sql).all();
  return new Set(rows.map(({ path }) => path));
}

function readWords(
  root: string,
  path: string,
  read: ManifestReader,
): FirstLineByWord {
  if (isManifest(path)) {
    const manifest = read(path);
    return manifest ? wordsInManifest(manifest) : new Map();
  }
  let text: string;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch {
    // External: an editor or Git can delete the file after it was indexed.
    return new Map();
  }
  return wordsInConfigFile(path, text);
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
          version,
          importedName(name),
          shortNameOf(name),
          commandsOf(path, name),
        ],
      );
    }
  }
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
