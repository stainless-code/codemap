import { resolve } from "node:path";

import type { ResolvedCodemapConfig } from "./config";

let _config: ResolvedCodemapConfig | null = null;

export const EPHEMERAL_ENTER_MESSAGE =
  "Codemap: this process already reads and writes the on-disk index, so it cannot switch to ephemeral mode; ephemeral state is process-wide. Start a fresh process with `ephemeral: true`.";

export const EPHEMERAL_LEAVE_MESSAGE =
  "Codemap: this process is in ephemeral mode; createCodemap() without `ephemeral: true` would switch it back to the on-disk index. Pass `ephemeral: true`, or start a fresh process for an on-disk run.";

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

export function isEphemeralMode(): boolean {
  return _config?.ephemeral === true;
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
