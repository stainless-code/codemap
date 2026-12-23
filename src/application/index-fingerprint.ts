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

/** Content hash of one file; `null` when it is missing or unreadable. */
function fileFingerprint(path: string | null): string | null {
  if (path === null) return null;
  try {
    return hashContent(readFileSync(path, "utf8"));
  } catch {
    // A missing or unreadable file can become available on the next run.
    return null;
  }
}

/** Project-relative POSIX path, or `null` when `path` is outside `root`. */
function projectRelativePath(root: string, path: string): string | null {
  const rel = relative(root, path);
  // `..shared/base.json` is a valid in-root name, unlike `..` / `../x`.
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  return rel === "" ? null : rel.split(sep).join("/");
}

/** Resolver inputs inside `node_modules` are dependency state, not project state. */
function isDependencyPath(path: string): boolean {
  // Config realpaths use the platform separator.
  return path.split(/[\\/]/).includes("node_modules");
}

/**
 * Key an input file by project-relative POSIX path, or by absolute path when it
 * lives outside the project root (a monorepo `extends` base such as
 * `../../tsconfig.base.json` is still a resolver input: the resolver reads it).
 */
function inputKey(root: string, absolutePath: string): string {
  return (
    projectRelativePath(root, absolutePath) ?? absolutePath.split(sep).join("/")
  );
}

/**
 * `package.json` fields the resolver actually reads, given the options in
 * `src/resolver.ts`:
 *
 * - `main` / `module` — `mainFields`.
 * - `types` / `typings` — `mainFields` of the lookup for declaration files.
 * - `exports` — `exportsFields`, matched against `conditionNames`.
 * - `imports` — `importsFields`, the `#` internal map.
 * - `name` — self-reference (`import "<name>/sub"` resolves through `exports`),
 *   and imports of the package from others in the project.
 * - `workspaces` — the packages that others can import by name.
 *
 * Deliberately not read: `browser` (needs `aliasFields`, which is unset) and
 * `type` (`moduleType` is off), so plugin or dependency metadata — a version
 * bump, `scripts` — never forces a rebuild. Neither do `dependencies`, except
 * where {@link npmCopiesOfOwnPackages} says so. A resolver option
 * change that starts reading a new field must add it here.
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

/**
 * Resolver-relevant slice of one `package.json`; raw content when unparsable.
 * A manifest that can be read joins `manifests`.
 */
function manifestFingerprint(
  path: string,
  folder = "",
  manifests: ProjectManifest[] = [],
): string | null {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    // A manifest that appears later changes the fingerprint then.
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
  /** Root-relative folder with `/`. */
  folder: string;
  fields: Record<string, unknown>;
}

/**
 * Own packages that a manifest declares in a version that only npm has. A
 * version or range counts only when that changes.
 */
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
 * Installed packages with the name of an own package that change where its
 * imports lead. When only links to the workspace member are installed, they
 * change nothing, because imports lead there without an install too.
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

/** The path behind links; a broken link stays as it is. */
function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Every `package.json` and `tsconfig.json` under the project root, minus `node_modules` and
 * `excludeDirNames`. Globbed fresh on every call: the resolver reads a manifest
 * whether or not Git tracks it, and only a walk sees one that appeared since
 * the last query. {@link readGitTree} finds the same set where Git can answer.
 *
 * The patterns are root-relative, so a root that itself lives under a
 * `node_modules` path still matches its own in-root manifests: the ignore
 * patterns only see path segments *below* the root. Every in-root manifest
 * counts, including one in a directory that holds no indexed file — a
 * directory import (`import "../tools"`) resolves through `tools/package.json`
 * `main` without `tools/` being indexed.
 */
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
    // A partially unreadable tree must not fail every query, but it must not
    // look like a project with no manifests either: the flag flips the
    // fingerprint so the next readable run rebuilds resolution.
    return { paths: [], readable: false };
  }
}

/**
 * `package.json` and `tsconfig.json` files above the project root, up to the
 * filesystem root.
 *
 * The resolver walks *up* from an importer and reads every manifest it passes:
 * an ancestor `imports` map (`#lib/*`), a parent package's self-reference
 * `name` / `exports`, a parent `main` / `module` for a directory import that
 * climbs out of the root. `oxc-resolver` exposes no file-dependency API, so
 * there is no way to ask which of those it actually read; the set here is a
 * conservative **superset**: an edit can force a rebuild the resolution did not
 * need, but no edit can leave `resolved_path` stale. `.git` decides nothing
 * about resolution, so the walk has no repository stop.
 *
 * The exact dependency rule: an ancestor whose path contains a `node_modules`
 * segment is skipped when the root itself sits outside `node_modules`
 * (dependency state, not project state; `codemap --full` stays the remedy after
 * it changes). When the root *is* under `node_modules`, nothing is skipped —
 * that root is being indexed as a project, so its surrounding tree is treated
 * as project state rather than guessed at.
 */
