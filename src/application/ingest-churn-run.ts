import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import {
  META_CHURN_CONFIG_FINGERPRINT,
  META_CHURN_INDEXED_COMMIT,
  pruneFileChurnOrphans,
  replaceFileChurn,
  replaceIngestedFileChurn,
  setMeta,
} from "../db";
import type { FileChurnRow } from "../db";
import type { CodemapDatabase } from "../sqlite-db";
import { gitSpawnEnv } from "./audit-worktree";
import { resolveConfinedPayloadPath } from "./ingest-payload-path";
import { toProjectRelative } from "./validate-engine";

export interface IngestChurnRunOk {
  ok: true;
  /** Rows written to the preserved set (manual) or to `file_churn` (config). */
  ingested: number;
  /**
   * Rows whose path is not in the current index snapshot. A manual ingest keeps
   * them in `file_churn_ingest`, so they apply once the path is indexed again.
   */
  preserved_unindexed: number;
  /**
   * @deprecated Alias of `preserved_unindexed`, same value. Kept because the
   * CLI `--json` envelope, the MCP `ingest_churn` result and the HTTP route
   * published this name before #380 renamed the meaning.
   */
  skipped_unindexed: number;
  /** Preserved rows a derived (git/config) row shadows for the same path. */
  shadowed: number;
  /**
   * Payload rows path normalization discarded: paths that resolve outside the
   * project root, and later spellings of a path an earlier row already claimed.
   * They are never stored, so the output says so instead of leaving the row
   * count unexplained.
   */
  dropped_paths: number;
  sourcePath: string;
}

export interface IngestChurnRunError {
  ok: false;
  error: string;
  /**
   * Why the payload could not be applied.
   *
   * `no-indexed-rows`: the file loaded and parsed, but shares no path with the
   * current index (narrowed `include`, thin or empty index). That is not a
   * broken file, so a caller that clears stale derived rows on a broken config
   * must keep them here — they still apply once the path is back in scope.
   * Absent means the payload itself is unusable (missing, unreadable, invalid,
   * or every path resolves outside the project root).
   */
  cause?: "no-indexed-rows";
}

export type IngestChurnRunResult = IngestChurnRunOk | IngestChurnRunError;

const CHURN_TREND_VALUES = new Set(["accelerating", "stable", "cooling"]);

function parseChurnTrendField(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new TypeError(
      "churn_trend must be accelerating, stable, cooling, or null",
    );
  }
  if (!CHURN_TREND_VALUES.has(value)) {
    throw new TypeError(
      `churn_trend must be accelerating, stable, or cooling (got ${value})`,
    );
  }
  return value;
}

/**
 * Project-relative POSIX form of a payload `file_path`, or `null` when the value
 * cannot name an indexed path.
 *
 * `file_churn.file_path` and `files.path` are both project-relative and
 * forward-slashed, so a payload carrying absolute paths, a `./` prefix, Windows
 * separators, or another root would silently match nothing. Coverage ingestion
 * normalizes through the same projection (`toProjectRelative`); churn rows
 * needed it too, because a mis-pointed payload now replaces the preserved set.
 * Values that land outside the project root are dropped rather than stored —
 * `../elsewhere.ts` can never be an indexed path.
 */
function normalizeChurnFilePath(
  projectRoot: string,
  filePath: string,
): string | null {
  const posix = filePath.split("\\").join("/");
  const rel = toProjectRelative(projectRoot, posix);
  const stripped = rel.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/");
  if (stripped === "" || stripped === ".") return null;
  if (stripped === ".." || stripped.startsWith("../")) return null;
  return stripped;
}

/**
 * Normalize every payload row's path, dropping rows that escape the root and
 * keeping the first row per normalized path (two spellings of one file — `./a.ts`
 * and `a.ts` — are one `file_churn_ingest` primary key).
 */
function normalizeChurnRows(
  projectRoot: string,
  rows: FileChurnRow[],
): FileChurnRow[] {
  const byPath = new Map<string, FileChurnRow>();
  for (const row of rows) {
    const file_path = normalizeChurnFilePath(projectRoot, row.file_path);
    if (file_path === null || byPath.has(file_path)) continue;
    byPath.set(
      file_path,
      file_path === row.file_path ? row : { ...row, file_path },
    );
  }
  return [...byPath.values()];
}

