import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { CodemapDatabase } from "../db";
import { resolveConfinedPayloadPath } from "./ingest-payload-path";
import { toProjectRelative } from "./validate-engine";

/**
 * One coverage data point — a single executable statement after the parser
 * front-end (Istanbul or LCOV) has normalised its source format. The engine
 * is format-agnostic from this point on.
 *
 * `line` is the source-text line where the statement begins (1-indexed,
 * matches `symbols.line_start`). `hit_count` is the number of times the
 * statement was executed; `0` means uncovered. `column` and `end_line` are
 * there when the format says where a statement starts and ends (Istanbul).
 */
export interface CoverageRow {
  file_path: string;
  line: number;
  hit_count: number;
  column?: number;
  end_line?: number;
}

/**
 * A function as the report lists it: Istanbul `fnMap` says where it starts and
 * ends, LCOV `FN` / `FNDA` how often it was called.
 */
export interface ReportedFunction {
  file_path: string;
  name: string;
  line: number;
  column?: number;
  end_line?: number;
  calls?: number;
}

/** `coverage.name` of the statements of a file that no function contains. */
export const MODULE_ROW = "<module>";

/** Source format detected by the CLI auto-detector. */
export type CoverageFormat = "istanbul" | "lcov" | "v8";

export interface IngestResult {
  ingested: { symbols: number; files: number };
  skipped: {
    unmatched_files: number;
    /**
     * Payload-named paths withheld because they resolve outside the project
     * root (`../`, an absolute path elsewhere, or a symlink out of the root).
     * Counted before any read, so their contents never reach the process; a
     * subset of `unmatched_files` — they map to no indexed file either way.
     */
    outside_root: number;
  };
  pruned_orphans: number;
  format: CoverageFormat;
}

interface UpsertOpts {
  db: CodemapDatabase;
  projectRoot: string;
  rows: CoverageRow[];
  functions?: ReportedFunction[];
  format: CoverageFormat;
  /** Absolute path of the source artifact, recorded in `meta` for freshness checks. */
  sourcePath: string;
  /**
   * Payload-named paths a parser refused to read because they resolve outside
   * the project root (V8 `script.url`s, which are opened). Reported as
   * `skipped.outside_root` and `skipped.unmatched_files` — a refused path
   * never becomes a {@link CoverageRow}, so it cannot be counted there.
   */
  refusedOutsideRootPaths?: string[];
}

/**
 * Format-agnostic write path. Maps every {@link CoverageRow} to the innermost
 * function or method that contains it, else to `<module>`, aggregates per
 * `(file_path, name, line_start)`, upserts into `coverage`, writes the three
 * `coverage_last_ingested_*` meta keys, and runs the orphan-cleanup DELETE.
 *
 * Pure with respect to filesystem and process state — every side effect is a
 * `db.run` against the in-memory or on-disk SQLite handle the caller passed.
 */
