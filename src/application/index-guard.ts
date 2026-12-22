import { existsSync } from "node:fs";

import { closeDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { getCodemapConfig } from "../runtime";
import {
  PartialIndexError,
  UnreadableIndexError,
  readIndexCoverage,
} from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { runCodemapIndexIfNeeded } from "./run-index";

/** Options for {@link withCompleteIndex}. */
export interface CompleteIndexOptions {
  /**
   * The run already proved its plan is covered by this partial index — the one
   * bypass, passed only by the scoped recipe path (`scoped-index.ts`). Nothing
   * else may set it: a read that has not proven its own coverage is exactly
   * what this guard exists to stop.
   */
  allowPartial?: boolean | undefined;
  /**
   * The caller asked for no index writes (`codemap audit --no-index`, or a
   * watcher that owns the refresh): a partial index is refused instead of
   * upgraded.
   */
  allowUpgrade?: boolean | undefined;
}

/**
 * Answer `read` from an index that covers the whole tree.
 *
 * This is the one guard between a partial (scoped) index and every reader that
 * answers over the whole index: gate, show/snippet, trace/explore/node, audit,
 * context, validate, impact, and `affected` outside the scoped path. None of them has to
 * know partial indexes exist — they call this wrapper and get one of three
 * outcomes:
 *
 * - the index is full (or absent, which the caller's own path already handles):
 *   `answer` runs unchanged;
 * - the index exists but its coverage cannot be read (locked or damaged):
 *   {@link UnreadableIndexError}, because a failed read is not evidence of
 *   completeness;
 * - the index is partial and automatic indexing is on: the existing full-index
 *   path runs first, serialized in the in-process queue and under
 *   `<state-dir>/index.lock`, then `answer` runs against a complete index;
 * - the index is partial and nothing may be written: {@link PartialIndexError},
 *   whose message names `codemap --full`.
 *
 * The indexer and ingest paths never come through here: they open the database
 * directly, so a partial index cannot block the very write that completes it.
 *
 * `answer` runs after the rebuild has released the queue slot and the lock, so
 * a reader with its own index prelude (`audit`, `gate --base`) still works —
 * those keep their own serialization and never come through the upgrade here.
 */
export async function withCompleteIndex<T>(
  read: string,
  answer: () => T | Promise<T>,
  options: CompleteIndexOptions = {},
): Promise<T> {
  if (options.allowPartial === true) return answer();
  const coverage = probeCoverage(read);
  if (coverage === undefined || coverage.coverage !== "partial")
    return answer();
  if (options.allowUpgrade === false || !getCodemapConfig().autoIndex) {
    throw partialIndexRefusal(read, coverage);
  }
  // The rebuild holds the queue slot and the lock; the answer does not. Unlike
  // the scoped path — whose read depends on the narrow write it just made —
  // nothing here breaks if another writer lands in between: this read only
  // needs the index to be complete, and a concurrent rebuild can only keep it
  // so. Not holding them is also what lets a reader that indexes internally
  // (`gate --base`'s worktree snapshot) enqueue without deadlocking.
  await runCodemapIndexIfNeeded(
    () => "full",
    () => undefined,
  );
  return answer();
}

/**
 * Refusal for a whole-index read that found a partial index. Distinct message
 * from {@link uncoveredPlanRefusal}: nothing is missing for this caller to fix
 * except the index itself.
 */
export function partialIndexRefusal(
  read: string,
  coverage: IndexCoverage,
): PartialIndexError {
  const anchors =
    coverage.anchors.length > 0
      ? ` (scoped to ${coverage.anchors.join(", ")})`
      : "";
  return new PartialIndexError(
    `${read} reads the whole index, but the index is partial — ` +
      `${coverage.indexed_files} of ${coverage.include_set_files} files${anchors} — ` +
      `so the answer would be incomplete. Run \`codemap --full\` for a complete index.`,
  );
}

/**
 * Refusal for a scoped run whose plan the partial index does not cover: the
 * run named files that no scoped write (and no full index) ever indexed.
 */
export function uncoveredPlanRefusal(
  coverage: IndexCoverage,
  uncovered: readonly string[],
  remedy: "flag" | "config" = "config",
): PartialIndexError {
  const ratio = `${coverage.indexed_files} of ${coverage.include_set_files} files`;
  const anchors =
    coverage.anchors.length > 0
      ? ` (scoped to ${coverage.anchors.join(", ")})`
      : "";
  const missing =
    uncovered.length === 0
      ? ""
      : ` and does not cover this run's files (${uncovered.join(", ")})`;
  const wayOut =
    remedy === "flag"
      ? "or drop `--no-auto-index`"
      : "or turn on `autoIndex` in your codemap config";
  return new PartialIndexError(
    `The index is partial — ${ratio}${anchors}${missing} — and automatic indexing is off, so this run would answer from incomplete data. Run \`codemap --full\` for a complete index, ${wayOut}.`,
  );
}

/**
 * Refuse an index that exists but cannot be read, before the run answers
 * anything — including a run that needs no rows. The prepared-query path
 * used to reach this guard for every read; a handler that answers an
 * empty change set without it probes here instead.
 */
export function assertReadableIndex(read: string): void {
  probeCoverage(read);
}

/**
 * The index's coverage, or `undefined` when there is nothing to read: no
 * database file, or an in-memory run. An index file that exists but whose
 * coverage cannot be read throws {@link UnreadableIndexError} — failing closed,
 * because an unreadable index is not a complete one.
 */
function probeCoverage(read: string): IndexCoverage | undefined {
  const databasePath = getCodemapConfig().databasePath;
  // `openReadonlyDb` creates a missing database file; a read must not.
  if (databasePath === ":memory:" || !existsSync(databasePath))
    return undefined;
  let db: CodemapDatabase;
  try {
    db = openReadonlyDb();
  } catch (error) {
    throw unreadableIndexError(read, databasePath, error);
  }
  try {
    return readIndexCoverage(db);
  } catch (error) {
    // The read-only handle retries SQLITE_BUSY before giving up, so what is
    // left here is a lock that outlived the retries, or a damaged file.
    throw unreadableIndexError(read, databasePath, error);
  } finally {
    closeDb(db, { readonly: true });
  }
}

function unreadableIndexError(
  read: string,
  databasePath: string,
  cause: unknown,
): UnreadableIndexError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new UnreadableIndexError(
    `${read} could not read the index (${databasePath}): ${detail}. ` +
      `A locked or damaged index cannot answer a whole-index read — retry once it is free, or rebuild it with \`codemap --full\`.`,
    cause,
  );
}
