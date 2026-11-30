import { resolve } from "node:path";

import type { ResolvedCodemapConfig } from "./config";

let _config: ResolvedCodemapConfig | null = null;

/**
 * Refusal when a process that already runs against the on-disk index is asked
 * to switch to ephemeral mode. Ephemeral state is process-wide (one in-memory
 * handle, one build marker), so the mode is chosen when the process starts.
 */
export const EPHEMERAL_ENTER_MESSAGE =
  "Codemap: this process already reads and writes the on-disk index, so it cannot switch to ephemeral mode; ephemeral state is process-wide. Start a fresh process with `ephemeral: true`.";

/**
 * Refusal when an ephemeral process is asked to switch back to the on-disk
 * index: any handle the caller still holds reads and writes the in-memory
 * database, and re-initialising on disk would silently re-route it.
 */
export const EPHEMERAL_LEAVE_MESSAGE =
  "Codemap: this process is in ephemeral mode; createCodemap() without `ephemeral: true` would switch it back to the on-disk index. Pass `ephemeral: true`, or start a fresh process for an on-disk run.";

/**
 * Store resolved config for the current process (`getProjectRoot`, `openDb`, etc.).
 * Must run before indexing or `openDb()`; typically via `createCodemap` or the CLI.
 *
 * Throws when switching to a different `root` mid-process, and when switching
 * between ephemeral and on-disk mode — both are process-wide, so every entry
 * point that installs a config (`createCodemap`, `bootstrapCodemap`, the MCP /
 * HTTP boot) gets the same refusal instead of only the API one.
 */
export function initCodemap(config: ResolvedCodemapConfig): void {
  if (_config !== null) {
    const current = resolve(_config.root);
    const next = resolve(config.root);
    const wasEphemeral = _config.ephemeral === true;
    const enteringEphemeral = config.ephemeral === true;
    if (wasEphemeral && enteringEphemeral && current !== next) {
      throw new Error(
        `Codemap: this process is already in ephemeral mode for ${current}; ephemeral runs are one root per process — start a fresh process for ${next}`,
      );
    }
    if (current !== next) {
      throw new Error(
        `Codemap: cannot switch project root from ${current} to ${next} in the same process (use a fresh process)`,
      );
    }
    if (wasEphemeral && !enteringEphemeral) {
      throw new Error(EPHEMERAL_LEAVE_MESSAGE);
    }
    if (!wasEphemeral && enteringEphemeral) {
      throw new Error(EPHEMERAL_ENTER_MESSAGE);
    }
  }
  _config = config;
}

/** Maintainer test helper — clears process-global config between test cases. */
export function resetCodemapForTest(): void {
  _config = null;
}

export function getCodemapConfig(): ResolvedCodemapConfig {
  if (!_config) {
    throw new Error(
      "Codemap: not initialized — call initCodemap() after resolving config",
    );
  }
  return _config;
}

export function getProjectRoot(): string {
  return getCodemapConfig().root;
}

export function getStateDir(): string {
  return getCodemapConfig().stateDir;
}

export function getDatabasePath(): string {
  return getCodemapConfig().databasePath;
}

/**
 * True when the current run indexes and queries entirely in memory
 * (`codemap query --ephemeral`, `createCodemap({ ephemeral: true })`).
 * Safe before {@link initCodemap} — an uninitialised runtime is not ephemeral.
 *
 * Every state-dir writer (self-healing reconcilers, index lock, error log,
 * recipe recency, baselines) checks this and becomes a no-op.
 */
export function isEphemeralMode(): boolean {
  return _config?.ephemeral === true;
}

export function getIncludePatterns(): readonly string[] {
  return getCodemapConfig().include;
}

export function getExcludeDirNames(): ReadonlySet<string> {
  return getCodemapConfig().excludeDirNames;
}

export function getTsconfigPath(): string | null {
  return getCodemapConfig().tsconfigPath;
}

export function getFts5Enabled(): boolean {
  return getCodemapConfig().fts5;
}

export function getRecipeRecencyEnabled(): boolean {
  return getCodemapConfig().recipeRecency;
}

export function getBoundaryRules(): ResolvedCodemapConfig["boundaries"] {
  return getCodemapConfig().boundaries;
}

export function getHeuristicCallsEnabled(): boolean {
  return getCodemapConfig().synthesis.heuristicCalls;
}

export function getApplyAutoApplyRecipes(): readonly string[] | undefined {
  return getCodemapConfig().applyAutoApplyRecipes;
}

export function getChurnHalfLifeDays(): number {
  return getCodemapConfig().churn.halfLifeDays;
}

export function getChurnSince(): string | null {
  return getCodemapConfig().churn.since;
}

export function getChurnFilePath(): string | null {
  return getCodemapConfig().churn.file;
}

/** True if any path segment matches an excluded directory name (e.g. `node_modules`). */
export function isPathExcluded(
  relPath: string,
  excludedNames = getExcludeDirNames(),
): boolean {
  let start = 0;
  for (let i = 0; i <= relPath.length; i++) {
    const ch = i < relPath.length ? relPath.charCodeAt(i) : 0;
    if (ch === 47 || ch === 92 || i === relPath.length) {
      if (i > start && excludedNames.has(relPath.slice(start, i))) return true;
      start = i + 1;
    }
  }
  return false;
}
