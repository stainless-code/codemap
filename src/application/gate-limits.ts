import { spawnSync } from "node:child_process";

import type {
  CodemapUserConfig,
  GateConfig,
  ResolvedCodemapConfig,
} from "../config";
import { gitSpawnEnv } from "../git-env";
import { canonicalFsPath, isWithinProjectRoot } from "../path-containment";
import { findGitTop } from "../repo-paths";
import { auditCacheDir, resolveMergeBase } from "./audit-cache";
import { changedSettings, compareGates, newGates } from "./gate-changes";
import type { GateChanges } from "./gate-changes";
import { loadGateRecipes, readBaseSource, readHeadSource } from "./gate-source";
import type { GateSourceLocation } from "./gate-source";
import type { LoadedRecipes } from "./recipes-loader";

interface GateSet {
  gates: readonly GateConfig[];
  recipes: LoadedRecipes;
}

export interface GateLimits extends GateSet {
  base?: {
    sha: string;
    config: CodemapUserConfig;
    changes: GateChanges;
    afterMerge: GateSet;
  };
}

export class GatePreflightError extends Error {}

export function readWorkingTreeLimits({
  gates,
  stateDir,
}: ResolvedCodemapConfig): GateLimits {
  return { gates, recipes: loadGateRecipes(gates, stateDir) };
}

export async function readBaseLimits(
  ref: string,
  location: GateSourceLocation,
): Promise<Required<GateLimits>> {
  const resolved = resolveMergeBase(ref, location.root);
  if ("error" in resolved) {
    throw new GatePreflightError(
      `codemap gate: ${resolved.error.replace(/^codemap audit: /, "")}`,
    );
  }
  const { sha } = resolved;
  const base = await readBaseSource(sha, location).catch((error: unknown) => {
    throw baseConfigError(sha, error);
  });
  const head = await readHeadSource(location);
  const changes: GateChanges =
    head === undefined
      ? {
          unread:
            "Codemap can't tell whether this change alters a gate: it would have to run the config file for that. The version at the merge base counts until the merge.",
        }
      : compareGates(base, head);
  return {
    gates: base.config.gates ?? [],
    recipes: base.recipes,
    base: {
      sha,
      config: base.config,
      changes,
      afterMerge: {
        gates: newGates(changes, head?.config.gates),
        recipes: (head ?? base).recipes,
      },
    },
  };
}

export async function readBaseLimitsForLoadedConfig(
  ref: string,
  { root, stateDir, origin }: ResolvedCodemapConfig,
): Promise<GateLimits> {
  const { configFile, overrides, user } = origin;
  const limits = await readBaseLimits(ref, {
    root,
    stateDir,
    configFile,
    overrides,
  });
  const changed = changedSettings(limits.base.config, user);
  if (changed.length > 0) {
    throw new GatePreflightError(
      `codemap gate: this index is built with other settings than the merge base has (${changed.join(", ")}). Run \`codemap gate --base ${ref}\` on the command line; it uses the settings of the merge base.`,
    );
  }
  return limits;
}

export function baseConfigError(sha: string, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new GatePreflightError(
    `codemap gate: the config at the merge base ${sha.slice(0, 10)} can't be used. ${reason}`,
  );
}

export function refuseCommittedIndex({
  root,
  databasePath,
}: ResolvedCodemapConfig): void {
  const top = findGitTop(root) ?? root;
  const paths = [databasePath, `${databasePath}-wal`, auditCacheDir(root)]
    .flatMap((path) => [path, canonicalFsPath(path)])
    .filter((path) => isWithinProjectRoot(top, path));
  const { status, stdout, stderr } = spawnSync(
    "git",
    ["ls-files", "-z", "--", ...paths.map((path) => `:(literal,icase)${path}`)],
    { cwd: top, encoding: "utf8", env: gitSpawnEnv(top) },
  );
  if (status !== 0) {
    throw new GatePreflightError(
      `codemap gate: git ls-files failed: ${stderr.trim()}`,
    );
  }
  const [file] = stdout.split("\0");
  if (!file) return;
  throw new GatePreflightError(
    `codemap gate: Git tracks ${file}. Codemap writes this file itself, and a committed one can hold any answer. Delete it with \`git rm -f\` (a folder needs \`-r\`), and commit that. Codemap builds it again.`,
  );
}
