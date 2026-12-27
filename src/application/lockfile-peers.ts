import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { stripJsonCommentsAndTrailingCommas } from "../tsconfig";
import { isRecord } from "./package-manifests";

type PeersByPackage = ReadonlyMap<string, ReadonlySet<string>>;

const LOCKFILE_READERS: Record<string, (text: string) => PeersByPackage> = {
  "pnpm-lock.yaml": readPnpmLock,
  "package-lock.json": readNpmLock,
  "npm-shrinkwrap.json": readNpmLock,
  "bun.lock": readBunLock,
  "yarn.lock": readYamlEntries,
};
export const LOCKFILE_NAMES = Object.keys(LOCKFILE_READERS);

const OPEN_MERGE_CONFLICT = /^<{7} /m;

export function requiredPeersOf(manifest: Record<string, unknown>): string[] {
  const { peerDependencies, peerDependenciesMeta, optionalPeers } = manifest;
  if (!isRecord(peerDependencies)) return [];
  const settings = isRecord(peerDependenciesMeta) ? peerDependenciesMeta : {};
  return Object.keys(peerDependencies).filter((name) => {
    const setting = settings[name];
    const isOptional =
      (isRecord(setting) && setting.optional === true) ||
      (Array.isArray(optionalPeers) && optionalPeers.includes(name));
    return !isOptional;
  });
}

export function createLockfileReader() {
  const known = new Map<string, PeersByPackage | undefined>();

  function peersAt(folder: string): PeersByPackage | undefined {
    if (known.has(folder)) return known.get(folder);
    const parent = dirname(folder);
    const peers =
      readLockfileIn(folder) ??
      (parent === folder ? undefined : peersAt(parent));
    known.set(folder, peers);
    return peers;
  }

  return (folder: string, name: string): ReadonlySet<string> | undefined =>
    peersAt(folder)?.get(name);
}

function readLockfileIn(folder: string): PeersByPackage | undefined {
  for (const [name, read] of Object.entries(LOCKFILE_READERS)) {
    let text: string;
    try {
      text = readFileSync(join(folder, name), "utf8");
    } catch {
      // External: most folders have no lockfile, and one can vanish while Codemap reads.
      continue;
    }
    return OPEN_MERGE_CONFLICT.test(text)
      ? new Map()
      : read(text.replaceAll("\r\n", "\n"));
  }
  return undefined;
}

function readPnpmLock(text: string): PeersByPackage {
  // External: pnpm 12 can put a YAML document about itself before the project's.
  const sections = [...text.matchAll(/^packages:\n((?: .*\n|\n)*)/gm)];
  const packages = sections.map(([, section = ""]) => section).join("\n");
  return readYamlEntries(packages.replace(/^ {2}/gm, ""));
}

const YAML_ENTRY =
  /^["']?\/?(@?[^@\s"']+)@.*:(?: \{\})?\n((?: .*(?:\n|$)|\n(?= ))*)/gm;
const YAML_KEY = /^ {4}["']?([^"':\s]+)["']?:/gm;
const YAML_OPTIONAL_KEY =
  /^ {4}["']?([^"':\s]+)["']?:\n {6}optional: ["']?true/gm;

const YARN_LOCK_WITHOUT_PEERS = /^# yarn lockfile v1$/m;

function readYamlEntries(text: string): PeersByPackage {
  const found = new Map<string, Set<string>>();
  if (YARN_LOCK_WITHOUT_PEERS.test(text)) return found;
  for (const [, name = "", entry = ""] of text.matchAll(YAML_ENTRY)) {
    const optional = new Set(
      keysIn(entry, "peerDependenciesMeta", YAML_OPTIONAL_KEY),
    );
    const peers = keysIn(entry, "peerDependencies", YAML_KEY);
    addPeers(
      found,
      name,
      peers.filter((peer) => !optional.has(peer)),
    );
  }
  return found;
}

function keysIn(entry: string, field: string, key: RegExp): string[] {
  const block = new RegExp(`^  ${field}:\\n((?: {4}.*(?:\\n|$))*)`, "m");
  const fields = block.exec(entry)?.[1] ?? "";
  return [...fields.matchAll(key)].map(([, name = ""]) => name);
}

function readNpmLock(text: string): PeersByPackage {
  const found = new Map<string, Set<string>>();
  for (const [path, entry] of Object.entries(packagesIn(text))) {
    const [, name] =
      /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(path) ?? [];
    if (name === undefined || !isRecord(entry) || entry.link === true) continue;
    addPeers(found, name, requiredPeersOf(entry));
  }
  return found;
}

function readBunLock(text: string): PeersByPackage {
  const found = new Map<string, Set<string>>();
  for (const entry of Object.values(
    packagesIn(stripJsonCommentsAndTrailingCommas(text)),
  )) {
    if (!Array.isArray(entry)) continue;
    const [id, ...details] = entry as unknown[];
    const manifest = details.find(isRecord);
    if (typeof id !== "string" || manifest === undefined) continue;
    addPeers(found, id.replace(/(?<=.)@.*$/, ""), requiredPeersOf(manifest));
  }
  return found;
}

function packagesIn(json: string): Record<string, unknown> {
  try {
    const lock: unknown = JSON.parse(json);
    return isRecord(lock) && isRecord(lock.packages) ? lock.packages : {};
  } catch {
    // External: a merge conflict leaves a lockfile that isn't JSON.
    return {};
  }
}

function addPeers(
  found: Map<string, Set<string>>,
  name: string,
  peers: readonly string[],
): void {
  const known = found.get(name) ?? new Set();
  for (const peer of peers) known.add(peer);
  found.set(name, known);
}
