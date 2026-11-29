import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { getMeta, SCHEMA_VERSION, setMeta } from "../db";
import type { CodemapDatabase } from "../db";
import { globSync } from "../glob-sync";
import { hashContent } from "../hash";
import { resolveTsconfigChain } from "./resolution-coverage";

const META_INDEX_FINGERPRINT = "index_fingerprint";

interface IndexFingerprint {
  extraction: string;
  boundaries: string;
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
  const posix = rel.split(sep).join("/");
  return posix === "" ? null : posix;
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
 * - `exports` — `exportsFields`, matched against `conditionNames`.
 * - `imports` — `importsFields`, the `#` internal map.
 * - `name` — self-reference (`import "<name>/sub"` resolves through `exports`).
 *
 * Deliberately not read: `browser` (needs `aliasFields`, which is unset) and
 * `type` (`moduleType` is off), so plugin or dependency metadata — a version
 * bump, `scripts`, `dependencies` — never forces a rebuild. A resolver option
 * change that starts reading a new field must add it here.
 */
const MANIFEST_FIELDS = [
  "name",
  "main",
  "module",
  "exports",
  "imports",
] as const;

/** Resolver-relevant slice of one `package.json`; raw content when unparsable. */
function manifestFingerprint(path: string): string | null {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    // A manifest that appears later changes the fingerprint then.
    return null;
  }
  try {
    const manifest = JSON.parse(source) as Record<string, unknown>;
    return hashContent(
      JSON.stringify(MANIFEST_FIELDS.map((field) => manifest[field] ?? null)),
    );
  } catch {
    // Malformed JSON can become valid later: hash the bytes so any edit shows.
    return hashContent(source);
  }
}

/**
 * Project-relative directory of a glob match (POSIX separators, `""` at the
 * project root).
 */
function posixDirname(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
}

/**
 * Directories that hold at least one indexed file — the importer directories
 * whose `package.json` scope the resolver can read.
 *
 * Derived from the include globs on every call, not from the index: the
 * fingerprint must describe the tree as it is now, before a run has parsed
 * anything, and a file in a new directory has no row yet. `node_modules` and
 * `excludeDirNames` are pruned by the glob layer, so a dependency manifest and
 * a build-output manifest are never a scope here.
 */
function discoverImporterDirectories(config: ResolvedCodemapConfig): {
  directories: string[];
  readable: boolean;
} {
  const { root, include, excludeDirNames } = config;
  const ignore = [
    "**/node_modules/**",
    ...[...excludeDirNames].map((name) => `**/${name}/**`),
  ];
  try {
    const directories = new Set<string>();
    for (const path of globSync([...include], root, { ignore })) {
      directories.add(posixDirname(path));
    }
    return { directories: [...directories].sort(), readable: true };
  } catch {
    // A partially unreadable tree must not fail every query, but it must not
    // look like a project with no sources either: the flag flips the
    // fingerprint so the next readable run rebuilds resolution.
    return { directories: [], readable: false };
  }
}

/**
 * `package.json` inside a dependency tree is dependency state, not project
 * state: `codemap --full` stays the remedy after it changes. The project root's
 * own manifest is the exception — when the indexed root itself lives under
 * `node_modules`, its own files are still project files.
 */
function isScopeCandidate(directory: string, root: string): boolean {
  return directory === root || !isDependencyPath(directory);
}

/**
 * Nearest-enclosing `package.json` lookup for one fingerprint computation.
 *
 * `oxc-resolver` resolves an `imports` (`#x`) map, and a self-reference
 * (`name` + `exports`) match, against the nearest `package.json` at or above
 * the importing file's directory. Nothing else in the chain applies: a nearer
 * manifest shadows every ancestor, and the walk continues to the filesystem
 * root, `.git` or not.
 *
 * Results are memoised per visited directory, so sibling importers share one
 * walk and a deep tree costs one `stat` per directory. The memo is local to a
 * call: correctness beats a cross-call cache when a manifest appears, and the
 * caller's next query must see it.
 */
function createNearestManifestLookup(
  root: string,
): (directory: string) => string | null {
  const cache = new Map<string, string | null>();
  return (directory) => {
    const walk: string[] = [];
    let nearest: string | null = null;
    for (let dir = directory; ;) {
      const known = cache.get(dir);
      if (known !== undefined) {
        nearest = known;
        break;
      }
      walk.push(dir);
      if (isScopeCandidate(dir, root)) {
        const manifest = join(dir, "package.json");
        if (existsSync(manifest)) {
          nearest = manifest;
          break;
        }
      }
      const parent = dirname(dir);
      // At the filesystem root `dirname` returns itself: nothing above it.
      if (parent === dir) break;
      dir = parent;
    }
    // Every directory on the walk shares this answer: the nearest manifest
    // above a directory is the same as above its descendants.
    for (const visited of walk) cache.set(visited, nearest);
    return nearest;
  };
}

