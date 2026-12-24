import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { CodemapDatabase } from "../db";
import { createProjectPathNormalizer, lazyKnownPaths } from "../repo-paths";
import { resolveConfinedPayloadPath } from "./ingest-payload-path";

export interface CoverageRow {
  file_path: string;
  line: number;
  hit_count: number;
  column?: number;
  end_line?: number;
}

export interface ReportedFunction {
  file_path: string;
  name: string;
  line: number;
  column?: number;
  end_line?: number;
  calls?: number;
}

export const MODULE_ROW = "<module>";

export type CoverageFormat = "istanbul" | "lcov" | "v8";

export interface IngestResult {
  ingested: { symbols: number; files: number };
  skipped: {
    unmatched_files: number;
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
  sourcePath: string;
  refusedOutsideRootPaths?: string[];
}

export function upsertCoverageRows(opts: UpsertOpts): IngestResult {
  const { db, projectRoot, rows, format, sourcePath } = opts;

  const filesSeen = new Set<string>();
  const filesUnmatched = new Set<string>();
  const filesOutsideRoot = new Set<string>();
  for (const refused of opts.refusedOutsideRootPaths ?? []) {
    filesOutsideRoot.add(refused);
    filesUnmatched.add(refused);
  }
  const knownPaths = lazyKnownPaths((candidate) => {
    const row = db.query("SELECT 1 FROM files WHERE path = ?").get(candidate);
    return row !== undefined && row !== null;
  });
  const normalize = createProjectPathNormalizer(projectRoot, { knownPaths });
  const normalised: CoverageRow[] = [];
  for (const row of rows) {
    const rel = normalize(row.file_path);
    if (rel.startsWith("..")) {
      filesUnmatched.add(row.file_path);
      filesOutsideRoot.add(row.file_path);
      continue;
    }
    if (!knownPaths.has(rel)) {
      filesUnmatched.add(row.file_path);
      continue;
    }
    normalised.push({ ...row, file_path: rel });
    filesSeen.add(rel);
  }

  // Using a string key keeps the aggregation O(1) per row.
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
    const rel = normalize(fn.file_path);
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
      if (fn.line_start > row.line) break;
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
    if (row.hit_count > 0 && best?.reported?.calls !== 0) {
      bucket.hit_statements++;
    }
  }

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
  sourcePath: string;
}

export function ingestIstanbul(opts: ParserOpts): IngestResult {
  const { payload, sourcePath, ...rest } = opts;
  const rows: CoverageRow[] = [];
  const functions: ReportedFunction[] = [];
  for (const [absPath, file] of Object.entries(payload)) {
    if (!file?.statementMap || !file?.s) continue;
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

interface LcovParserOpts {
  db: CodemapDatabase;
  projectRoot: string;
  payload: string;
  sourcePath: string;
}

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
  }
  return upsertCoverageRows({
    ...rest,
    rows,
    functions,
    format: "lcov",
    sourcePath,
  });
}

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
  scripts: V8ScriptCoverage[];
  sourcePath: string;
}

export function ingestV8(opts: V8ParserOpts): IngestResult {
  const { scripts, sourcePath, projectRoot, ...rest } = opts;
  const rows: CoverageRow[] = [];
  const refusedOutsideRoot: string[] = [];

  const scriptsByUrl = new Map<string, V8ScriptCoverage[]>();
  for (const script of scripts) {
    if (!script?.url) continue;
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
      continue;
    }

    const lineOffsets = buildLineOffsets(source);
    // oxlint-disable-next-line no-new-array -- one slot per line, set only where V8 reports a hit
    const lineHits: (number | undefined)[] = new Array(lineOffsets.length + 1);

    for (const script of urlScripts) {
      // oxlint-disable-next-line no-new-array -- one slot per line, set only where V8 reports a hit
      const scriptHits: (number | undefined)[] = new Array(
        lineOffsets.length + 1,
      );
      const ranges = (script.functions ?? []).flatMap((fn) => fn.ranges ?? []);
      ranges.sort(
        (a, b) => b.endOffset - b.startOffset - (a.endOffset - a.startOffset),
      );
      for (const range of ranges) {
        const startLine = offsetToLine(lineOffsets, range.startOffset);
        const endLine = offsetToLine(
          lineOffsets,
          Math.min(range.endOffset, source.length) - 1,
        );
        for (let line = startLine; line <= endLine; line++) {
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

function buildLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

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
