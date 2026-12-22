import { deleteMeta, getMeta, setMeta } from "../db";
import type { CodemapDatabase } from "../db";

/**
 * Whether the persistent index holds every included file (`full`) or only the
 * files a scoped plan covered (`partial`).
 *
 * A partial index is a first-class, expected state: scoped indexing writes one
 * increment and records what it covers here, so a later scoped run can extend
 * it and a whole-repo run knows it must rebuild before answering. The "no
 * split-brain index" floor still holds — every table a recipe reads is
 * consistent *for the files that are covered*.
 */
export type IndexCoverageState = "full" | "partial";

/**
 * Coverage of one index, in the shape results and `index_freshness` carry.
 *
 * `indexed_files` is how many files the index covers: the row count of `files`
 * for a full index, and the size of the recorded covered set
 * (`index_coverage_files`) for a partial one — a scoped run can leave rows from
 * an earlier index behind, so the row count would overstate what a partial
 * answer actually includes. `include_set_files` is how many files the
 * repository contained when the partial index was written, so the ratio says
 * how much of the tree a partial answer covers. `anchors` lists the anchor
 * values the scoped runs were planned from.
 */
export interface IndexCoverage {
  coverage: IndexCoverageState;
  indexed_files: number;
  include_set_files: number;
  anchors: string[];
}

/** `meta` key: `"full"` (or absent) vs `"partial"`. */
export const META_COVERAGE_STATE = "index_coverage";
/** `meta` key: JSON array of anchor values the partial index was planned for. */
export const META_COVERAGE_ANCHORS = "index_coverage_anchors";
/** `meta` key: JSON array of every file the scoped plans covered. */
export const META_COVERAGE_FILES = "index_coverage_files";
/** `meta` key: include-set size at the last scoped run. */
export const META_COVERAGE_INCLUDE_SET = "index_coverage_include_set";

/**
 * A read that consumes the whole index found only partial (scoped) coverage.
 * Distinct class so transports can map it to a client error: the caller can
 * fix it with `codemap --full`, and nothing is broken on the server side.
 */
export class PartialIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PartialIndexError";
  }
}

/**
 * An index file that exists but cannot be read — locked by another process, or
 * damaged. Subclasses {@link PartialIndexError} so every transport answers the
 * same client-fixable refusal (exit 1 / 400) instead of a server fault, but it
 * never claims the index is partial: nothing is known about its coverage.
 */