/**
 * Every file the import resolver reads for this project: the configured config
 * file (default `tsconfig.json`, or any explicitly configured path such as
 * `jsconfig.json`) and its recursive `extends` chain — including bases outside
 * the project root — plus the nearest `package.json` of every directory that
 * holds an indexed file.
 *
 * The manifest set is exactly the resolver's own scope set, not a guess about
 * which manifests look relevant. `oxc-resolver` reads `imports` (`#x`),
 * self-reference `name` + `exports`, and the `main` / `module` entry points of
 * the *nearest* `package.json` above the importing file and ignores nothing
 * above it, so:
 *
 * - a manifest above the checkout still applies (it is the nearest scope when
 *   no closer one exists) and is an input here for the same reason;
 * - an ancestor shadowed by a nearer manifest can never apply to the files
 *   beneath that nearer manifest, so editing it forces no rebuild;
 * - an in-root manifest that is nobody's nearest scope is equally inert, and
 *   is not hashed (it cannot reach any indexed file's resolution);
 * - a manifest inside `node_modules` is dependency state, not project state.
 *
 * The walk has no upper bound but the filesystem root — `.git` decides nothing
 * about resolution — so a manifest above the repository still counts.
 *
 * The resolver is constructed with that explicit config path, or with tsconfig
 * support off, and never discovers a config on its own: a sibling
 * `jsconfig.json` that the project config does not name is not an input.
 * A manifest is an input whether or not Git tracks it: a gitignored or
 * generated `package.json` still supplies `imports` / `exports` maps.
 * Dependencies under `node_modules` are not inputs either: `codemap --full`
 * remains the remedy after they change.
 */
export function computeResolverInputFingerprint(
  config: ResolvedCodemapConfig,
): string {
  const { root, tsconfigPath } = config;
  const files = new Map<string, string | null>();

  if (tsconfigPath !== null) {
    for (const inherited of resolveTsconfigChain(tsconfigPath)) {
      if (isDependencyPath(inherited)) continue;
      files.set(inputKey(root, inherited), fileFingerprint(inherited));
    }
  }

  const importerDirectories = discoverImporterDirectories(config);
  const nearestManifest = createNearestManifestLookup(root);
  /** Nearest scope of at least one importer, keyed like {@link inputKey}. */
  const manifests = new Map<string, string | null>();
  for (const directory of importerDirectories.directories) {
    const scope = nearestManifest(
      directory === "" ? root : join(root, directory),
    );
    if (scope === null) continue;
    const key = inputKey(root, scope);
    if (!manifests.has(key)) manifests.set(key, manifestFingerprint(scope));
  }
  const manifestEntries: (readonly [string, string | null])[] = [
    ...[...manifests].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ];
  // Importer directories below the root inherit the root's own scope at the
  // latest, so the root's walk answers "is there a manifest at all". Recording
  // that explicitly — instead of letting an empty set imply it — means a
  // manifest appearing anywhere above a project that had none changes the
  // fingerprint, and it stays out of the file count: a project with no manifest
  // anywhere above it must not rebuild on every new directory.
  if (nearestManifest(root) === null) {
    manifestEntries.push(["<no-nearest-manifest>", null]);
  }

  return hashContent(
    JSON.stringify([
      [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      manifestEntries,
      importerDirectories.readable,
    ]),
  );
}

export function computeIndexFingerprint(
  config: ResolvedCodemapConfig,
  head: string,
  /** Caller's {@link computeResolverInputFingerprint} snapshot; recomputed when omitted. */
  resolverInputs = computeResolverInputFingerprint(config),
): IndexFingerprint {
  const { root, include, excludeDirNames, tsconfigPath, fts5, synthesis } =
    config;
  // Compatibility itself is checked by schemaNeedsRebuild, including same-version DDL.
  return {
    extraction: hashContent(
      JSON.stringify([
        SCHEMA_VERSION,
        root,
        include,
        [...excludeDirNames].sort(),
        tsconfigPath,
        resolverInputs,
        fts5,
        synthesis.heuristicCalls,
      ]),
    ),
    boundaries: hashContent(JSON.stringify(config.boundaries)),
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
  if (parts?.length !== 3) return undefined;
  const [extraction, boundaries, churn] = parts;
  return { extraction, boundaries, churn };
}

export function persistIndexFingerprint(
  db: CodemapDatabase,
  { extraction, boundaries, churn }: IndexFingerprint,
): void {
  setMeta(
    db,
    META_INDEX_FINGERPRINT,
    [extraction, boundaries, churn].join(":"),
  );
}

export function invalidateIndexFingerprint(db: CodemapDatabase): void {
  db.run("DELETE FROM meta WHERE key = ?", [META_INDEX_FINGERPRINT]);
}
