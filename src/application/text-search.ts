import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { extname } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { closeDb, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { createDiskSpelling } from "../disk-spelling";
import { formatCount } from "../format-count";
import { hashContent } from "../hash";
import { indexablePathStat } from "../path-containment";
import { openCodemapDatabase } from "../sqlite-db";
import { isBundledFile } from "./bundled-files";
import { createSymbolLookup, hasFunctions } from "./enclosing-symbols";
import type { EnclosingSymbol } from "./enclosing-symbols";
import {
  chooseHits,
  countOf,
  countSections,
  SECTIONS,
} from "./text-search-choice";
import {
  createFileReader,
  isCode,
  listSearchFiles,
  sectionOf,
} from "./text-search-files";
import type { SearchSection } from "./text-search-files";
import { compilePattern } from "./text-search-pattern";
import type { PatternRequest, TextPattern } from "./text-search-pattern";

export interface SearchRequest extends PatternRequest {
  inPath?: string | undefined;
  only?: SearchSection | undefined;
  context?: number | undefined;
  limit?: number | undefined;
  files?: readonly string[] | undefined;
  allowNoFiles?: boolean | undefined;
  asRows?: boolean | undefined;
}

export interface SearchHit {
  file_path: string;
  line_start: number;
  column_start: number;
  column_end: number;
  text: string;
  cut?: { column_start: number; line_length: number };
  section: SearchSection;
  symbol: EnclosingSymbol | null;
  before?: string[];
  after?: string[];
  more_in_symbol?: { lines: number; first_lines: number[] };
}

export interface SearchCount {
  lines: number;
  files: number;
}

export interface SearchSectionCount extends SearchCount {
  section: SearchSection;
  not_shown: SearchCount & { folders: ({ folder: string } & SearchCount)[] };
}

export interface SearchResult extends SearchCount {
  shown: number;
  sections: SearchSectionCount[];
  hits: SearchHit[];
  searched_files: number;
  any_case?: SearchCount;
  left_out: {
    binary: number;
    repositories: string[];
    links: string[];
    pipes: string[];
    generated: string[];
    too_big: string[];
    unreadable: string[];
    not_utf8: string[];
    too_slow: string[];
  };
  unparsed: string[];
  languages_without_functions: string[];
  hashes?: Map<string, string>;
}

export interface FoundFile {
  path: string;
  lines: number;
  section: SearchSection;
}

export type OnMatching = (path: string | undefined) => void;

export interface SearchLimits {
  lines: number;
  characters?: number;
}

export interface SearchOptions {
  tooSlow?: readonly string[] | undefined;
  onMatching?: OnMatching | undefined;
  limits?: SearchLimits | undefined;
}

export function searchFiles(
  config: ResolvedCodemapConfig,
  request: SearchRequest,
  { tooSlow = [], onMatching, limits }: SearchOptions = {},
): SearchResult {
  const pattern = compilePattern(request);
  const paths = listSearchFiles(config, request).filter(
    (path) => !tooSlow.includes(path),
  );
  const { found, searched, left_out } = scanFiles(
    config,
    paths,
    pattern,
    onMatching,
  );
  const nameHits = (db: CodemapDatabase | undefined) =>
    chooseAndName(config, request, found, db, pattern, {
      onMatching,
      limits,
    });
  return {
    ...withIndex(found.size > 0 ? config.databasePath : undefined, nameHits),
    searched_files: searched,
    ...(found.size === 0 && countInAnyCase(config, request, paths)),
    left_out: { ...left_out, too_slow: [...tooSlow] },
  };
}

function chooseAndName(
  config: ResolvedCodemapConfig,
  request: SearchRequest,
  found: ReadonlyMap<string, number>,
  db: CodemapDatabase | undefined,
  pattern: TextPattern,
  { onMatching, limits }: SearchOptions,
) {
  const tests = db ? readIndexedTests(db, found) : new Set<string>();
  const files = [...found].map(([path, lines]) => ({
    path,
    lines,
    section: sectionOf(path, tests),
  }));
  const asked = SECTIONS.filter(
    (section) => request.only === undefined || request.only === section,
  );
  const counted = countOf(
    files.filter(({ section }) => asked.includes(section)),
  );
  if (limits) assertAnswerFits(counted.lines, request, limits);
  const reader = createHitReader(config.root, db, request, pattern, {
    onMatching,
    limits,
  });
  const hits = chooseHits(files, asked, request.limit, reader.readHits);
  const withoutFunctions = hits
    .map(({ file_path }) => file_path)
    .filter((path) => isCode(path) && !hasFunctions(path));
  return {
    ...counted,
    shown: hits.length,
    sections: countSections(files, hits),
    hits,
    unparsed: reader.unparsed,
    ...(request.asRows && { hashes: reader.hashes }),
    languages_without_functions: [
      ...new Set(withoutFunctions.map((path) => extname(path))),
    ].sort(),
  };
}

function assertAnswerFits(
  found: number,
  { limit, context = 0, asRows }: SearchRequest,
  { lines: maxLines }: SearchLimits,
): void {
  const alwaysShown = 1;
  const asked = limit === -1 ? found : (limit ?? alwaysShown);
  const hits = Math.min(asked, found);
  const lines = hits * (1 + 2 * context);
  if (lines <= maxLines) return;
  const [many, most] = [lines, maxLines].map(formatCount);
  if (asRows) throw tooManyHits(`${many} lines have the text`, `${most} lines`);
  throw new Error(
    `${many} lines are too many for one answer, at most ${most}. Set a lower "limit" or "context", or narrow with "in" or "only".`,
  );
}

const tooManyHits = (found: string, most: string): Error =>
  new Error(
    `${found}, too much for \`hits\` on a server: at most ${most}. Narrow it with "in", "whole_word" or a longer text. The command line has no limit.`,
  );

/** External: SQLite throws for a damaged file; the project's files still have the answer. */
function withIndex<T>(
  path: string | undefined,
  use: (db: CodemapDatabase | undefined) => T,
): T {
  if (path === undefined || !existsSync(path)) return use(undefined);
  let db: CodemapDatabase | undefined;
  try {
    db = openCodemapDatabase(path, true);
    if (isCurrent(db)) return use(db);
  } catch {
    return use(undefined);
  } finally {
    if (db) closeDb(db, { readonly: true });
  }
  return use(undefined);
}

function isCurrent(db: CodemapDatabase): boolean {
  const hasFiles = db
    .query("SELECT 1 FROM sqlite_schema WHERE name = 'test_files'")
    .get();
  return Boolean(hasFiles) && !schemaNeedsRebuild(db);
}

function scanFiles(
  config: ResolvedCodemapConfig,
  paths: readonly string[],
  pattern: TextPattern,
  onMatching?: OnMatching,
) {
  const { root } = config;
  const read = createFileReader(root);
  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  const safeDirs = new Set<string>();
  const found = new Map<string, number>();
  const left_out = {
    binary: 0,
    repositories: [] as string[],
    links: [] as string[],
    pipes: [] as string[],
    generated: [] as string[],
    too_big: [] as string[],
    unreadable: [] as string[],
    not_utf8: [] as string[],
  };
  let searched = 0;
  for (const listed of paths) {
    const file = read(listed);
    if ("problem" in file) {
      if (file.problem === "binary") left_out.binary++;
      else if (file.problem !== "missing") left_out[file.problem].push(listed);
      continue;
    }
    searched++;
    if (pattern.isBeyondAscii && !isUtf8(file.bytes)) {
      left_out.not_utf8.push(listed);
    }
    onMatching?.(listed);
    const lines = countLines(file.bytes, pattern);
    onMatching?.(undefined);
    if (lines === 0) continue;
    const path = spell(listed);
    if (!indexablePathStat(root, path, safeDirs)?.isFile()) continue;
    if (isBundledFile(config, path)) left_out.generated.push(path);
    else found.set(path, lines);
  }
  return { found, searched, left_out };
}

function countLines(bytes: Buffer, pattern: TextPattern): number {
  let text: string | undefined;
  const decode = () => (text ??= bytes.toString("utf8"));
  if (!pattern.mayMatch(bytes, decode)) return 0;
  let count = 0;
  for (const line of splitLines(decode())) {
    if (pattern.findIn(line) !== undefined) count++;
  }
  return count;
}

function splitLines(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function countInAnyCase(
  config: ResolvedCodemapConfig,
  request: SearchRequest,
  paths: readonly string[],
): { any_case: SearchCount } | undefined {
  if (request.regex || request.ignoreCase || request.asRows) return undefined;
  const pattern = compilePattern({ ...request, ignoreCase: true });
  const found = [...scanFiles(config, paths, pattern).found.values()];
  if (found.length === 0) return undefined;
  return { any_case: countOf(found.map((lines) => ({ lines }))) };
}

function readIndexedTests(
  db: CodemapDatabase,
  found: ReadonlyMap<string, number>,
): Set<string> {
  const rows = db
    .query<{ path: string }>(
      "SELECT path FROM test_files WHERE path IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify([...found.keys()]));
  return new Set(rows.map(({ path }) => path));
}

function createHitReader(
  root: string,
  db: CodemapDatabase | undefined,
  { context = 0, asRows }: SearchRequest,
  pattern: TextPattern,
  { onMatching, limits }: SearchOptions,
) {
  const maxCharacters = limits?.characters ?? Infinity;
  let characters = 0;
  const read = createFileReader(root);
  const lookup = createSymbolLookup(root, db);
  const unparsed: string[] = [];
  const hashes = new Map<string, string>();

  const readHits = (file: FoundFile): SearchHit[] => {
    const content = read(file.path);
    const text = "bytes" in content ? content.bytes.toString("utf8") : "";
    const lines = splitLines(text);
    const hits: SearchHit[] = [];
    const symbolAt = lookup(file.path, text);
    if (symbolAt === undefined) unparsed.push(file.path);
    onMatching?.(file.path);
    for (const [index, line] of lines.entries()) {
      const match = pattern.findIn(line);
      if (match === undefined) continue;
      if (asRows) characters += line.length;
      if (characters > maxCharacters) {
        const most = formatCount(maxCharacters);
        const reason = "The lines with the text are very long";
        throw tooManyHits(reason, `${most} characters`);
      }
      hits.push({
        file_path: file.path,
        line_start: index + 1,
        column_start: match.start,
        column_end: match.end,
        ...(asRows ? { text: line } : cutLine(line, match.start)),
        section: file.section,
        symbol:
          symbolAt?.({ number: index + 1, text: line }, match.start) ?? null,
        ...(context > 0 && {
          before: lines.slice(Math.max(0, index - context), index).map(cutEnd),
          after: lines.slice(index + 1, index + 1 + context).map(cutEnd),
        }),
      });
    }
    onMatching?.(undefined);
    file.lines = hits.length;
    if (asRows && hits.length > 0 && hasFunctions(file.path)) {
      hashes.set(file.path, hashContent(text));
    }
    return hits;
  };
  return { readHits, unparsed, hashes };
}

const LINE_CHARS = 130;
const CHARS_BEFORE_HIT = 40;

function cutLine(line: string, at: number): Pick<SearchHit, "text" | "cut"> {
  if (line.trim().length <= LINE_CHARS) return { text: line };
  let start = Math.max(
    0,
    Math.min(at - CHARS_BEFORE_HIT, line.length - LINE_CHARS),
  );
  if (isInsideCharacter(line, start)) start++;
  return {
    text: line.slice(start, endWithin(line, start + LINE_CHARS)),
    cut: { column_start: start, line_length: line.length },
  };
}

function cutEnd(line: string): string {
  return line.length <= LINE_CHARS
    ? line
    : `${line.slice(0, endWithin(line, LINE_CHARS))}…`;
}

const endWithin = (line: string, end: number): number =>
  isInsideCharacter(line, end) ? end - 1 : end;

function isInsideCharacter(line: string, at: number): boolean {
  return at > 0 && (line.codePointAt(at - 1) ?? 0) > 0xffff;
}