export class UnreadableIndexError extends PartialIndexError {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "UnreadableIndexError";
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Read coverage from an open index; a database without `meta` reads as full.
 *
 * A file with none of the codemap tables is a fresh index — a read-only open of
 * a missing database leaves exactly that — so it reads as full with nothing
 * indexed. Every failed read propagates: a lock, a damaged file, or an index
 * missing the table it counts must never be mistaken for a complete one.
 */
export function readIndexCoverage(db: CodemapDatabase): IndexCoverage {
  if (!hasIndexTables(db)) {
    return {
      coverage: "full",
      indexed_files: 0,
      include_set_files: 0,
      anchors: [],
    };
  }
  const partial = readMeta(db, META_COVERAGE_STATE) === "partial";
  const indexed = countIndexedFiles(db);
  if (!partial) {
    return {
      coverage: "full",
      indexed_files: indexed,
      include_set_files: indexed,
      anchors: [],
    };
  }
  const includeSet = Number(readMeta(db, META_COVERAGE_INCLUDE_SET));
  const covered = readMetaArray(db, META_COVERAGE_FILES).length;
  return {
    coverage: "partial",
    indexed_files: covered,
    include_set_files:
      Number.isFinite(includeSet) && includeSet > 0 ? includeSet : covered,
    anchors: readMetaArray(db, META_COVERAGE_ANCHORS),
  };
}

/** Every file path a partial index claims to cover (empty for a full index). */
export function readCoveredFiles(db: CodemapDatabase): string[] {
  if (readMeta(db, META_COVERAGE_STATE) !== "partial") return [];
  return readMetaArray(db, META_COVERAGE_FILES);
}

/**
 * Record that the index now covers only the plan that was just applied.
 * Anchors and files union across scoped runs, so a second `affected` call keeps
 * the first one's coverage inside the same partial index.
 *
 * The union is intersected with the files the index still holds a row for: a
 * file an earlier run covered but this one could not read (unreadable, gone, or
 * failed to parse) lost its rows in the write, so keeping its claim would let a
 * `--no-auto-index` run answer from an index that has nothing for it.
 */
export function markPartialCoverage(
  db: CodemapDatabase,
  input: {
    anchors: readonly string[];
    files: readonly string[];
    includeSetFiles: number;
  },
): void {
  const anchors = union(
    readMetaArray(db, META_COVERAGE_ANCHORS),
    input.anchors,
  );
  const files = union(
    filesWithRows(db, readMetaArray(db, META_COVERAGE_FILES)),
    filesWithRows(db, input.files),
  );
  // One transaction: a reader must never see the marker without the counts
  // that say what it covers.
  db.transaction(() => {
    setMeta(db, META_COVERAGE_STATE, "partial");
    setMeta(db, META_COVERAGE_ANCHORS, JSON.stringify(anchors));
    setMeta(db, META_COVERAGE_FILES, JSON.stringify(files));
    setMeta(db, META_COVERAGE_INCLUDE_SET, String(input.includeSetFiles));
  })();
}

/**
 * Mark an index as partial before a scoped run writes its first row.
 *
 * An absent marker reads as `full`, so a scoped run interrupted after it
 * committed some rows would leave a database that every whole-index reader
 * trusts. The marker goes down first — with no files claimed yet — so the worst
 * an interrupted run leaves behind is a refusal, never a false complete answer.
 * A promoted run clears it through {@link markFullCoverage}. Anchors and the
 * include-set size describe the attempt; the covered files are added only once
 * the write confirms the rows.
 */
export function beginPartialCoverage(
  db: CodemapDatabase,
  input: { anchors: readonly string[]; includeSetFiles: number },
): void {
  if (readMeta(db, META_COVERAGE_STATE) !== undefined) return;
  db.transaction(() => {
    setMeta(db, META_COVERAGE_STATE, "partial");
    setMeta(db, META_COVERAGE_ANCHORS, JSON.stringify(input.anchors));
    setMeta(db, META_COVERAGE_FILES, JSON.stringify([]));
    setMeta(db, META_COVERAGE_INCLUDE_SET, String(input.includeSetFiles));
    // A targeted write stamps the commit; a failed scoped run must not leave
    // the index looking complete at HEAD either.
    deleteMeta(db, "last_indexed_commit");
  })();
}

/**
 * The subset of `candidates` the index holds a `files` row for. Chunked so a
 * large plan does not exceed SQLite's bound-parameter limit.
 */
export function filesWithRows(
  db: CodemapDatabase,
  candidates: readonly string[],
): string[] {
  if (candidates.length === 0) return [];
  const CHUNK = 500;
  const present = new Set<string>();
  for (let i = 0; i < candidates.length; i += CHUNK) {
    const batch = candidates.slice(i, i + CHUNK);
    const placeholders = batch.map(() => "?").join(",");
    for (const row of db
      .query<{ path: string }>(
        // Empty content_hash marks a placeholder row for a file that could
        // not be read (its parse_errors row needs a parent); such a file
        // has no indexed content and must not count as covered.
        `SELECT path FROM files WHERE path IN (${placeholders}) AND content_hash <> ''`,
      )
      .all(...batch)) {
      present.add(row.path);
    }
  }
  return candidates.filter((path) => present.has(path));
}

/** A full index covers the tree: drop the scoped bookkeeping. */
export function markFullCoverage(db: CodemapDatabase): void {
  setMeta(db, META_COVERAGE_STATE, "full");
  deleteMeta(db, META_COVERAGE_ANCHORS);
  deleteMeta(db, META_COVERAGE_FILES);
  deleteMeta(db, META_COVERAGE_INCLUDE_SET);
}

function readMeta(db: CodemapDatabase, key: string): string | undefined {
  // A database with no `meta` table is not a scoped index — but every other
  // failed read (a lock, a damaged file) must propagate: callers may never
  // degrade an unreadable index to `full`.
  if (!hasMetaTable(db)) return undefined;
  return getMeta(db, key);
}

/** Tables whose presence makes the file a codemap index rather than an empty one. */
const INDEX_TABLES: readonly string[] = ["files", "meta", "symbols"];

function hasIndexTables(db: CodemapDatabase): boolean {
  const placeholders = INDEX_TABLES.map(() => "?").join(", ");
  // `get()` returns `null` for no row (bun) or `undefined` (better-sqlite3).
  return Boolean(
    db
      .query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`,
      )
      .get(...INDEX_TABLES),
  );
}

function hasMetaTable(db: CodemapDatabase): boolean {
  return Boolean(
    db
      .query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
      )
      .get(),
  );
}

function readMetaArray(db: CodemapDatabase, key: string): string[] {
  const raw = readMeta(db, key);
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function countIndexedFiles(db: CodemapDatabase): number {
  // A failed count propagates: the caller cannot tell "no files" from "could
  // not read", and a whole-index reader must never answer from the guess.
  const row = db.query<{ n: number }>("SELECT count(*) AS n FROM files").get();
  return row?.n ?? 0;
}

function union(current: readonly string[], added: readonly string[]): string[] {
  const seen = new Set(current);
  const out = [...current];
  for (const value of added) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