export function upsertCoverageRows(opts: UpsertOpts): IngestResult {
  const { db, projectRoot, rows, format, sourcePath } = opts;

  // Normalise paths once up-front. Istanbul writes absolute paths;
  // toProjectRelative reuses the same projection validate-engine ships (D8).
  // Drop rows whose normalised path escapes the project root (relative path
  // would start with `..`) — they get tracked in `skipped.unmatched_files` and
  // in `skipped.outside_root`, since a payload named a path the index cannot
  // hold.
  const filesSeen = new Set<string>();
  const filesUnmatched = new Set<string>();
  const filesOutsideRoot = new Set<string>();
  // A parser that had to refuse a read (V8 `script.url`) reports the path
  // instead of a row: it still counts as a payload-named path the index cannot
  // hold, and as a path outside the root.
  for (const refused of opts.refusedOutsideRootPaths ?? []) {
    filesOutsideRoot.add(refused);
    filesUnmatched.add(refused);
  }
  const normalised: CoverageRow[] = [];
  for (const row of rows) {
    const rel = toProjectRelative(projectRoot, row.file_path);
    if (rel.startsWith("..")) {
      filesUnmatched.add(row.file_path);
      filesOutsideRoot.add(row.file_path);
      continue;
    }
    normalised.push({ ...row, file_path: rel });
    filesSeen.add(rel);
  }

  // Inner aggregator: (file_path, name, line_start) → {hit, total}.
  // Using a string key keeps the aggregation O(1) per row without spilling
  // to a nested Map.
  interface SymbolBucket {
    file_path: string;
    name: string;
    line_start: number;
    hit_statements: number;
    total_statements: number;
  }
  const buckets = new Map<string, SymbolBucket>();

  const reportedByFile = new Map<string, ReportedFunction[]>();
  for (const fn of opts.functions ?? []) {
    const rel = toProjectRelative(projectRoot, fn.file_path);
    const list = reportedByFile.get(rel);
    if (list) list.push(fn);
    else reportedByFile.set(rel, [fn]);
  }

  const functionsByFile = new Map<string, FunctionRange[]>();

  function loadFunctions(file_path: string): FunctionRange[] {
    let cached = functionsByFile.get(file_path);
    if (cached) return cached;
    const reported = reportedByFile.get(file_path) ?? [];
    cached = (
      db
        .query<{ name: string; line_start: number; line_end: number }>(
          `SELECT name, line_start, line_end FROM symbols
           WHERE file_path = ? AND body_line_count IS NOT NULL
           ORDER BY line_start ASC`,
        )
        .all(file_path) ?? []
    ).map((fn) => ({ ...fn, reported: findReported(fn, reported) }));
    functionsByFile.set(file_path, cached);
    return cached;
  }

  for (const row of normalised) {
    let best: FunctionRange | undefined;
    for (const fn of loadFunctions(row.file_path)) {
      if (fn.line_start > row.line) break; // ORDER BY line_start ASC: nothing further can enclose
      if (fn.line_end < row.line || createsFunction(row, fn.reported)) continue;
      if (
        !best ||
        fn.line_end - fn.line_start < best.line_end - best.line_start
      )
        best = fn;
    }
    const name = best?.name ?? MODULE_ROW;
    const line_start = best?.line_start ?? 0;
    const key = `${row.file_path}\u0000${name}\u0000${line_start}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        file_path: row.file_path,
        name,
        line_start,
        hit_statements: 0,
        total_statements: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.total_statements++;
    // A line has no column: in a function that never ran, what ran on its
    // first line is the statement that created it.
    if (row.hit_count > 0 && best?.reported?.calls !== 0) {
      bucket.hit_statements++;
    }
  }

  // Single transaction: clear every existing coverage row for the files
  // we're ingesting (a re-ingest is a full replace per file, not a merge),
  // then bulk-insert the new aggregates. Idempotent across re-runs.
  let pruned = 0;
  const persist = db.transaction(() => {
    for (const file_path of filesSeen) {
      db.run("DELETE FROM coverage WHERE file_path = ?", [file_path]);
    }
    for (const bucket of buckets.values()) {
      // total = 0 → coverage_pct NULL (D5 edge); "untested" and "no testable
      // code" are different signals — never collapse to 0.
      const pct =
        bucket.total_statements > 0
          ? (bucket.hit_statements / bucket.total_statements) * 100
          : null;
      db.run(
        `INSERT INTO coverage
          (file_path, name, line_start, coverage_pct, hit_statements, total_statements)
          VALUES (?, ?, ?, ?, ?, ?)`,
        [
          bucket.file_path,
          bucket.name,
          bucket.line_start,
          pct,
          bucket.hit_statements,
          bucket.total_statements,
        ],
      );
    }

    // Orphan cleanup (D6) — files that no longer exist in the project drop
    // their coverage rows. Lives at the end of every ingest so the
    // natural-key trade-off (no FK / CASCADE) doesn't accumulate dead rows.
    const beforeOrphans = (
      db.query<{ n: number }>("SELECT COUNT(*) AS n FROM coverage").get() as {
        n: number;
      }
    ).n;
    db.run(
      "DELETE FROM coverage WHERE file_path NOT IN (SELECT path FROM files)",
    );
    const afterOrphans = (
      db.query<{ n: number }>("SELECT COUNT(*) AS n FROM coverage").get() as {
        n: number;
      }
    ).n;
    pruned = beforeOrphans - afterOrphans;

    // Meta keys (single ingest at a time, so per-row `source` would be
    // denormalisation noise — D plan).
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
      "coverage_last_ingested_at",
      String(Date.now()),
    ]);
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
      "coverage_last_ingested_path",
      sourcePath,
    ]);
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
      "coverage_last_ingested_format",
      format,
    ]);
  });
  persist();

  return {
    ingested: {
      symbols: [...buckets.values()].filter((b) => b.name !== MODULE_ROW)
        .length,
      files: filesSeen.size,
    },
    skipped: {
      unmatched_files: filesUnmatched.size,
      outside_root: filesOutsideRoot.size,
    },
    pruned_orphans: pruned,
    format,
  };
}

interface FunctionRange {
  name: string;
  line_start: number;
  line_end: number;
  reported: ReportedFunction | undefined;
}

/**
 * The report's entry for an indexed function: the one with its name, else the
 * first that starts inside it (arrows are anonymous in a report).
 */
function findReported(
  fn: { name: string; line_start: number; line_end: number },
  reported: readonly ReportedFunction[],
): ReportedFunction | undefined {
  const inside = reported.filter(
    (r) =>
      r.line >= fn.line_start &&
      r.line <= fn.line_end &&
      (r.end_line === undefined || r.end_line === fn.line_end),
  );
  const named = inside.filter((r) => r.name === fn.name);
  return (named.length > 0 ? named : inside).sort(
    (a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0),
  )[0];
}

/** A statement around all of a function's code, such as `const f = () => {}`. */
function createsFunction(
  statement: CoverageRow,
  fn: ReportedFunction | undefined,
): boolean {
  if (statement.column === undefined || fn?.column === undefined) return false;
  return (
    (statement.line < fn.line ||
      (statement.line === fn.line && statement.column <= fn.column)) &&
    (statement.end_line ?? statement.line) >= (fn.end_line ?? fn.line)
  );
}

/* ------------------------------------------------------------------ */
/* Istanbul JSON parser                                                */
/* ------------------------------------------------------------------ */

/**
 * Subset of Istanbul's `coverage-final.json` shape we read. Everything we
 * don't need (branchMap / inputSourceMap / hash) is left untyped
 * so the file format can grow without churning this signature.
 *
 * Statement counts (`s`) are keyed by the same string indices as
 * `statementMap`; each value is the times-executed count for that statement.
 */
export interface IstanbulFileCoverage {
  path?: string;
  statementMap: Record<string, IstanbulLocation>;
  s: Record<string, number>;
  fnMap?: Record<
    string,
    { name: string; decl?: IstanbulLocation; loc?: IstanbulLocation }
  >;
}

interface IstanbulLocation {
  start: { line: number; column: number };
  end: { line: number; column: number };
}

export type IstanbulPayload = Record<string, IstanbulFileCoverage>;

interface ParserOpts {
  db: CodemapDatabase;
  projectRoot: string;
  payload: IstanbulPayload;
  /** Absolute path the CLI read the JSON from; threaded into `meta`. */
  sourcePath: string;
}

/**
 * Parse an Istanbul payload and dispatch to {@link upsertCoverageRows}. The
 * Istanbul shape is keyed by absolute file path; the inner `path` field
 * (when present) takes precedence over the key (handles webpack-style
 * symlinked paths).
 */
export function ingestIstanbul(opts: ParserOpts): IngestResult {
  const { payload, sourcePath, ...rest } = opts;
  const rows: CoverageRow[] = [];
  const functions: ReportedFunction[] = [];
  for (const [absPath, file] of Object.entries(payload)) {
    if (!file?.statementMap || !file?.s) continue; // tolerate malformed entries
    const file_path = file.path ?? absPath;
    for (const fn of Object.values(file.fnMap ?? {})) {
      if (!fn.decl?.start || !fn.loc?.end) continue;
      functions.push({
        file_path,
        name: fn.name,
        line: fn.decl.start.line,
        column: fn.decl.start.column,
        end_line: fn.loc.end.line,
      });
    }
    for (const [stmtId, location] of Object.entries(file.statementMap)) {
      const hit = file.s[stmtId];
      if (hit === undefined) continue;
      rows.push({
        file_path,
        line: location.start.line,
        column: location.start.column,
        end_line: location.end?.line,
        hit_count: hit,
      });
    }
  }
  return upsertCoverageRows({
    ...rest,
    rows,
    functions,
    format: "istanbul",
    sourcePath,
  });
}

/* ------------------------------------------------------------------ */
/* LCOV parser                                                         */
/* ------------------------------------------------------------------ */

interface LcovParserOpts {
  db: CodemapDatabase;
  projectRoot: string;
  /** Raw LCOV text (read by the CLI from `lcov.info`). */
  payload: string;
  sourcePath: string;
}

/**
 * Parse an LCOV record stream and dispatch to {@link upsertCoverageRows}.
 *
 * Recognised lines (everything else — `TN:` / `FNF:` / `FNH:` / `BRDA:` /
 * `BRF:` / `BRH:` / `LF:` / `LH:` — is ignored):
 * - `SF:<path>` — start of a file record; sets the "current file"
 * - `DA:<line>,<exec_count>[,<checksum>]` — one statement per record
 * - `FN:<line>,[<end>,]<name>` and `FNDA:<calls>,<name>` — functions
 * - `end_of_record` — closes the current file record
 *
 * Throws when a `DA:` line appears outside an `SF:` block (malformed
 * LCOV — the file would have nowhere to attach to). Missing
 * `end_of_record` is tolerated (the last block flushes implicitly when
 * the next `SF:` arrives or the input ends).
 */
export function ingestLcov(opts: LcovParserOpts): IngestResult {
  const { payload, sourcePath, ...rest } = opts;
  const rows: CoverageRow[] = [];
  const functions: ReportedFunction[] = [];
  let uncounted = new Map<string, ReportedFunction[]>();
  let currentFile: string | undefined;
  let lineNumber = 0;
  for (const rawLine of payload.split(/\r?\n/)) {
    lineNumber++;
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("SF:")) {
      currentFile = line.slice(3);
      uncounted = new Map();
      continue;
    }
    const declared = /^FN:(\d+),(?:\d+,)?(.*)$/.exec(line);
    if (declared && currentFile) {
      const name = declared[2]!;
      const fn = { file_path: currentFile, name, line: Number(declared[1]) };
      functions.push(fn);
      uncounted.set(name, [...(uncounted.get(name) ?? []), fn]);
      continue;
    }
    const counted = /^FNDA:(\d+),(.*)$/.exec(line);
    if (counted) {
      const fn = uncounted.get(counted[2]!)?.shift();
      if (fn) fn.calls = Number(counted[1]);
      continue;
    }
    if (line === "end_of_record") {
      currentFile = undefined;
      continue;
    }
    if (line.startsWith("DA:")) {
      if (!currentFile) {
        throw new Error(
          `LCOV parse error at line ${lineNumber}: DA: record outside SF: block`,
        );
      }
      // DA:<line>,<count>[,<checksum>]
      const parts = line.slice(3).split(",");
      const lineNum = Number.parseInt(parts[0] ?? "", 10);
      const hitCount = Number.parseInt(parts[1] ?? "", 10);
      if (!Number.isFinite(lineNum) || !Number.isFinite(hitCount)) continue;
      rows.push({
        file_path: currentFile,
        line: lineNum,
        hit_count: hitCount,
      });
    }
    // Everything else (TN:, BRDA:, etc.) silently skipped.
  }
  return upsertCoverageRows({
    ...rest,
    rows,
    functions,
    format: "lcov",
    sourcePath,
  });
}

/* ------------------------------------------------------------------ */
/* V8 runtime coverage parser                                          */
/* ------------------------------------------------------------------ */

/**
 * Subset of V8's coverage protocol shape (`NODE_V8_COVERAGE=...` per-process dump).
 * `ranges` carry byte offsets, NOT lines; with `isBlockCoverage: true` the outer
 * range is function-level and inner ranges are nested basic blocks.
 */
export interface V8FunctionCoverage {
  functionName: string;
  isBlockCoverage: boolean;
  ranges: Array<{
    startOffset: number;
    endOffset: number;
    count: number;
  }>;
}

export interface V8ScriptCoverage {
  scriptId: string;
  url: string;
  functions: V8FunctionCoverage[];
}

export interface V8CoveragePayload {
  result: V8ScriptCoverage[];
}

interface V8ParserOpts {
  db: CodemapDatabase;
  projectRoot: string;
  /** All `result` entries merged from every `coverage-*.json` in the dir. */
  scripts: V8ScriptCoverage[];
  /** Absolute path of the directory; threaded into `meta`. */
  sourcePath: string;
}

/**
 * Parse merged V8 ScriptCoverage entries and dispatch to {@link upsertCoverageRows}.
 * Per-line hit counts: walk each function's ranges largest→smallest, last write
 * wins → innermost-wins semantics matching V8's documented model.
 *
 * Every `file://` `script.url` is a path the *payload* named — untrusted
 * whenever the dump was written by an agent (MCP / HTTP `apply` tools write
 * files) or committed to the repo. Each one is confined to the project root
 * before `readFileSync` on every transport: a script outside the root maps to
 * no indexed file, so reading it can only leak bytes or waste I/O. Escapes are
 * skipped and counted in `skipped.outside_root`.
 */
export function ingestV8(opts: V8ParserOpts): IngestResult {
  const { scripts, sourcePath, projectRoot, ...rest } = opts;
  const rows: CoverageRow[] = [];
  /** Paths the payload named that the root does not contain; never opened. */
  const refusedOutsideRoot: string[] = [];

  // Group by URL so duplicate dumps (multi-process test run) merge before
  // emit; otherwise upsert would inflate `total_statements`.
  const scriptsByUrl = new Map<string, V8ScriptCoverage[]>();
  for (const script of scripts) {
    if (!script?.url) continue;
    // V8 reports `node:internal/...`, `evalmachine.<anonymous>`, etc.
    if (!script.url.startsWith("file://")) continue;
    const list = scriptsByUrl.get(script.url) ?? [];
    list.push(script);
    scriptsByUrl.set(script.url, list);
  }

  for (const [url, urlScripts] of scriptsByUrl) {
    let target: string;
    try {
      target = fileURLToPath(url);
    } catch {
      continue;
    }
    // Content-named path: `script.url` comes from the dump, not from the
    // caller. `resolveConfinedPayloadPath` applies the same string / symlink /
    // realpath checks `validate` uses, on every transport.
    const confined = resolveConfinedPayloadPath(projectRoot, target);
    if (!confined.ok) {
      refusedOutsideRoot.push(target);
      continue;
    }
    const absPath = confined.absPath;
    let source: string;
    try {
      source = readFileSync(absPath, "utf-8");
    } catch {
      // File deleted between test run and ingest; upsertCoverageRows would
      // also surface this as `unmatched_files` if we'd let it through.
      continue;
    }

    const lineOffsets = buildLineOffsets(source);
    // oxlint-disable-next-line no-new-array -- one slot per line, set only where V8 reports a hit
    const lineHits: (number | undefined)[] = new Array(lineOffsets.length + 1);

    for (const script of urlScripts) {
      // Per-script innermost-wins, cross-script `Math.max` merge — a
      // process that didn't hit a line must NOT zero out another's count.
      // oxlint-disable-next-line no-new-array -- one slot per line, set only where V8 reports a hit
      const scriptHits: (number | undefined)[] = new Array(
        lineOffsets.length + 1,
      );
      // V8 may emit nested functions as separate entries; innermost-wins must be
      // global across all ranges, not per FunctionCoverage iteration order.
      const ranges = (script.functions ?? []).flatMap((fn) => fn.ranges ?? []);
      ranges.sort(
        (a, b) => b.endOffset - b.startOffset - (a.endOffset - a.startOffset),
      );
      for (const range of ranges) {
        const startLine = offsetToLine(lineOffsets, range.startOffset);
        // `endOffset` is exclusive, and Node's type stripping appends a
        // sourceURL comment, so a script's range can run past the file.
        const endLine = offsetToLine(
          lineOffsets,
          Math.min(range.endOffset, source.length) - 1,
        );
        for (let line = startLine; line <= endLine; line++) {
          // Innermost-wins: last write is the smallest range.
          scriptHits[line] = range.count;
        }
      }
      for (let line = 1; line < scriptHits.length; line++) {
        const hit = scriptHits[line];
        if (hit === undefined) continue;
        lineHits[line] = Math.max(lineHits[line] ?? 0, hit);
      }
    }

    for (let line = 1; line < lineHits.length; line++) {
      const hit = lineHits[line];
      if (hit === undefined) continue;
      rows.push({ file_path: absPath, line, hit_count: hit });
    }
  }

  return upsertCoverageRows({
    ...rest,
    projectRoot,
    rows,
    format: "v8",
    sourcePath,
    refusedOutsideRootPaths: refusedOutsideRoot,
  });
}

/**
 * `offsets[i]` = UTF-16 code-unit position where line `i + 1` starts —
 * matches V8's source-offset units (Chrome DevTools `Profiler.CoverageRange`
 * spec); no UTF-8 byte conversion needed.
 */
function buildLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

/** Binary search → 1-indexed line containing `offset`. */
function offsetToLine(lineOffsets: number[], offset: number): number {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (lineOffsets[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}
