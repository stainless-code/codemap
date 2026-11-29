import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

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
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/** Resolver inputs inside `node_modules` are dependency state, not project state. */
function isProjectInput(root: string, absolutePath: string): boolean {
  const rel = projectRelativePath(root, absolutePath);
  return rel !== null && !rel.split("/").includes("node_modules");
}

/**
 * Every file the import resolver reads from the project: the configured config
 * file (default `tsconfig.json`, or any explicitly configured path such as
 * `jsconfig.json`) and its recursive `extends` chain, plus every project
 * `package.json` (imports/exports/name/main/type maps and self-references).
 *
 * The resolver is constructed with that explicit config path, or with tsconfig
 * support off, and never discovers a config on its own: a sibling
 * `jsconfig.json` that the project config does not name is not an input.
 * Dependencies under `node_modules` are not inputs either: `codemap --full`
 * remains the remedy after they change.
 */
function resolverInputFingerprints(config: ResolvedCodemapConfig): {
  files: [string, string | null][];
  manifests_readable: boolean;
} {
  const { root, excludeDirNames, tsconfigPath } = config;
  const inputs = new Map<string, string | null>();

  if (tsconfigPath !== null) {
    // The configured file is hashed above; its inherited files are inputs too.
    for (const inherited of resolveTsconfigChain(tsconfigPath).slice(1)) {
      if (!isProjectInput(root, inherited)) continue;
      inputs.set(
        projectRelativePath(root, inherited)!,
        fileFingerprint(inherited),
      );
    }
  }

  // Package manifests carry the resolver's `imports` / `exports` / `name`
  // maps. They are not index content: changing one must rebuild resolution.
  const ignore = [
    "**/node_modules/**",
    ...[...excludeDirNames].map((name) => `**/${name}/**`),
  ];
  let manifests: string[] = [];
  let manifestsReadable = true;
  try {
    manifests = globSync(["**/package.json"], root, { ignore });
  } catch {
    // A partially unreadable tree must not fail every query, but it must not
    // look like a project with no manifests either: the flag flips the
    // fingerprint so the next readable run rebuilds resolution.
    manifestsReadable = false;
  }
  for (const manifest of manifests) {
    const path = join(root, manifest);
    inputs.set(manifest, fileFingerprint(path));
  }

  return {
    files: [...inputs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    manifests_readable: manifestsReadable,
  };
}

export function computeIndexFingerprint(
  config: ResolvedCodemapConfig,
  head: string,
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
        fileFingerprint(tsconfigPath),
        resolverInputFingerprints(config),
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
