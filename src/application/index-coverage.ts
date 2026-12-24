import { deleteMeta, getMeta, setMeta } from "../db";
import type { CodemapDatabase } from "../db";

/**
 * Whether the persistent index holds every included file (`full`) or only the
 * files a scoped plan covered (`partial`).
 */
export type IndexCoverageState = "full" | "partial";

/**
 * `indexed_files` is how many files the index covers. `include_set_files` is how
 * many files the repository contained when a partial index was written, so the
 * ratio says how much of the tree a partial answer covers. `anchors` lists the
 * anchor values the scoped runs were planned from.
 */
export interface IndexCoverage {
  coverage: IndexCoverageState;
  indexed_files: number;
  include_set_files: number;
  anchors: string[];
}

export const META_COVERAGE_STATE = "index_coverage";
export const META_COVERAGE_ANCHORS = "index_coverage_anchors";
export const META_COVERAGE_FILES = "index_coverage_files";
export const META_COVERAGE_INCLUDE_SET = "index_coverage_include_set";

export class PartialIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PartialIndexError";
  }
}

/** Subclasses {@link PartialIndexError} so every transport answers the same client-fixable refusal. */
export class UnreadableIndexError extends PartialIndexError {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "UnreadableIndexError";
    if (cause !== undefined) this.cause = cause;
  }
}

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

export function readCoveredFiles(db: CodemapDatabase): string[] {
  if (readMeta(db, META_COVERAGE_STATE) !== "partial") return [];
  return readMetaArray(db, META_COVERAGE_FILES);
}

/**
 * The union is intersected with the files the index still holds a row for: a
 * file this one could not read lost its rows in the write.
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
  db.transaction(() => {
    setMeta(db, META_COVERAGE_STATE, "partial");
    setMeta(db, META_COVERAGE_ANCHORS, JSON.stringify(anchors));
    setMeta(db, META_COVERAGE_FILES, JSON.stringify(files));
    setMeta(db, META_COVERAGE_INCLUDE_SET, String(input.includeSetFiles));
  })();
}

/**
 * An absent marker reads as `full`, so a scoped run interrupted after it
 * committed some rows would leave a database that every whole-index reader
 * trusts. The marker goes down first.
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
        `SELECT path FROM files WHERE path IN (${placeholders})`,
      )
      .all(...batch)) {
      present.add(row.path);
    }
  }
  return candidates.filter((path) => present.has(path));
}

export function markFullCoverage(db: CodemapDatabase): void {
  setMeta(db, META_COVERAGE_STATE, "full");
  deleteMeta(db, META_COVERAGE_ANCHORS);
  deleteMeta(db, META_COVERAGE_FILES);
  deleteMeta(db, META_COVERAGE_INCLUDE_SET);
}

export function readMeta(db: CodemapDatabase, key: string): string | undefined {
  // A database with no `meta` table is not a scoped index — but every other
  // failed read (a lock, a damaged file) must propagate: callers may never
  // degrade an unreadable index to `full`.
  if (!hasMetaTable(db)) return undefined;
  return getMeta(db, key);
}

const INDEX_TABLES: readonly string[] = ["files", "meta", "symbols"];

export function hasIndexTables(db: CodemapDatabase): boolean {
  const placeholders = INDEX_TABLES.map(() => "?").join(", ");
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
