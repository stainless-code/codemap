import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { getCodemapConfig } from "../runtime";
import { CHANGE_FACTS } from "./change-facts-name";
import { readConfigWithoutRunning, unreadConfigMessage } from "./config-text";
import { changedSettings } from "./gate-changes";
import { readBaseSource, unusableBaseConfig } from "./gate-source";
import type { GateSourceLocation } from "./gate-source";

export interface SettingsOfChange {
  sha: string;
  changed: string[] | null;
  unknown: string | null;
}

export function readSettingsOfLoadedConfig(
  sha: string,
): Promise<SettingsOfChange> {
  const { root, stateDir, origin } = getCodemapConfig();
  const { configFile, overrides, user } = origin;
  return readSettingsOfChange(
    sha,
    { root, stateDir, configFile, overrides },
    user,
  );
}

export async function readSettingsOfChange(
  sha: string,
  location: GateSourceLocation,
  loaded?: CodemapUserConfig,
): Promise<SettingsOfChange & { configForBothSides: CodemapUserConfig }> {
  const head = await readConfigWithoutRunning(location);
  if (head === undefined) {
    const whatCounts = loaded
      ? "The version that this server has loaded counts."
      : "The version at the merge base counts.";
    return {
      sha,
      configForBothSides: loaded ?? (await readUsableBaseConfig(sha, location)),
      changed: null,
      unknown: unreadConfigMessage("a setting", whatCounts),
    };
  }
  const configForBothSides = loaded ?? head;
  try {
    const base = await readBaseConfig(sha, location);
    const now = { ...head, ...location.overrides };
    const changed = changedSettings(location.root, base, now);
    return { sha, configForBothSides, changed, unknown: null };
  } catch (error) {
    const unknown = `Codemap can't tell whether this change alters a setting: ${unusableBaseConfig(sha, error)}`;
    return { sha, configForBothSides, changed: null, unknown };
  }
}

async function readBaseConfig(
  sha: string,
  { overrides, ...files }: GateSourceLocation,
): Promise<CodemapUserConfig> {
  const withoutGates = { ...files, overrides: { ...overrides, gates: [] } };
  return (await readBaseSource(sha, withoutGates)).config;
}

async function readUsableBaseConfig(
  sha: string,
  location: GateSourceLocation,
): Promise<CodemapUserConfig> {
  try {
    const base = await readBaseConfig(sha, location);
    const config = { ...base, autoIndex: true };
    resolveCodemapConfig(location.root, config);
    return config;
  } catch (error) {
    throw new Error(
      `codemap ${CHANGE_FACTS}: ${unusableBaseConfig(sha, error)}`,
      { cause: error },
    );
  }
}
