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
 * Every `package.json` under the project root, minus `node_modules` and
 * `excludeDirNames`. Globbed fresh on every call: the resolver reads a manifest
 * whether or not Git tracks it, and only a walk sees one that appeared since
 * the last query.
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
      paths: globSync(["**/package.json"], root, { ignore }),
      readable: true,
    };
  } catch {
    // A partially unreadable tree must not fail every query, but it must not
    // look like a project with no manifests either: the flag flips the
    // fingerprint so the next readable run rebuilds resolution.
    return { paths: [], readable: false };
  }
}

/**
 * `package.json` manifests above the project root, up to the checkout root.
 *
 * Discovery globs below the root only, but the resolver walks *up* from each
 * importer and reads every manifest it passes: an ancestor `imports` map
 * (`#lib/*`), a parent package's self-reference `name` / `exports`, and its
 * `main` / `module` entry points all change what a specifier resolves to. In a
 * monorepo the mapping can belong to a package above the indexed root, so an
 * edit there changes `resolved_path` while an in-root-only fingerprint stays
 * equal.
 *
 * The walk climbs from the root and stops at the first directory that contains
 * `.git` — the repository root, whose own manifest still counts — or at the
 * filesystem root, whichever comes first. Anything above the checkout belongs
 * to another project (a `$HOME` or `/package.json` this one does not own), so
 * it is not an input; `codemap --full` stays the remedy there. `.git` is a file
 * in a worktree, so presence is the test, not directory-ness.
 */
function discoverAncestorManifestPaths(
  config: ResolvedCodemapConfig,
): string[] {
  const { root } = config;
  const manifests: string[] = [];
  let dir = root;
  for (;;) {
    // The root's own manifest is already in the in-root glob.
    if (dir !== root) {
      const manifest = join(dir, "package.json");
      if (existsSync(manifest)) manifests.push(manifest);
    }
    if (existsSync(join(dir, ".git"))) break;
    const parent = dirname(dir);
    // At the filesystem root `dirname` returns itself: nothing above it.
    if (parent === dir) break;
    dir = parent;
  }
  return manifests;
}

/**
 * Every file the import resolver reads from the project: the configured config
 * file (default `tsconfig.json`, or any explicitly configured path such as
 * `jsconfig.json`) and its recursive `extends` chain — including bases outside
 * the project root — plus every project `package.json` (imports/exports/name
 * maps and self-references), in-root or above the root up to the checkout
 * root.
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

  const manifests = discoverManifestPaths(config);
  for (const manifest of manifests.paths) {
    files.set(manifest, manifestFingerprint(join(root, manifest)));
  }
  for (const manifest of discoverAncestorManifestPaths(config)) {
    files.set(inputKey(root, manifest), manifestFingerprint(manifest));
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
