import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const DECLARATIONS = 12;
const PLACES = 8;
const BEHIND = 6;
const TEXTS = 6;
const TEXT_PLACES = 6;
const COPIES = 6;
const CODE_WIDTH = 110;
const COMMON_TEXT = 25;
const NEAR = 3;
const LISTS = 3;
const NEIGHBOURS = 6;

const REMINDER =
  "Before you finish: does everything that depends on your change still work with it, also in files that you haven't changed? Look, and change what has to change. If nothing is missing, say so in one sentence.";

interface Place {
  file_path: string;
  line_start: number;
}
interface Declaration {
  change: string;
  name: string;
  kind: string;
  file_path: string;
  used_in: { places: Place[]; through: unknown[] };
}
interface Impact {
  matches: (Place & { depth: number; name?: string })[];
}

const input = JSON.parse(readFileSync(0, "utf8"));
const cwd: string = input.cwd;
const stateDir = process.env["CODEMAP_STATE_DIR"] ?? join(cwd, ".codemap");
const codemapBin = join(
  dirname(fileURLToPath(import.meta.url)),
  "node_modules/.bin/codemap",
);

function run(program: string, args: string[]): string {
  const { stdout } = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  return stdout ?? "";
}
const git = (...args: string[]) => run("git", args);

function codemap<T>(...args: string[]): T | undefined {
  try {
    return JSON.parse(run(codemapBin, [...args, "--json"])) as T;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const say = (reason: string) =>
  console.log(JSON.stringify({ decision: "block", reason }));

const isTest = (path: string) =>
  /(^|\/)(tests?|__tests__|__mocks__|mocks|fixtures|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.snap$/.test(
    path,
  );
const isCode = (path: string) =>
  /\.([cm]?[jt]sx?|vue|svelte|astro|css|scss|html)$/.test(path);

const texts = new Map<string, string[]>();
function linesOf(file: string): string[] {
  let lines = texts.get(file);
  if (lines === undefined) {
    const path = join(cwd, file);
    lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
    texts.set(file, lines);
  }
  return lines;
}
const codeAt = ({ file_path, line_start }: Place) =>
  (linesOf(file_path)[line_start - 1] ?? "").trim().slice(0, CODE_WIDTH);
const lineOf = (place: Place) =>
  `  - ${place.file_path}:${place.line_start}  ${codeAt(place)}`;
const more = (all: unknown[], shown: number) =>
  all.length > shown ? [`  - and ${all.length - shown} more`] : [];

function usesOfChangedCode(): string[] {
  const facts = codemap<{ list: Declaration[] }>("changes", "--limit", "-1");
  const parts: string[] = [];
  for (const { change, name, kind, file_path, used_in } of facts?.list ?? []) {
    if (change === "added" || isTest(file_path)) continue;
    const places = used_in.places.filter(isOpen);
    const behind =
      change === "changed" && /function|method|component|const/.test(kind)
        ? behindOf(name, file_path, places)
        : [];
    if (places.length + behind.length === 0) continue;
    parts.push(
      [
        `\`${name}\` (${file_path}, ${change}) is used in places that you haven't changed:`,
        ...places.slice(0, PLACES).map(lineOf),
        ...more(places, PLACES),
        ...(behind.length > 0
          ? [`  - behind its callers: ${behind.join(", ")}`]
          : []),
      ].join("\n"),
    );
  }
  return parts;
}

function behindOf(name: string, path: string, listed: Place[]): string[] {
  const direct = new Set(listed.map((place) => place.file_path));
  const impact = codemap<Impact>(
    "impact",
    name,
    "--in",
    path,
    "--direction",
    "up",
    "--depth",
    "2",
    "--limit",
    "200",
  );
  const found = (impact?.matches ?? [])
    .filter(
      (match) =>
        match.depth === 2 && !direct.has(match.file_path) && isOpen(match),
    )
    .map((match) => `${match.name ?? ""} (${match.file_path})`);
  const all = [...new Set(found)];
  return [
    ...all.slice(0, BEHIND),
    ...(all.length > BEHIND ? [`${all.length - BEHIND} more`] : []),
  ];
}

interface Line {
  file: string;
  line: number;
  text: string;
}
function readDiff(): { removed: Line[]; added: Line[] } {
  const removed: Line[] = [];
  const added: Line[] = [];
  let before = "";
  let after = "";
  let old = 0;
  let now = 0;
  for (const text of git("diff", "HEAD", "--unified=0").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (text.startsWith("--- ")) before = text.slice(6);
    else if (text.startsWith("+++ ")) after = text.slice(6);
    else if (hunk) {
      old = Number(hunk[1]);
      now = Number(hunk[2]);
    } else if (text.startsWith("-"))
      removed.push({ file: before, line: old++, text: text.slice(1) });
    else if (text.startsWith("+"))
      added.push({ file: after, line: now++, text: text.slice(1) });
  }
  return { removed, added };
}
const { removed, added } = readDiff();
const newFiles = new Set(
  git("ls-files", "--others", "--exclude-standard").split("\n"),
);
const isTouched = ({ file_path, line_start }: Place) =>
  newFiles.has(file_path) ||
  added.some(
    ({ file, line }) =>
      file === file_path && Math.abs(line - line_start) <= NEAR,
  );
const isOpen = (place: Place) => !isTouched(place) && !isTest(place.file_path);

const isListed = (text: string) => /[a-z]/i.test(text) && !/^[./@]/.test(text);
const quoted = (text: string) =>
  [...text.matchAll(/(["'`])([^"'`\n]{3,80})\1/g)].map((match) => match[2]!);

function placesOf(...args: string[]): Place[] {
  return git("grep", "-nFI", "--untracked", ...args)
    .split("\n")
    .flatMap((hit) => {
      const [, file_path = "", line = ""] = /^(.+?):(\d+):/.exec(hit) ?? [];
      return isCode(file_path) ? [{ file_path, line_start: Number(line) }] : [];
    })
    .filter(isOpen);
}

function removedTextsThatStandElsewhere(): string[] {
  const now = added.map(({ text }) => text).join("\n");
  const candidates = new Set(
    removed
      .filter(({ file, text }) => !isTest(file) && !/^\s*import\b/.test(text))
      .flatMap(({ text }) => quoted(text))
      .filter((text) => isListed(text) && !now.includes(text)),
  );
  const parts: string[] = [];
  for (const text of candidates) {
    const places = placesOf("-e", text);
    if (places.length === 0 || places.length > COMMON_TEXT) continue;
    parts.push(
      [
        `You removed the text \`${text}\`. It still stands here:`,
        ...places.slice(0, TEXT_PLACES).map(lineOf),
        ...more(places, TEXT_PLACES),
      ].join("\n"),
    );
    if (parts.length === TEXTS) break;
  }
  return parts;
}

const valuesListedIn = (text: string) => [
  ...quoted(text),
  ...(/^\s*(\w{3,})\s*(?:[=:,]|$)/.exec(text)?.slice(1) ?? []),
];

function filesThatMissANewValue(): string[] {
  const parts: string[] = [];
  const gone = new Set(removed.flatMap(({ text }) => valuesListedIn(text)));
  const come = new Set(added.flatMap(({ text }) => valuesListedIn(text)));
  const seen = new Set<string>();
  for (const { file, line, text } of added) {
    if (isTest(file) || !isCode(file)) continue;
    for (const value of valuesListedIn(text).filter(isListed)) {
      if (gone.has(value) || seen.has(value)) continue;
      const near =
        quoted(text).length > 2
          ? [text]
          : linesOf(file).slice(Math.max(0, line - 5), line + 4);
      const neighbours = [
        ...new Set(near.flatMap(valuesListedIn).filter(isListed)),
      ].filter(
        (other) => other !== value && (gone.has(other) || !come.has(other)),
      );
      if (neighbours.length < 2) continue;
      const known = new Set(filesWith(value));
      const counts = new Map<string, string[]>();
      for (const other of neighbours.slice(0, NEIGHBOURS))
        for (const path of filesWith(other))
          if (path !== file && !known.has(path))
            counts.set(path, [...(counts.get(path) ?? []), other]);
      const found = [...counts]
        .filter(([, others]) => others.length >= 2)
        .toSorted((a, b) => b[1].length - a[1].length);
      if (found.length === 0 || found.length > COMMON_TEXT) continue;
      seen.add(value);
      parts.push(
        [
          `You added \`${value}\` next to ${neighbours.slice(0, 3).join(", ")} (${file}:${line}). These files know its neighbours, but not \`${value}\`:`,
          ...found
            .slice(0, TEXT_PLACES)
            .map(([path, others]) => `  - ${path}  ${others.join(", ")}`),
          ...more(found, TEXT_PLACES),
        ].join("\n"),
      );
      if (parts.length === LISTS) return parts;
    }
  }
  return parts;
}
const filesWith = (word: string) =>
  git("grep", "-lwFI", "--untracked", "-e", word)
    .split("\n")
    .filter((path) => isCode(path) && !isTest(path));

function copiesOfChangedLines(): string[] {
  const path = join(stateDir, "copies.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  const query = db.prepare(`
    SELECT DISTINCT other.file_path, other.line_start, other.line_end
    FROM clone_instances mine
    JOIN clone_groups g ON g.id = mine.group_id AND g.instance_count <= 8
    JOIN clone_instances other ON other.group_id = mine.group_id AND other.id <> mine.id
    WHERE mine.file_path = ? AND mine.line_start <= ? AND mine.line_end >= ?
    ORDER BY g.token_length DESC`);
  const found = new Map<string, string>();
  const touched = new Set(added.map(({ file }) => file));
  for (const { file, line } of removed)
    for (const copy of query.all(file, line, line) as {
      file_path: string;
      line_start: number;
      line_end: number;
    }[]) {
      if (isTest(copy.file_path) || touched.has(copy.file_path)) continue;
      if (found.has(copy.file_path)) continue;
      found.set(
        copy.file_path,
        `  - ${copy.file_path}:${copy.line_start}-${copy.line_end}  like ${file}:${line}`,
      );
    }
  db.close();
  if (found.size === 0) return [];
  return [
    [
      "These lines were the same as lines that you changed:",
      ...[...found.values()].slice(0, COPIES),
      ...more([...found], COPIES),
    ].join("\n"),
  ];
}

function facts(): string[] {
  if (removed.length + added.length === 0) return [];
  const uses = usesOfChangedCode();
  return [
    ...uses.slice(0, DECLARATIONS),
    ...(uses.length > DECLARATIONS
      ? [
          `${uses.length - DECLARATIONS} more changed declarations are used elsewhere.`,
        ]
      : []),
    ...removedTextsThatStandElsewhere(),
    ...filesThatMissANewValue(),
    ...copiesOfChangedLines(),
  ];
}

if (!input.stop_hook_active) {
  if (process.argv[2] === "reminder") {
    if (git("status", "--porcelain").trim()) say(REMINDER);
  } else {
    const found = facts();
    if (found.length > 0)
      say(
        `${REMINDER}\n\nCodemap found these places. They may be fine as they are, and others may be missing from the list.\n\n${found.join("\n\n")}`,
      );
  }
}
