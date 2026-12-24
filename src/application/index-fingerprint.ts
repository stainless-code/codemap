import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  sep,
} from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { NEAREST_TSCONFIG } from "../constants";
import { getMeta, SCHEMA_VERSION, setMeta } from "../db";
import type { CodemapDatabase } from "../db";
import { globSync } from "../glob-sync";
import { discoverWorkspaceRoots, readPnpmPatterns } from "../group-by";
import { hashContent } from "../hash";
import { PackageLoadError } from "../lazy-packages";
import {
  declaredDependencies,
  isInFolder,
  linksOwnPackage,
} from "../own-packages";
import { createTsconfigReader } from "../tsconfig";
import type { GitTree } from "./git-tree";

const META_INDEX_FINGERPRINT = "index_fingerprint";

export interface IndexFingerprint {
  extraction: string;
  boundaries: string;
  rules: string;
  churn: string;
}

function fileFingerprint(path: string | null): string | null {
  if (path === null) return null;
  try {
    return hashContent(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function projectRelativePath(root: string, path: string): string | null {
  const rel = relative(root, path);
  // `..shared/base.json` is a valid in-root name, unlike `..` / `../x`.
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  return rel === "" ? null : rel.split(sep).join("/");
}

function isDependencyPath(path: string): boolean {
  return path.split(/[\\/]/).includes("node_modules");
}

function inputKey(root: string, absolutePath: string): string {
  return (
    projectRelativePath(root, absolutePath) ?? absolutePath.split(sep).join("/")
  );
}

/**
 * `package.json` fields the resolver actually reads, given the options in
 * `src/resolver.ts`. A resolver option change that starts reading a new field
 * must add it here.
 */
const MANIFEST_FIELDS = [
  "name",
  "main",
  "module",
  "types",
  "typings",
  "exports",
  "imports",
  "workspaces",
] as const;

function manifestFingerprint(
  path: string,
  folder = "",
  manifests: ProjectManifest[] = [],
): string | null {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const manifest = JSON.parse(source) as Record<string, unknown>;
    if (manifest !== null && typeof manifest === "object") {
      manifests.push({ folder, fields: manifest });
    }
    return hashContent(
      JSON.stringify(MANIFEST_FIELDS.map((field) => manifest[field] ?? null)),
    );
  } catch {
    // Malformed JSON can become valid later: hash the bytes so any edit shows.
    return hashContent(source);
  }
}

interface ProjectManifest {
  folder: string;
  fields: Record<string, unknown>;
}

function npmCopiesOfOwnPackages(
  manifests: readonly ProjectManifest[],
): { folder: string; name: string }[] {
  const versions = new Map<unknown, unknown[]>();
  for (const { fields } of manifests) {
    versions.set(fields.name, [
      ...(versions.get(fields.name) ?? []),
      fields.version,
    ]);
  }
  return manifests.flatMap(({ folder, fields }) =>
    Object.entries(declaredDependencies(fields))
      .filter(([name, range]) =>
        versions.get(name)?.some((version) => !linksOwnPackage(range, version)),
      )
      .map(([name]) => ({ folder, name })),
  );
}

/**
 * When only links to the workspace member are installed, they change nothing,
 * because imports lead there without an install too.
 */
function installedOwnPackages(
  root: string,
  manifests: readonly ProjectManifest[],
  workspaces: ReadonlySet<string>,
  fromNpm: ReadonlySet<string>,
): string[] {
  if (workspaces.size === 0) return [];
  let members: Map<string, string> | undefined;
  // Finding the members can take a walk, for nothing before an install.
  const workspaceOf = (member: string): string | undefined => {
    if (members === undefined) {
      members = new Map();
      for (const workspace of workspaces) {
        for (const folder of discoverWorkspaceRoots(join(root, workspace))) {
          members.set(posix.join(workspace, folder), workspace);
        }
      }
    }
    return members.get(member);
  };
  const owners = new Map<string, string[]>();
  for (const { folder, fields } of manifests) {
    if (typeof fields.name !== "string" || fields.name === "") continue;
    owners.set(fields.name, [...(owners.get(fields.name) ?? []), folder]);
  }
  const scopes = new Map<string, string[]>();
  for (const name of owners.keys()) {
    const scope = name.startsWith("@") ? name.split("/")[0]! : "";
    scopes.set(scope, [...(scopes.get(scope) ?? []), name]);
  }
  const found: { name: string; key: string }[] = [];
  const elsewhere = new Set<string>();
  const realRoot = realPathOf(root);
  for (const folder of new Set([".", ...manifests.map((m) => m.folder)])) {
    const modules = join(root, folder, "node_modules");
    const installed = new Set(entriesOf(modules));
    if (installed.size === 0) continue;
    for (const [scope, names] of scopes) {
      if (scope !== "" && !installed.has(scope)) continue;
      const packages =
        scope === "" ? installed : new Set(entriesOf(join(modules, scope)));
      for (const name of names) {
        if (!packages.has(basename(name))) continue;
        const path = realPathOf(join(modules, name));
        const target = inputKey(realRoot, path);
        const [owner = "", ...others] = owners.get(name)!;
        const workspace = workspaceOf(owner);
        const isLinkToMember =
          others.length === 0 &&
          !fromNpm.has(name) &&
          target === owner &&
          workspace !== undefined &&
          isInFolder(workspace, folder);
        if (!isLinkToMember) elsewhere.add(name);
        const manifest = isLinkToMember
          ? null
          : fileFingerprint(join(path, "package.json"));
        found.push({ name, key: JSON.stringify([folder, target, manifest]) });
      }
    }
  }
  return found
    .filter(({ name }) => elsewhere.has(name))
    .map(({ name, key }) => `${name} ${key}`);
}

function entriesOf(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function discoverManifestPaths(config: ResolvedCodemapConfig): {
  paths: string[];
  readable: boolean;
} {
  const { root, excludeDirNames } = config;
  const ignore = [
    "**/node_modules/**",
    ...[...excludeDirNames].map((name) => `**/${name}/**`),
  ];
  try {
    return {
      paths: globSync(["**/{package,tsconfig}.json"], root, { ignore }),
      readable: true,
    };
  } catch (error) {
    if (error instanceof PackageLoadError) throw error;
    // A partially unreadable tree must not look like a project with no
    // manifests: the flag flips the fingerprint.
    return { paths: [], readable: false };
  }
}

/**
 * External: oxc-resolver exposes no file-dependency API, so there is no way to
 * ask which manifests it actually read. The set here is a superset: an edit can
 * force a rebuild the resolution did not need, but no edit can leave
 * `resolved_path` stale.
 */
function discoverAncestorManifestPaths(root: string): string[] {
  const manifests: string[] = [];
  const rootIsDependency = isDependencyPath(root);
  for (let dir = dirname(root); ;) {
    if (dir !== root && (rootIsDependency || !isDependencyPath(dir))) {
      for (const name of ["package.json", "tsconfig.json"]) {
        const manifest = join(dir, name);
        if (existsSync(manifest)) manifests.push(manifest);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return manifests;
}

export function computeResolverInputFingerprint(
  config: ResolvedCodemapConfig,
  tree?: GitTree,
): string {
  const { root, tsconfigPath } = config;
  const files = new Map<string, string | null>();

  const manifests = tree?.manifests
    ? { paths: tree.manifests, readable: true }
    : discoverManifestPaths(config);
  // A walk leaves out links, but the resolver follows a linked root config.
  const tsconfigs = [join(root, "tsconfig.json")];
  const parsed: ProjectManifest[] = [];
  for (const manifest of manifests.paths) {
    if (basename(manifest) === "tsconfig.json") {
      tsconfigs.push(join(root, manifest));
      continue;
    }
    const fingerprint = manifestFingerprint(
      join(root, manifest),
      dirname(manifest).split(sep).join("/"),
      parsed,
    );
    // A walk can name a file that nobody can read; Git's snapshot can't.
    if (fingerprint !== null) {
      files.set(manifest.split(sep).join("/"), fingerprint);
    }
  }
  const workspaces = new Set(
    parsed.flatMap(({ folder, fields }) => (fields.workspaces ? folder : [])),
  );
  for (const path of new Set([".", ...manifests.paths.map(dirname)])) {
    const patterns = readPnpmPatterns(join(root, path));
    if (patterns.length === 0) continue;
    const folder = path.split(sep).join("/");
    workspaces.add(folder);
    files.set(
      `${folder}/pnpm-workspace.yaml`,
      hashContent(JSON.stringify(patterns)),
    );
  }
  const npmCopies = npmCopiesOfOwnPackages(parsed);
  const installed = installedOwnPackages(
    root,
    parsed,
    workspaces,
    new Set(npmCopies.map(({ name }) => name)),
  );
  for (const [key, value] of [
    [
      "npm copies of own packages",
      npmCopies.map((copy) => JSON.stringify(copy)),
    ],
    ["installed own packages", installed],
  ] as const) {
    files.set(key, hashContent(JSON.stringify([...value].sort())));
  }
  for (const manifest of discoverAncestorManifestPaths(root)) {
    if (basename(manifest) === "tsconfig.json") {
      tsconfigs.push(manifest);
      continue;
    }
    files.set(manifest.split(sep).join("/"), manifestFingerprint(manifest));
  }

  if (tsconfigPath !== null) {
    const configs =
      tsconfigPath === NEAREST_TSCONFIG ? tsconfigs : [tsconfigPath];
    for (const input of createTsconfigReader(tsconfigPath).inputsOf(configs)) {
      if (isDependencyPath(input)) continue;
      files.set(inputKey(root, input), fileFingerprint(input));
    }
  }

  return hashContent(
    JSON.stringify([
      [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      manifests.readable,
    ]),
  );
}

export function computeIndexFingerprint(
  config: ResolvedCodemapConfig,
  head: string,
  resolverInputs = computeResolverInputFingerprint(config),
): IndexFingerprint {
  const {
    root,
    include,
    excludeDirNames,
    skipBundledFiles,
    tsconfigPath,
    fts5,
    synthesis,
  } = config;
  return {
    extraction: hashContent(
      JSON.stringify([
        SCHEMA_VERSION,
        root,
        include,
        [...excludeDirNames].sort(),
        skipBundledFiles,
        tsconfigPath,
        resolverInputs,
        fts5,
        synthesis.heuristicCalls,
      ]),
    ),
    boundaries: hashContent(JSON.stringify(config.boundaries)),
    // Rule packs are reconciled into `banned_import_rules` / `banned_call_rules`
    // on every pass. Keeping it is what makes an auto-indexing query reconcile
    // the tables before it reads them.
    rules: hashContent(JSON.stringify(config.rules)),
    churn: hashContent(
      JSON.stringify([
        config.churn.halfLifeDays,
        config.churn.since,
        config.churn.file,
        fileFingerprint(config.churn.file),
        head,
      ]),
    ),
  };
}

export function readIndexFingerprint(
  db: CodemapDatabase,
): IndexFingerprint | undefined {
  const parts = getMeta(db, META_INDEX_FINGERPRINT)?.split(":");
  if (parts?.length !== 3 && parts?.length !== 4) return undefined;
  if (parts.length === 3) {
    const [extraction, boundaries, churn] = parts;
    return { extraction, boundaries, rules: "", churn };
  }
  const [extraction, boundaries, rules, churn] = parts;
  return { extraction, boundaries, rules, churn };
}

export function persistIndexFingerprint(
  db: CodemapDatabase,
  { extraction, boundaries, rules, churn }: IndexFingerprint,
): void {
  setMeta(
    db,
    META_INDEX_FINGERPRINT,
    [extraction, boundaries, rules, churn].join(":"),
  );
}
