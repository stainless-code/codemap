import type { EnclosingSymbol } from "./enclosing-symbols";
import type {
  SearchCount,
  SearchHit,
  SearchRequest,
  SearchResult,
  SearchSectionCount,
} from "./text-search";

const SECTION_NAMES = {
  code: "code",
  tests: "tests",
  other: "other files",
} as const;

const PATHS_NAMED = 3;

export interface SearchStyle {
  path(text: string): string;
  match(text: string): string;
}

const PLAIN: SearchStyle = { path: (text) => text, match: (text) => text };

export function formatSearchResult(
  result: SearchResult,
  request: SearchRequest,
  style: SearchStyle = PLAIN,
): string {
  const { hits, sections } = result;
  const asked = sections.filter(({ section }) => isAsked(request, section));
  const blocks = asked.map((section) => {
    const name = SECTION_NAMES[section.section];
    return [
      asked.length > 1 ? `${name}: ${linesInFiles(section)}` : name,
      ...formatHits(
        hits.filter((hit) => hit.section === section.section),
        new Set(result.unparsed),
        style,
      ),
      ...describeNotShown(section),
    ].join("\n");
  });
  const notes = [
    ...describeOthers(sections.filter((one) => !asked.includes(one))),
    ...describeLeftOut(result),
    ...(hits.some(isInFunction)
      ? ["Callers: codemap impact <name> --in <file>"]
      : []),
  ];
  const head =
    result.lines === 0
      ? describeNothing(result, request)
      : describeTotal(result, request);
  return [
    [head, blocks[0]].filter(Boolean).join("\n"),
    ...blocks.slice(1),
    ...(notes.length > 0 ? [notes.join("\n")] : []),
  ].join("\n\n");
}

const isAsked = (
  { only }: SearchRequest,
  section: SearchHit["section"],
): boolean => only === undefined || only === section;

const FUNCTION_KINDS = new Set(["function", "getter", "method", "setter"]);

const isInFunction = ({ section, symbol }: SearchHit): boolean =>
  section === "code" && symbol !== null && FUNCTION_KINDS.has(symbol.kind);

function count(amount: number, one: string): string {
  return `${amount.toLocaleString("en-US")} ${one}${amount === 1 ? "" : "s"}`;
}

const linesInFiles = ({ lines, files }: SearchCount): string =>
  `${count(lines, "line")} in ${count(files, "file")}`;

function describeWanted({ texts, regex, only, inPath }: SearchRequest): string {
  const quote = regex ? "/" : '"';
  const wanted = texts.map((text) => `${quote}${text}${quote}`).join(" or ");
  const place = [
    only && ` in ${SECTION_NAMES[only]}`,
    inPath && ` in ${inPath}`,
  ];
  return [wanted, ...place].filter(Boolean).join("");
}

function describeRules({ ignoreCase, wholeWord }: SearchRequest): string {
  const rules = [ignoreCase && "any case", wholeWord && "whole word"];
  const text = rules.filter(Boolean).join(", ");
  return text && ` (${text})`;
}

function describeTotal(result: SearchResult, request: SearchRequest): string {
  const verb = request.regex ? "match" : "contain";
  const total = `${linesInFiles(result)} ${verb}${result.lines === 1 ? (request.regex ? "es" : "s") : ""} ${describeWanted(request)}${describeRules(request)}.`;
  if (result.shown === result.lines) return total;
  return `${total} Shown: ${result.shown}. All: --limit -1. Narrower: --in <folder>.`;
}

function describeNothing(result: SearchResult, request: SearchRequest): string {
  const { any_case, left_out, searched_files } = result;
  const verb = request.regex ? "matches" : "contains";
  const sentences = [
    `No line ${verb} ${describeWanted(request)}${describeRules(request)}. Searched ${count(searched_files, "text file")}${request.ignoreCase ? "" : ", case-sensitive"}.`,
  ];
  if (any_case) sentences.push(`In any case (-i): ${linesInFiles(any_case)}.`);
  const isNowhere =
    result.sections.length === 0 && left_out.generated.length === 0;
  if (isNowhere && !any_case && !request.regex) {
    sentences.push(
      "A text built from parts isn't found as a whole: try a shorter part.",
    );
  }
  return sentences.join("\n");
}

function describeOthers(sections: readonly SearchSectionCount[]): string[] {
  if (sections.length === 0) return [];
  const others = sections.map(
    (one) =>
      `${SECTION_NAMES[one.section]} ${one.lines.toLocaleString("en-US")}`,
  );
  return [`Lines elsewhere: ${others.join(", ")}.`];
}

export function describeGaps(result: SearchResult): string[] {
  const { unparsed } = result;
  return [
    ...describeLeftOut(result),
    ...(unparsed.length > 0
      ? [
          `Functions are unknown in ${count(unparsed.length, "file")} with a syntax error (${namePaths(unparsed)}).`,
        ]
      : []),
  ].map((gap) => (gap.endsWith(".") ? gap : `${gap}.`));
}

