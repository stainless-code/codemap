import { getCodemapConfig } from "../runtime";
import { readConfigWithoutRunning, unreadConfigMessage } from "./config-text";
import { changedSettings } from "./gate-changes";
import { readBaseSource, unusableBaseConfig } from "./gate-source";
import { isServerIndexing } from "./server-indexing";

export interface SettingsOfChange {
  changed: string[] | null;
  unknown: string | null;
}

export async function compareSettingsWithBase(
  sha: string,
): Promise<SettingsOfChange> {
  const { root, stateDir, origin } = getCodemapConfig();
  const { configFile } = origin;
  const overrides = { ...origin.overrides, gates: [] };
  const location = { root, stateDir, configFile, overrides };
  const head = await readConfigWithoutRunning(location);
  if (head === undefined) {
    const loadedFrom = isServerIndexing()
      ? "that this server has loaded"
      : "at the merge base";
    return {
      changed: null,
      unknown: unreadConfigMessage(
        "a setting",
        `The version ${loadedFrom} counts.`,
      ),
    };
  }
  try {
    const { config } = await readBaseSource(sha, location);
    const now = { ...head, ...overrides };
    return { changed: changedSettings(config, now), unknown: null };
  } catch (error) {
    return {
      changed: null,
      unknown: `Codemap can't tell whether this change alters a setting: ${unusableBaseConfig(sha, error)}`,
    };
  }
}
