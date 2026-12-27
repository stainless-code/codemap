import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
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
import { applyPathRemaps } from "../path-containment";
import { isPathExcluded } from "../runtime";
import { createTsconfigReader } from "../tsconfig";
import { MANIFEST_NAME } from "./git-tree";
import type { GitTree } from "./git-tree";
import type { CommitArchive, IndexContext } from "./index-engine";
import { LOCKFILE_NAMES } from "./lockfile-peers";
import { fileState } from "./outer-files";
import { findTrackedExceptions } from "./tracked-exceptions";

const META_INDEX_FINGERPRINT = "index_fingerprint";
const META_TSCONFIG_FILES = "tsconfig_files";
const META_TRACKED_MANIFESTS = "tracked_manifests";

export const RESOLVER_FILE_NAMES: ReadonlySet<string> = new Set([
  "package.json",
  "tsconfig.json",
  "pnpm-workspace.yaml",
]);

export interface ResolverInputs {
  fingerprint: string;
  installed: string;
  tsconfigFiles: string[];
  trackedManifests: string[];
}

export type GitListing = Pick<GitTree, "manifests"> & {
  files: Iterable<string>;
};

export interface IndexFingerprint {
  extraction: string;
  boundaries: string;
  rules: string;
  entryFiles: string;
  installed: string;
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
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  return rel === "" ? null : rel.split(sep).join("/");
}

function pathInProject(path: string, archive?: CommitArchive): string {
  return archive
    ? applyPathRemaps(path, [
        { from: archive.archiveTop, to: archive.repositoryTop },
      ])
    : path;
}

function pathInArchive(path: string, archive?: CommitArchive): string {
  return archive
    ? applyPathRemaps(path, [
        { from: archive.repositoryTop, to: archive.archiveTop },
      ])
    : path;
}

function isDependencyPath(path: string): boolean {
  return path.split(/[\\/]/).includes("node_modules");
}

function inputKey(root: string, absolutePath: string): string {
  return (
    projectRelativePath(root, absolutePath) ?? absolutePath.split(sep).join("/")
  );
}

/** A resolver option change that starts reading a new field must add it here. */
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