export function parseChurnJsonPayload(raw: unknown): FileChurnRow[] {
  if (!Array.isArray(raw)) {
    throw new TypeError("churn JSON must be an array of file_churn rows");
  }
  const rows: FileChurnRow[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      throw new TypeError("each churn row must be an object");
    }
    const r = item as Record<string, unknown>;
    const file_path = r.file_path;
    if (typeof file_path !== "string" || file_path.length === 0) {
      throw new TypeError("file_path must be a non-empty string");
    }
    if (rows.some((existing) => existing.file_path === file_path)) {
      throw new TypeError(`duplicate file_path in churn JSON: ${file_path}`);
    }
    rows.push({
      file_path,
      commit_count: Number(r.commit_count) || 0,
      weighted_commits: Number(r.weighted_commits) || 0,
      lines_added: Number(r.lines_added) || 0,
      lines_removed: Number(r.lines_removed) || 0,
      last_commit_at:
        r.last_commit_at === null || r.last_commit_at === undefined
          ? null
          : String(r.last_commit_at),
      churn_trend: parseChurnTrendField(r.churn_trend),
      computed_at:
        typeof r.computed_at === "string"
          ? r.computed_at
          : new Date().toISOString(),
    });
  }
  return rows;
}

/**
 * Read, parse and normalize a churn JSON payload. Writes nothing, so a caller
 * can ask what the payload would contribute before replacing anything.
 *
 * `confineToRoot` (MCP / HTTP) refuses a payload path outside the project root
 * before any read; the CLI and config `churn.file` leave it unset.
 */
function loadChurnPayload(
  projectRoot: string,
  path: string,
  confineToRoot = false,
):
  | {
      ok: true;
      absPath: string;
      rows: FileChurnRow[];
      normalized: FileChurnRow[];
    }
  | { ok: false; error: string } {
  let absPath: string;
  if (confineToRoot) {
    const confined = resolveConfinedPayloadPath(projectRoot, path);
    if (!confined.ok) {
      return {
        ok: false,
        error: `codemap ingest-churn: payload path "${path}" refused — ${confined.reason}. Server transports only read payloads inside the project root; run \`codemap ingest-churn\` locally for files elsewhere.`,
      };
    }
    absPath = confined.absPath;
  } else {
    absPath = isAbsolute(path) ? path : resolve(projectRoot, path);
  }
  if (!existsSync(absPath)) {
    return { ok: false, error: `churn file not found: ${absPath}` };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(absPath, "utf-8")) as unknown;
  } catch {
    // Parser messages quote the offending input — report the path only.
    return {
      ok: false,
      error: `codemap ingest-churn: ${absPath} is not valid JSON.`,
    };
  }
  let rows: FileChurnRow[];
  try {
    rows = parseChurnJsonPayload(payload);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (rows.length === 0) {
    return { ok: false, error: "churn JSON must contain at least one row" };
  }
  return {
    ok: true,
    absPath,
    rows,
    normalized: normalizeChurnRows(projectRoot, rows),
  };
}

/**
 * Paths a configured `churn.file` payload would contribute as derived `config`
 * rows for `indexedPaths` — the read-only half of the config ingest, so a
 * legacy-upgrade gate can ask what the refresh would write without writing it.
 *
 * Empty when the file cannot be loaded or parsed, or when no row matches an
 * indexed path: the cases where the config branch writes no derived row either.
 */
export function previewConfigChurnPaths(options: {
  projectRoot: string;
  churnFile: string | null;
  indexedPaths: Set<string>;
}): Set<string> {
  if (!options.churnFile) return new Set();
  const loaded = loadChurnPayload(options.projectRoot, options.churnFile);
  if (!loaded.ok) return new Set();
  return new Set(
    loaded.normalized
      .map((r) => r.file_path)
      .filter((path) => options.indexedPaths.has(path)),
  );
}

/**
 * Load churn rows from JSON and write them to `file_churn` (indexed paths only).
 *
 * `manual: true` (CLI `codemap ingest-churn`, MCP/HTTP `ingest_churn`) also
 * replaces the preserved set in `file_churn_ingest`, which survives schema
 * rebuilds and fills `file_churn` gaps on every refresh. Manual rows never
 * override: a Git/config row for the same path stays and only the preserved
 * copy changes. The ingest replaces the whole preserved set and deletes only
 * `source = 'manual'` rows from `file_churn`, then gap-fills, so updated values
 * reach recipes immediately and Git rows are never touched. Config
 * `churn.file` passes `false`: the file is re-read on every index pass, so it
 * rides the derived replace path (`source = 'config'`) and must never become
 * permanent user data.
 *
 * The preserved set keeps every row of the payload, including paths the current
 * index snapshot does not list (narrowed include globs, sparse checkout): only
 * the gap fill filters to indexed paths, so widening the scope brings the row
 * back instead of losing it. `shadowed` counts the preserved rows a derived row
 * currently covers, so a caller is told its values do not apply.
 *
 * Paths are normalized before anything is written (see
 * `normalizeChurnFilePath`), and a manual payload whose rows *all* miss the
 * non-empty index is refused with the preserved set untouched: a mis-pointed
 * payload must never wipe manual churn that currently applies. Rows that
 * normalize outside the project root are dropped, never stored.
 *
 * `confineToRoot` is set by the MCP / HTTP handlers: a caller-supplied payload
 * path must resolve inside the project root, and is refused before any read
 * otherwise. The CLI leaves it unset — the user can already read those files.
 */
