import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findConfigFile } from "../config";
import type {
  CodemapUserConfig,
  ConfigLocation,
  GateConfig,
  ResolvedCodemapConfig,
} from "../config";
import { resolveMergeBase } from "./audit-cache";
import {
  createBaseCopy,
  readBaseConfig,
  readWithoutRunning,
} from "./base-config";
import { changedSettings, compareGates } from "./gate-changes";
import type { GateChanges, GateSource } from "./gate-changes";
import { loadQueryRecipes, resolveBundledRecipesDir } from "./query-recipes";
import { loadAllRecipes } from "./recipes-loader";
import type { LoadedRecipes } from "./recipes-loader";

export interface GateLimits {
  gates: readonly GateConfig[];
  recipes: LoadedRecipes;
  base?: {
    sha: string;
    config: CodemapUserConfig;
    changes: GateChanges;
  };
}

export interface GateLimitsLocation extends ConfigLocation {
  root: string;
  overrides?: CodemapUserConfig | undefined;
}

export class GatePreflightError extends Error {}

export function readWorkingTreeLimits(
  config: ResolvedCodemapConfig,
): GateLimits {
  const { gates } = config;
  return {
    gates,
    recipes: nameRecipes(gates) ? loadQueryRecipes() : NO_RECIPES,
  };
}

const NO_RECIPES: LoadedRecipes = {
  recipes: [],
  brokenProjectRecipes: new Map(),
};

function nameRecipes(gates: readonly GateConfig[] = []): boolean {
  return gates.some(({ recipe }) => recipe !== undefined);
}

export async function readBaseLimits(
  ref: string,
  location: GateLimitsLocation,
): Promise<Required<GateLimits>> {
  const resolved = resolveMergeBase(ref, location.root);
  if ("error" in resolved) {
    throw new GatePreflightError(
      `codemap gate: ${resolved.error.replace(/^codemap audit: /, "")}`,
    );
  }
  const { sha } = resolved;
  const base = await readBaseSource(sha, location);
  const head = await readHeadSource(location);
  return {
    gates: base.config.gates ?? [],
    recipes: base.recipes,
    base: {
      sha,
      config: base.config,
      changes: "unread" in head ? head : compareGates(base, head),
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

function loadRecipesOf(
  { gates }: CodemapUserConfig,
  stateDir: string,
): LoadedRecipes {
  if (!nameRecipes(gates)) return NO_RECIPES;
  return loadAllRecipes({
    bundledDir: resolveBundledRecipesDir(),
    projectDir: join(stateDir, "recipes"),
  });
}

async function readHeadSource(
  location: GateLimitsLocation,
): Promise<GateSource | { unread: string }> {
  const file = findConfigFile(location);
  const fromFile = file === undefined ? {} : await readWithoutRunning(file);
  if (fromFile === undefined) {
    return {
      unread:
        "Codemap can't tell whether this change alters a gate: it would have to run the config file for that. The version at the merge base counts until the merge.",
    };
  }
  const config = { ...fromFile, ...location.overrides };
  return { config, recipes: loadRecipesOf(config, location.stateDir) };
}

async function readBaseSource(
  sha: string,
  location: GateLimitsLocation,
): Promise<GateSource> {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "codemap-base-")));
  const copy = createBaseCopy(sha, location.root, scratch);
  try {
    copy.extractConfig(location);
    const stateDir = copy.pathOf(location.stateDir);
    const file = findConfigFile({
      stateDir,
      configFile: location.configFile && copy.pathOf(location.configFile),
    });
    const config = {
      ...(file && (await readBaseConfig(file, location.root, copy))),
      ...location.overrides,
    };
    const { recipes, brokenProjectRecipes } = loadRecipesOf(config, stateDir);
    return {
      config,
      recipes: {
        recipes,
        brokenProjectRecipes: new Map(
          [...brokenProjectRecipes].map(([id, error]) => [
            id,
            copy.withoutCopyPath(error),
          ]),
        ),
      },
    };
  } catch (error) {
    const { message } = baseConfigError(sha, error);
    throw new GatePreflightError(copy.withoutCopyPath(message));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
