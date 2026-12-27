import type { ResolvedCodemapConfig } from "../config";
import { deleteMeta, getMeta, setMeta } from "../db";
import type { CodemapDatabase } from "../db";
import { CLONE_TOKEN_VERSION } from "../extractors/clone-tokens";
import type { IndexContext } from "./index-engine";

const META_INDEX_SETTINGS = "index_settings";
const META_CLONES_SETTINGS = "clones_settings";

interface IndexSettings {
  configured: ResolvedCodemapConfig["configured"];
  loadedAt: number;
  fts5: boolean;
  clones: ResolvedCodemapConfig["clones"];
  churnLines: boolean;
}

const settingsOf = ({
  configured,
  loadedAt,
  fts5,
  clones,
  churn,
}: ResolvedCodemapConfig): IndexSettings => ({
  configured,
  loadedAt,
  fts5,
  clones,
  churnLines: churn.lines,
});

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
    return undefined;
  }
}

const isSame = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

function chooseSettings(
  stored: IndexSettings | undefined,
  own: IndexSettings,
): IndexSettings {
  if (stored === undefined) return own;
  const { configured, fts5, clones, churnLines } = own;
  const isUnchanged = {
    fts5: isSame(stored.configured.fts5, configured.fts5),
    clones: isSame(stored.configured.clones, configured.clones),
    churnLines: isSame(stored.configured.churnLines, configured.churnLines),
  };
  if (
    own.loadedAt < stored.loadedAt &&
    !isSame(stored.configured, configured)
  ) {
    return stored;
  }
  return {
    ...own,
    fts5: fts5 || (isUnchanged.fts5 && stored.fts5),
    clones: !clones.enabled && isUnchanged.clones ? stored.clones : clones,
    churnLines: churnLines || (isUnchanged.churnLines && stored.churnLines),
  };
}

export function forgetIndexSettings(db: CodemapDatabase): void {
  deleteMeta(db, META_INDEX_SETTINGS);
}

export function withIndexSettings(
  db: CodemapDatabase,
  context: IndexContext,
): IndexContext {
  const { config } = context;
  const { churnLines, ...settings } = chooseSettings(
    readSettings(db),
    settingsOf(config),
  );
  const churn = { ...config.churn, lines: churnLines };
  return { ...context, config: { ...config, ...settings, churn } };
}

export function isConfiguredAnew(
  db: CodemapDatabase,
  { configured }: ResolvedCodemapConfig,
): boolean {
  return !isSame(readSettings(db)?.configured, configured);
}

export function persistIndexSettings(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
): void {
  setMeta(db, META_INDEX_SETTINGS, JSON.stringify(settingsOf(config)));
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

export function haveClonesSettingsChanged(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
): boolean {
  const last = getMeta(db, META_CLONES_SETTINGS);
  return last === undefined
    ? config.clones.enabled
    : last !== clonesSettingsValue(config);
}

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