function installedOwnPackages(
  root: string,
  manifests: readonly ProjectManifest[],
  workspaces: ReadonlySet<string>,
  fromNpm: ReadonlySet<string>,
  installFolders: readonly InstallFolder[],
  keyOf: (path: string) => string,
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
  for (const { folder, path: modules, entries } of installFolders) {
    const installed = new Set(entries);
    for (const [scope, names] of scopes) {
      if (scope !== "" && !installed.has(scope)) continue;
      const packages =
        scope === "" ? installed : new Set(entriesOf(join(modules, scope)));
      for (const name of names) {
        if (!packages.has(basename(name))) continue;
        const path = realPathOf(join(modules, name));
        const target = keyOf(path);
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

interface InstallFolder {
  folder: string;
  path: string;
  state: string;
  entries: string[];
}

function findInstallFolders(
  root: string,
  folders: readonly string[],
): InstallFolder[] {
  return folders.flatMap((folder) => {
    const path = resolve(root, folder, "node_modules");
    const state = fileState(path);
    return state === undefined
      ? []
      : [{ folder, path, state, entries: entriesOf(path) }];
  });
}

function installedFingerprint(
  folders: readonly InstallFolder[],
  lockfiles: readonly string[],
): string {
  const states = folders.map(({ path, state, entries }) => [
    path,
    state,
    ...entries
      .filter((entry) => entry.startsWith("@"))
      .map((scope) => fileState(join(path, scope))),
  ]);
  return hashContent(
    JSON.stringify([states, lockfiles.map((path) => [path, fileState(path)])]),
  );
}

function lockfilesIn(folder: string): string[] {
  return LOCKFILE_NAMES.map((name) => folder + sep + name).filter(existsSync);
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

function discoverManifestPaths(
  config: ResolvedCodemapConfig,
  gitFiles: Iterable<string>,
  archive?: CommitArchive,
): {
  paths: string[];
  readable: boolean;
} {
  const { root, excludeDirNames, excludeTrackedDirNames } = config;
  const excluded = archive ? excludeTrackedDirNames : excludeDirNames;
  const ignore = [
    "**/node_modules/**",
    ...[...excluded].map((name) => `**/${name}/**`),
  ];
  try {
    const exceptions = findTrackedExceptions(config, gitFiles).filter((path) =>
      MANIFEST_NAME.test(basename(path)),
    );
    return {
      paths: [
        ...globSync(["**/{package,tsconfig}.json"], root, { ignore }),
        ...exceptions,
      ],
      readable: true,
    };
  } catch (error) {
    if (error instanceof PackageLoadError) throw error;
    return { paths: [], readable: false };
  }
}

/**
 * External: oxc-resolver exposes no file-dependency API, so there is no way to
 * ask which manifests it actually read. The set here is a superset: an edit can
 * force a rebuild the resolution did not need, but no edit can leave
 * `resolved_path` stale.
 */
export function ancestorManifestPaths(root: string): string[] {
  return ancestorFolders(root).flatMap((folder) => [
    join(folder, "package.json"),
    join(folder, "tsconfig.json"),
  ]);
}

function ancestorFolders(root: string): string[] {
  const parent = dirname(root);
  return parent === root ? [] : [parent, ...ancestorFolders(parent)];
}

export function readResolverInputs(
  config: ResolvedCodemapConfig,
  git?: GitListing,
  archive?: CommitArchive,
): ResolverInputs {
  const { root, tsconfigPath } = config;
  const projectRoot = pathInProject(root, archive);
  const keyOf = (path: string): string =>
    inputKey(projectRoot, pathInProject(path, archive));
  const files = new Map<string, string | null>();

  const manifests = git?.manifests
    ? { paths: git.manifests, readable: true }
    : discoverManifestPaths(config, git?.files ?? [], archive);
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
  const ownFolders = [...new Set([".", ...parsed.map(({ folder }) => folder)])];
  const installFolders = findInstallFolders(root, ownFolders);
  const npmCopies = npmCopiesOfOwnPackages(parsed);
  const installed = installedOwnPackages(
    root,
    parsed,
    workspaces,
    new Set(npmCopies.map(({ name }) => name)),
    installFolders,
    keyOf,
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
  for (const manifest of ancestorManifestPaths(projectRoot)) {
    const path = pathInArchive(manifest, archive);
    if (!existsSync(path)) continue;
    if (basename(manifest) === "tsconfig.json") {
      tsconfigs.push(path);
      continue;
    }
    files.set(manifest.split(sep).join("/"), manifestFingerprint(path));
  }

  const tsconfigFiles: string[] = [];
  if (tsconfigPath !== null) {
    const configs =
      tsconfigPath === NEAREST_TSCONFIG ? tsconfigs : [tsconfigPath];
    for (const input of createTsconfigReader(tsconfigPath).inputsOf(configs)) {
      if (isDependencyPath(input)) continue;
      const key = keyOf(input);
      tsconfigFiles.push(key);
      files.set(key, fileFingerprint(input));
    }
  }

  const fingerprint = hashContent(
    JSON.stringify([
      [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      manifests.readable,
    ]),
  );
  return {
    fingerprint,
    installed: installedFingerprint(
      [...installFolders, ...findInstallFolders(root, ancestorFolders(root))],
      [
        ...ownFolders.map((folder) => join(root, folder)),
        ...ancestorFolders(root),
      ].flatMap(lockfilesIn),
    ),
    tsconfigFiles: tsconfigFiles.sort(),
    trackedManifests: manifests.paths.filter((path) =>
      isPathExcluded(path, config.excludeDirNames),
    ),
  };
}

export function computeIndexFingerprint(
  config: ResolvedCodemapConfig,
  head: string,
  {
    fingerprint,
    installed,
  }: Pick<ResolverInputs, "fingerprint" | "installed"> = readResolverInputs(
    config,
  ),
  archive?: CommitArchive,
): IndexFingerprint {
  const {
    root,
    include,
    excludeDirNames,
    excludeTrackedDirNames,
    skipBundledFiles,
    tsconfigPath,
    fts5,
  } = config;
  return {
    extraction: hashContent(
      JSON.stringify([
        SCHEMA_VERSION,
        pathInProject(root, archive),
        include,
        [...excludeDirNames].sort(),
        [...excludeTrackedDirNames].sort(),
        skipBundledFiles,
        tsconfigPath && pathInProject(tsconfigPath, archive),
        fingerprint,
        fts5,
      ]),
    ),
    boundaries: hashContent(JSON.stringify(config.boundaries)),
    rules: hashContent(JSON.stringify(config.rules)),
    entryFiles: hashContent(JSON.stringify(config.entryFiles)),
    installed,
    churn: hashContent(
      JSON.stringify([
        config.churn.halfLifeDays,
        config.churn.since,
        config.churn.lines,
        config.churn.file,
        fileFingerprint(config.churn.file),
        head,
      ]),
    ),
  };
}

export function readIndexInputs(
  { config, archive }: Pick<IndexContext, "config" | "archive">,
  head: string,
  git?: GitListing,
): { resolverInputs: ResolverInputs; fingerprint: IndexFingerprint } {
  const resolverInputs = readResolverInputs(config, git, archive);
  return {
    resolverInputs,
    fingerprint: computeIndexFingerprint(config, head, resolverInputs, archive),
  };
}

export function readIndexFingerprint(
  db: CodemapDatabase,
): IndexFingerprint | undefined {
  const parts = getMeta(db, META_INDEX_FINGERPRINT)?.split(":");
  if (parts?.length !== 6) return undefined;
  const [extraction, boundaries, rules, entryFiles, installed, churn] = parts;
  return { extraction, boundaries, rules, entryFiles, installed, churn };
}

export function persistIndexFingerprint(
  db: CodemapDatabase,
  fingerprint: IndexFingerprint,
): void {
  const { extraction, boundaries, rules, entryFiles, installed, churn } =
    fingerprint;
  setMeta(
    db,
    META_INDEX_FINGERPRINT,
    [extraction, boundaries, rules, entryFiles, installed, churn].join(":"),
  );
}

export function persistResolverFiles(
  db: CodemapDatabase,
  { tsconfigFiles, trackedManifests }: ResolverInputs,
): void {
  setMeta(db, META_TSCONFIG_FILES, JSON.stringify(tsconfigFiles));
  setMeta(db, META_TRACKED_MANIFESTS, JSON.stringify(trackedManifests));
}

export function readTrackedManifests(db: CodemapDatabase): string[] {
  return JSON.parse(getMeta(db, META_TRACKED_MANIFESTS) ?? "[]") as string[];
}

export function readTsconfigFiles(db: CodemapDatabase): string[] {
  return JSON.parse(getMeta(db, META_TSCONFIG_FILES) ?? "[]") as string[];
}
