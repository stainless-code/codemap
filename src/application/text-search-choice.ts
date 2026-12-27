import type {
  FoundFile,
  SearchCount,
  SearchHit,
  SearchSectionCount,
} from "./text-search";
import type { SearchSection } from "./text-search-files";

export const SECTIONS = ["code", "tests", "other"] as const;

const SHOWN_AT_ONCE = 50;
const SHOWN_OF_MANY = { code: 50, tests: 10, other: 10 };
const SHOWN_PER_SYMBOL = 3;
const SHOWN_CHARS = 8_800;
const CHARS_KEPT_PER_SECTION = 1_200;
const LINES_NAMED = 5;
const FOLDERS_NAMED = 8;
const DEEPEST_FOLDER = 6;
const SHALLOWEST_FOLDER = 2;

export function countOf(files: readonly { lines: number }[]): SearchCount {
  return {
    lines: files.reduce((sum, { lines }) => sum + lines, 0),
    files: files.length,
  };
}

export function chooseHits(
  files: readonly FoundFile[],
  asked: readonly SearchSection[],
  limit: number | undefined,
  readHits: (file: FoundFile) => SearchHit[],
): SearchHit[] {
  const sections = asked
    .map((section) => files.filter((file) => file.section === section))
    .filter((found) => found.length > 0);
  const isCut =
    limit === undefined && countOf(sections.flat()).lines > SHOWN_AT_ONCE;
  const room = {
    hits: limit === undefined || limit === -1 ? Infinity : limit,
    chars: limit === undefined ? SHOWN_CHARS : Infinity,
    perSymbol: isCut ? SHOWN_PER_SYMBOL : Infinity,
  };
  const shown: SearchHit[] = [];
  for (const [index, found] of sections.entries()) {
    if (isCut) {
      room.hits =
        asked.length === 1 ? SHOWN_AT_ONCE : SHOWN_OF_MANY[found[0]!.section];
    }
    const kept = CHARS_KEPT_PER_SECTION * (sections.length - 1 - index);
    room.chars -= kept;
    for (const file of found) {
      if (room.hits <= 0 || room.chars <= 0) break;
      shown.push(...takeHits(readHits(file), room));
    }
    room.chars = Math.max(0, room.chars) + kept;
  }
  return shown;
}

function takeHits(
  hits: readonly SearchHit[],
  room: { hits: number; chars: number; perSymbol: number },
): SearchHit[] {
  const groups = new Map<string, { shown: SearchHit[]; hidden: number[] }>();
  const taken: SearchHit[] = [];
  for (const hit of hits) {
    const { symbol } = hit;
    const key = symbol ? `${symbol.line_start} ${symbol.full_name}` : "";
    const group = groups.get(key) ?? { shown: [], hidden: [] };
    groups.set(key, group);
    if (
      room.hits <= 0 ||
      room.chars <= 0 ||
      group.shown.length === room.perSymbol
    ) {
      group.hidden.push(hit.line_start);
      continue;
    }
    room.hits--;
    room.chars -= printedLength(hit);
    if (taken.length === 0) room.chars -= hit.file_path.length;
    if (group.shown.length === 0) room.chars -= key.length;
    group.shown.push(hit);
    taken.push(hit);
  }
  for (const { shown, hidden } of groups.values()) {
    const last = shown.at(-1);
    if (last === undefined || hidden.length === 0) continue;
    last.more_in_symbol = {
      lines: hidden.length,
      first_lines: hidden.slice(0, LINES_NAMED),
    };
  }
  return taken;
}

const LINE_NUMBER_CHARS = 14;

function printedLength({ text, before = [], after = [] }: SearchHit): number {
  return [text.trim(), ...before, ...after].reduce(
    (sum, line) => sum + line.length + LINE_NUMBER_CHARS,
    0,
  );
}

export function countSections(
  files: readonly FoundFile[],
  hits: readonly SearchHit[],
): SearchSectionCount[] {
  const shown = new Map<string, number>();
  for (const { file_path } of hits) {
    shown.set(file_path, (shown.get(file_path) ?? 0) + 1);
  }
  return SECTIONS.map((section) => {
    const found = files.filter((file) => file.section === section);
    const hidden = found
      .map(({ path, lines }) => ({
        path,
        lines: lines - (shown.get(path) ?? 0),
      }))
      .filter(({ lines }) => lines > 0);
    const not_shown = { ...countOf(hidden), folders: countFolders(hidden) };
    return { section, ...countOf(found), not_shown };
  }).filter(({ lines }) => lines > 0);
}

function countFolders(
  files: readonly { path: string; lines: number }[],
): SearchSectionCount["not_shown"]["folders"] {
  const groupAt = (depth: number) =>
    Map.groupBy(files, ({ path }) =>
      path.split("/").slice(0, -1).slice(0, depth).join("/"),
    );
  let depth = DEEPEST_FOLDER;
  while (depth > SHALLOWEST_FOLDER && groupAt(depth).size > FOLDERS_NAMED) {
    depth--;
  }
  return [...groupAt(depth)]
    .map(([folder, inside]) => ({ folder: folder || ".", ...countOf(inside) }))
    .sort((a, b) => b.lines - a.lines || (a.folder < b.folder ? -1 : 1))
    .slice(0, FOLDERS_NAMED);
}
