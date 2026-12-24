import { existsSync } from "node:fs";

import { closeDb, openReadonlyDb, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { getCodemapConfig } from "../runtime";
import {
  META_COVERAGE_STATE,
  PartialIndexError,
  UnreadableIndexError,
  readIndexCoverage,
  hasIndexTables,
  readMeta,
} from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { runCodemapIndexIfNeeded } from "./run-index";
import { withinIndexWait } from "./server-indexing";
import type { IndexWait } from "./server-indexing";

export const OLD_INDEX_MESSAGE =
  "The index is from an older build. Run `codemap --full`.";
const UNFINISHED_INDEX_MESSAGE =
  "The index is not complete, because its first run did not finish. Run `codemap --full`.";
const ABSENT_INDEX_MESSAGE = "There is no index. Run `codemap --full`.";

export interface CompleteIndexOptions {
  /** Nothing else may set it: a read that has not proven its own coverage is exactly what this guard exists to stop. */
  allowPartial?: boolean | undefined;
  allowUpgrade?: boolean | undefined;
  anyCoverage?: boolean | undefined;
  mayBeAbsent?: boolean | undefined;
}

/** `answer` runs outside that limit, because it may write. */
export async function withCompleteIndex<T>(
  read: string,
  answer: () => T | Promise<T>,
  options: CompleteIndexOptions = {},
): Promise<T> {
  if (options.allowPartial === true) return answer();
  await withinIndexWait((wait) => ensureCompleteIndex(read, options, wait));
  return answer();
}

async function ensureCompleteIndex(
  read: string,
  options: CompleteIndexOptions,
  wait: IndexWait,
): Promise<void> {
  const index = probeIndex(read);
  if (index === undefined) return;
  const partial =
    typeof index === "object" &&
    index.coverage === "partial" &&
    options.anyCoverage !== true;
  if (typeof index === "object" && !partial) return;
  if (index === ABSENT_INDEX_MESSAGE && options.mayBeAbsent) return;
  if (options.allowUpgrade === false || !getCodemapConfig().autoIndex) {
    throw typeof index === "string"
      ? new PartialIndexError(index)
      : partialIndexRefusal(read, index);
  }
  // The rebuild holds the queue slot and the lock; the answer does not. Not
  // holding them is also what lets a reader that indexes internally
  // (`gate --base`'s worktree snapshot) enqueue without deadlocking.
  await runCodemapIndexIfNeeded(
    (db) => {
      wait.assertWaiting();
      const state = readIndexState(db);
      return typeof state === "object" && state.coverage === "full"
        ? {}
        : { mode: "full" };
    },
    () => undefined,
  );
}

export function hasUsableIndex(coverage: "full" | "any"): boolean {
  try {
    const index = probeIndex("");
    if (typeof index !== "object") return false;
    return coverage === "any" || index.coverage === "full";
  } catch {
    return false;
  }
}

function readIndexState(db: CodemapDatabase): IndexCoverage | string {
  if (schemaNeedsRebuild(db)) return OLD_INDEX_MESSAGE;
  const coverage = readIndexCoverage(db);
  // A full run records its coverage last, a scoped run before any row.
  if (readMeta(db, META_COVERAGE_STATE) !== undefined) return coverage;
  return hasIndexTables(db) ? UNFINISHED_INDEX_MESSAGE : ABSENT_INDEX_MESSAGE;
}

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

export function assertReadableIndex(read: string): void {
  probeIndex(read);
}

function probeIndex(read: string): IndexCoverage | string | undefined {
  const databasePath = getCodemapConfig().databasePath;
  if (databasePath === ":memory:") return undefined;
  // `openReadonlyDb` creates a missing database file; a read must not.
  if (!existsSync(databasePath)) return ABSENT_INDEX_MESSAGE;
  let db: CodemapDatabase;
  try {
    db = openReadonlyDb();
  } catch (error) {
    throw unreadableIndexError(read, databasePath, error);
  }
  try {
    return readIndexState(db);
  } catch (error) {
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
