import type { ResolvedCodemapConfig } from "../config";
import { deleteMeta, getMeta, setMeta } from "../db";
import type { CodemapDatabase } from "../db";
import { CLONE_TOKEN_VERSION } from "../extractors/clone-tokens";
import type { IndexContext } from "./index-engine";

const META_INDEX_SETTINGS = "index_settings";
const META_CLONES_SETTINGS = "clones_settings";

/** What an index was built with, and what the config file said at that time. */
interface IndexSettings {
  configured: ResolvedCodemapConfig["configured"];
  loadedAt: number;
  fts5: boolean;
  clones: ResolvedCodemapConfig["clones"];
}

function readSettings(db: CodemapDatabase): IndexSettings | undefined {
  const isEmpty =
    db
      .query(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'meta'",
      )
      .get() == null;
  if (isEmpty) return undefined;
  try {
    const stored: IndexSettings = JSON.parse(
      getMeta(db, META_INDEX_SETTINGS) ?? "null",
    );
    const isWhole = stored?.configured?.clones && stored.clones;
    return isWhole ? stored : undefined;
  } catch {
    // Unreadable: as if the index had no record, so the next run writes one.
    return undefined;
  }
}

const isSame = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The settings that a run has to use. What `--with-fts` or `--with-clones`
 * turned on stays on until that setting changes in the config file. A server
 * that read the file before the last change follows the index.
 */
function chooseSettings(
  stored: IndexSettings | undefined,
  { configured, loadedAt, fts5, clones }: ResolvedCodemapConfig,
): IndexSettings {
  const own = { configured, loadedAt, fts5, clones };
  if (stored === undefined) return own;
  const isUnchanged = {
    fts5: isSame(stored.configured.fts5, configured.fts5),
    clones: isSame(stored.configured.clones, configured.clones),
  };
  if (loadedAt < stored.loadedAt && !(isUnchanged.fts5 && isUnchanged.clones)) {
    return stored;
  }
  return {
    ...own,
    fts5: fts5 || (isUnchanged.fts5 && stored.fts5),
    clones: !clones.enabled && isUnchanged.clones ? stored.clones : clones,
  };
}

/** The context with the settings that belong to this index. */
export function withIndexSettings(
  db: CodemapDatabase,
  context: IndexContext,
): IndexContext {
  const settings = chooseSettings(readSettings(db), context.config);
  return { ...context, config: { ...context.config, ...settings } };
}

/** Whether the config file says something else than when the index was built. */
export function isConfiguredAnew(
  db: CodemapDatabase,
  { configured }: ResolvedCodemapConfig,
): boolean {
  return !isSame(readSettings(db)?.configured, configured);
}

/** `config` has to come from {@link withIndexSettings}. */
export function persistIndexSettings(
  db: CodemapDatabase,
  { configured, loadedAt, fts5, clones }: ResolvedCodemapConfig,
): void {
  const settings: IndexSettings = { configured, loadedAt, fts5, clones };
  setMeta(db, META_INDEX_SETTINGS, JSON.stringify(settings));
}

/**
 * What the token streams and clone groups were built with. The version of the
 * stream format is part of it, so that old and new streams never mix (#420).
 */
function clonesSettingsValue({ clones }: ResolvedCodemapConfig): string {
  const { enabled, minTokens, mode } = clones;
  if (!enabled) return "off";
  return JSON.stringify([enabled, minTokens, mode, CLONE_TOKEN_VERSION]);
}

/**
 * Whether the clone groups were built with other settings. Without a record the
 * streams may not cover every file, so clone detection needs a full rebuild.
 */
export function haveClonesSettingsChanged(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
): boolean {
  const last = getMeta(db, META_CLONES_SETTINGS);
  return last === undefined
    ? config.clones.enabled
    : last !== clonesSettingsValue(config);
}

/**
 * Only a full rebuild computes clones over the whole tree and may certify the
 * settings. A partial pass under other settings rewrites the groups, so it drops
 * the record: going back to the old settings must still force a rebuild.
 */
export function persistClonesSettings(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
  isFull: boolean,
): void {
  const settings = clonesSettingsValue(config);
  if (isFull) {
    setMeta(db, META_CLONES_SETTINGS, settings);
  } else if (getMeta(db, META_CLONES_SETTINGS) !== settings) {
    deleteMeta(db, META_CLONES_SETTINGS);
  }
}
