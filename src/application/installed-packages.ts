import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { DEPENDENCY_FIELDS } from "../own-packages";
import { createLockfileReader, requiredPeersOf } from "./lockfile-peers";
import { isRecord } from "./package-manifests";
import type { Manifest, ManifestReader } from "./package-manifests";

type JsonList = string;

export interface PackageFacts {
  commands: JsonList | null;
  required_peers: JsonList | null;
}
export type PackageReader = (declaredIn: string, name: string) => PackageFacts;

export function createPackageReader(
  db: CodemapDatabase,
  root: string,
  read: ManifestReader,
): PackageReader {
  const findInstalled = createInstalledReader();
  const peersInLockfile = createLockfileReader();
  const ownManifests = new Map(
    db
      .query<{ name: string; path: string }>(
        "SELECT package_name AS name, declared_in AS path FROM package_entries WHERE kind = 'package' AND package_name IS NOT NULL",
      )
      .all()
      .map(({ name, path }) => [name, path]),
  );

  function peersOfOwn(name: string): string[] | undefined {
    const path = ownManifests.get(name);
    const manifest = path === undefined ? undefined : read(path);
    return manifest && requiredPeersOf(manifest.fields);
  }

  return (declaredIn, name) => {
    const folder = join(root, dirname(declaredIn));
    const installed = findInstalled(folder, name);
    const peers =
      installed?.peers ?? peersOfOwn(name) ?? peersInLockfile(folder, name);
    const manifest = read(declaredIn);
    return {
      commands: installed ? toJsonList(installed.commands) : null,
      required_peers: peers
        ? toJsonList([...peers].filter((peer) => declares(manifest, peer)))
        : null,
    };
  };
}

function declares(manifest: Manifest | undefined, name: string): boolean {
  return DEPENDENCY_FIELDS.some((field) => {
    const declared = manifest?.fields[field];
    return isRecord(declared) && Object.hasOwn(declared, name);
  });
}

function toJsonList(names: readonly string[]): JsonList {
  return JSON.stringify([...names].sort());
}

interface InstalledPackage {
  commands: string[];
  peers: string[];
}

function createInstalledReader() {
  const installFolders = new Map<string, string[]>();
  const known = new Map<string, InstalledPackage | undefined>();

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

  return (folder: string, name: string): InstalledPackage | undefined => {
    for (const modules of installFoldersAbove(folder)) {
      const file = join(modules, name, "package.json");
      if (!known.has(file)) known.set(file, readInstalled(file, name));
      const installed = known.get(file);
      if (installed !== undefined) return installed;
    }
    return undefined;
  };
}

function readInstalled(
  file: string,
  name: string,
): InstalledPackage | undefined {
  if (!existsSync(file)) return undefined;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // External: an install that stops half-way can leave a broken file.
    return undefined;
  }
  if (!isRecord(manifest)) return { commands: [], peers: [] };
  const { bin } = manifest;
  const commands =
    typeof bin === "string"
      ? [posix.basename(name)]
      : Object.keys(isRecord(bin) ? bin : {});
  return { commands, peers: requiredPeersOf(manifest) };
}