function discoverAncestorManifestPaths(root: string): string[] {
  const manifests: string[] = [];
  const rootIsDependency = isDependencyPath(root);
  // From the root's parent upwards; the root's own manifest is the glob's.
  for (let dir = dirname(root); ;) {
    if (dir !== root && (rootIsDependency || !isDependencyPath(dir))) {
      for (const name of ["package.json", "tsconfig.json"]) {
        const manifest = join(dir, name);
        if (existsSync(manifest)) manifests.push(manifest);
      }
    }
    const parent = dirname(dir);
    // At the filesystem root `dirname` returns itself: nothing above it.
    if (parent === dir) break;
    dir = parent;
  }
  return manifests;
}

/**
 * Every file the import resolver might read for this project: the configured
 * tsconfig (any path, such as `jsconfig.json`), or by default every
 * `tsconfig.json` in and above the project with the configs it references, and
 * the recursive `extends` chains — including bases outside the project root —
 * plus every `package.json` under the project root
 * and every ancestor `package.json` up to the filesystem root.
 *
 * Predicting exactly which manifest `oxc-resolver` reads is not possible from
 * the outside: a directory import follows a `main` target in a directory that
 * holds no indexed file, an `#imports` map or a self-reference `name` + `exports`
 * comes from the nearest manifest above the importer, and the walk does not stop
 * at `.git`. So the manifest set is a conservative **superset** of what the
 * resolver can read: a manifest nearer *and* further away is hashed, and an
 * occasional rebuild that the resolution did not need is accepted so that a
 * freshness check never certifies a stale index.
 *
 * Consequences of the superset, all deliberate:
 *
 * - an in-root manifest in a directory with no indexed file is hashed: a
 *   directory import can resolve through its `main` / `module`;
 * - an ancestor manifest shadowed by a nearer one is hashed too: proving it
 *   inert would mean re-implementing the resolver's scope walk;
 * - a manifest above the repository still counts (`node_modules` ancestors of a
 *   root outside `node_modules` are the one exception — see
 *   {@link discoverAncestorManifestPaths});
 * - a manifest inside the root's `node_modules` is not hashed: dependency
 *   state, where `codemap --full` remains the remedy. Only which copies of own
 *   packages are installed counts ({@link installedOwnPackages}).
 *
 * A `jsconfig.json` that the project config does not name is not an input.
 * A manifest is an input whether or not Git tracks it: a gitignored or
 * generated `package.json` still supplies `imports` / `exports` maps.
 * Discovery runs fresh on every call, with no cross-call cache: a manifest that
 * appeared since the last query must be seen by the next one.
 */
export function computeResolverInputFingerprint(
  config: ResolvedCodemapConfig,
  tree?: GitTree,
): string {
  const { root, tsconfigPath } = config;
  const files = new Map<string, string | null>();

  // In-root manifests keep their project-relative key; ancestors are keyed by
  // absolute path, which no in-root name can collide with. Presence and content
  // both enter the fingerprint, so creating or deleting a manifest counts.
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
  /** Caller's {@link computeResolverInputFingerprint} snapshot; recomputed when omitted. */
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
  // Compatibility itself is checked by schemaNeedsRebuild.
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
    // Rule packs are reconciled into `banned_import_rules` /
    // `banned_call_rules` on every pass. Only the generated artifacts under
    // `.codemap/` are gitignored — the config declaring `rules` is tracked
    // source, so a rules edit does reach the git diff. This hash is still the
    // signal that covers the rest of the world: an untracked state dir, a
    // config outside the work tree, an index written before rule packs
    // existed. Keeping it is what makes an auto-indexing query reconcile the
    // tables before it reads them.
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

/**
 * Fingerprint parts, in `meta.index_fingerprint` order. An index written before
 * `rules` joined the fingerprint carries three parts; its rule tables are
 * unverified, so a missing `rules` part reads as changed and costs one
 * incremental pass.
 */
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