export function ingestChurnFromJsonFile(
  db: CodemapDatabase,
  options: {
    projectRoot: string;
    path: string;
    manual?: boolean;
    confineToRoot?: boolean;
  },
): IngestChurnRunResult {
  const loaded = loadChurnPayload(
    options.projectRoot,
    options.path,
    options.confineToRoot === true,
  );
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const { rows, normalized, absPath } = loaded;
  const indexed = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((r) => r.path),
  );
  const unindexed = normalized.filter((r) => !indexed.has(r.file_path)).length;
  let ingested: number;

  if (options.manual) {
    // User data: store the whole payload. The gap fill filters to indexed
    // paths, so a path that is only momentarily out of the index snapshot
    // keeps its row and reappears when it is back in scope.
    //
    // But a payload that matches nothing at all is far more likely mis-pointed
    // (absolute paths from another checkout, backslashes, `./` prefixes) than
    // an index that genuinely shares no file with it, and it would replace the
    // preserved set — wiping manual churn that works. Refuse, change nothing.
    if (normalized.length === 0) {
      return {
        ok: false,
        error: `churn JSON has no usable file_path: all ${rows.length} row${rows.length === 1 ? "" : "s"} point outside the project root (${options.projectRoot}). Nothing was replaced — check the paths are project-relative.`,
      };
    }
    if (indexed.size > 0 && unindexed === normalized.length) {
      return {
        ok: false,
        cause: "no-indexed-rows",
        error: `churn JSON has no row matching an indexed file (${normalized.length} checked). Nothing was replaced — check the paths are project-relative (${options.projectRoot} is the project root).`,
      };
    }
    replaceIngestedFileChurn(db, normalized);
    ingested = normalized.length;
  } else {
    const kept = normalized.filter((r) => indexed.has(r.file_path));
    if (kept.length === 0) {
      // A payload whose only paths normalized away is unusable, not merely out
      // of scope: a narrowed `include` or a thin index hides a payload that
      // loads, it does not empty one. Only the genuine no-match case keeps the
      // stale `config` rows (#398).
      if (normalized.length === 0) {
        return {
          ok: false,
          error: `churn JSON has no usable file_path: all ${rows.length} row${rows.length === 1 ? "" : "s"} point outside the project root (${options.projectRoot})`,
        };
      }
      return {
        ok: false,
        cause: "no-indexed-rows",
        error: `churn JSON has no rows for indexed files (${unindexed} skipped)`,
      };
    }
    replaceFileChurn(db, kept, "config");
    ingested = kept.length;
  }
  pruneFileChurnOrphans(db);
  const shadowed =
    db
      .query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM file_churn_ingest i WHERE EXISTS (SELECT 1 FROM file_churn f WHERE f.file_path = i.file_path AND f.source <> 'manual')",
      )
      .get()?.n ?? 0;
  const headResult = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: options.projectRoot,
    env: gitSpawnEnv(),
  });
  if (headResult.status === 0) {
    const head = headResult.stdout.toString().trim();
    if (head) {
      setMeta(db, META_CHURN_INDEXED_COMMIT, head);
      // JSON ingest has no half-life/since knobs — fingerprint marks manual import.
      setMeta(db, META_CHURN_CONFIG_FINGERPRINT, "json|");
    }
  }

  return {
    ok: true,
    ingested,
    preserved_unindexed: unindexed,
    skipped_unindexed: unindexed,
    shadowed,
    dropped_paths: rows.length - normalized.length,
    sourcePath: absPath,
  };
}

/** Config `churn.file` ingest when git churn is unavailable. */
export function ingestChurnFromConfigPath(
  db: CodemapDatabase,
  options: { projectRoot: string; churnFile: string | null },
): IngestChurnRunResult | null {
  if (!options.churnFile) return null;
  return ingestChurnFromJsonFile(db, {
    projectRoot: options.projectRoot,
    path: options.churnFile,
  });
}