function describeLeftOut(result: SearchResult): string[] {
  const { left_out, sections, languages_without_functions } = result;
  const languages = languages_without_functions.join(", ");
  const where = sections.length > 0 ? "Also" : "Only";
  const notSearched = [
    left_out.binary > 0 && count(left_out.binary, "binary file"),
    ...(
      [
        ["repository", "repositories", left_out.repositories],
        ["link out of the project", "links out of the project", left_out.links],
        ["pipe", "pipes", left_out.pipes],
        ["file over 20 MB", "files over 20 MB", left_out.too_big],
        [
          "file that can't be read",
          "files that can't be read",
          left_out.unreadable,
        ],
        ["file that isn't UTF-8", "files that aren't UTF-8", left_out.not_utf8],
        [
          "file where the expression takes too long",
          "files where the expression takes too long",
          left_out.too_slow,
        ],
      ] as const
    ).map(
      ([one, many, paths]) =>
        paths.length > 0 &&
        `${paths.length} ${paths.length === 1 ? one : many} (${namePaths(paths)})`,
    ),
  ].filter(Boolean);
  return [
    languages && `Functions are unknown in ${languages} files.`,
    left_out.generated.length > 0 &&
      `${where} in generated files: ${namePaths(left_out.generated)}`,
    notSearched.length > 0 && `Not searched: ${notSearched.join(", ")}.`,
  ].filter((line): line is string => Boolean(line));
}

function namePaths(paths: readonly string[]): string {
  const more = paths.length - PATHS_NAMED;
  const named = paths.slice(0, PATHS_NAMED).join(", ");
  return more > 0 ? `${named} and ${more} more` : named;
}

function formatHits(
  hits: readonly SearchHit[],
  unparsed: ReadonlySet<string>,
  style: SearchStyle,
): string[] {
  const lines: string[] = [];
  let path: string | undefined;
  let symbol: string | undefined;
  let printed = 0;
  for (const [index, hit] of hits.entries()) {
    const { file_path, line_start, before = [], after = [] } = hit;
    if (file_path !== path) {
      path = file_path;
      symbol = undefined;
      printed = 0;
      const note = unparsed.has(path)
        ? "  (syntax error: functions unknown)"
        : "";
      lines.push(style.path(path) + note);
    }
    const next = hits[index + 1];
    const end = next?.file_path === path ? next.line_start : Infinity;
    const { heading, range } = describeSymbol(hit);
    const isNew = heading !== symbol;
    symbol = heading;
    const opensSymbol =
      isNew && heading && before.length === 0 && isFirstLineOf(hit);
    if (isNew && heading && !opensSymbol) lines.push(`  ${heading}`);

    const indent = heading ? "    " : "  ";
    const addContext = (from: number, texts: readonly string[]) => {
      for (const [offset, text] of texts.entries()) {
        const line = from + offset;
        if (line <= printed || line >= end) continue;
        lines.push(`${indent}${line}- ${text}`);
        printed = line;
      }
    };
    addContext(line_start - before.length, before);
    const place = opensSymbol ? `  ${range}` : `${indent}${line_start}`;
    lines.push(`${place}: ${formatText(hit, style)}`);
    printed = line_start;
    addContext(line_start + 1, after);
    if (hit.more_in_symbol) {
      const { lines: more, first_lines } = hit.more_in_symbol;
      const dots = more > first_lines.length ? ", …" : "";
      lines.push(
        `${indent}+${more} more here: ${first_lines.join(", ")}${dots}`,
      );
    }
  }
  return lines;
}

const TEST_NAME_LENGTH = 50;

function describeSymbol({ symbol }: SearchHit) {
  if (symbol === null || symbol.line_start === symbol.line_end) return {};
  const { name, inside } = symbol;
  const range = `${symbol.line_start}-${symbol.line_end}`;
  const isLong = name.length > TEST_NAME_LENGTH;
  const title = isLong ? `${name.slice(0, TEST_NAME_LENGTH)}…` : name;
  const label = isTest(symbol) ? `${symbol.kind} "${title}"` : name;
  return {
    heading: [label, range, inside && `in ${inside}`]
      .filter(Boolean)
      .join("  "),
    range,
  };
}

function isFirstLineOf({ symbol, line_start, cut }: SearchHit): boolean {
  if (symbol?.line_start !== line_start || cut?.column_start) return false;
  return symbol.inside === null || isTest(symbol);
}

const TEST_KINDS = new Set(["describe", "it", "suite", "test"]);

const isTest = ({ kind }: EnclosingSymbol): boolean => TEST_KINDS.has(kind);

function formatText(hit: SearchHit, style: SearchStyle): string {
  const { text, cut, column_start, column_end } = hit;
  const offset = cut?.column_start ?? 0;
  const start = column_start - offset;
  const end = Math.min(text.length, column_end - offset);
  const isCutAtEnd = cut && offset + text.length < cut.line_length;
  return [
    offset > 0 ? "…" : "",
    text.slice(0, start).trimStart(),
    end > start ? style.match(text.slice(start, end)) : "",
    text.slice(Math.max(start, end)).trimEnd(),
    isCutAtEnd ? "…" : "",
  ].join("");
}

function describeNotShown({ not_shown }: SearchSectionCount): string[] {
  const { lines, folders } = not_shown;
  if (lines === 0) return [];
  const named = folders.map(
    (one) => `${one.folder} ${one.lines.toLocaleString("en-US")}`,
  );
  const rest = lines - folders.reduce((sum, one) => sum + one.lines, 0);
  if (rest > 0) named.push(`other folders ${rest.toLocaleString("en-US")}`);
  return [`  not shown: ${linesInFiles(not_shown)}: ${named.join(", ")}`];
}
