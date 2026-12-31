import { posix } from "node:path";

import { DEFAULT_EXCLUDE_DIR_NAMES } from "../config";
import type { ResolvedCodemapConfig } from "../config";
import { changeTempTables, dropTempTable, FILE_MENTIONS_DDL } from "../db";
import type { CodemapDatabase } from "../db";
import { globPaths } from "../glob-sync";
import { toProjectPath } from "../repo-paths";
import { hasScriptParts } from "../script-parts";
import { createCommentCheck } from "./comments";
import {
  findCommandWords,
  findHandlers,
  findPatterns,
  mayUsePatterns,
} from "./file-patterns";
import type { PatternUse } from "./file-patterns";
import { readsTable } from "./sql-sources";
import { createFileReader, listSearchFiles } from "./text-search-files";

const TABLE = "file_mentions";
const VIEW = "unlinked_files";

const CODE_ENDING = /(?:\.d)?\.[cm]?[jt]sx?$/;
const DOCUMENT =
  /(?:\.(?:mdc?|mdx|rst|txt)|(?:^|\/)(?:CODEOWNERS|\.\w+ignore))$/i;
const HAS_COMMANDS =
  /(?:^|\/)(?:(?:package|project|deno)\.json|(?:Docker|Make|Proc)file[^/]*|justfile)$|(?:\.sh|\.toml|(?<!lock)\.ya?ml)$/;
const RECORD_OF_A_TOOL =
  /\.(?:map|snap|tsbuildinfo)$|(?:baseline|suppressions)[^/]*\.json$/;
const BUILD_FOLDER = /^(?:build|cjs|dist|esm|lib|out)\//;

const IN_NAME = String.raw`[^\s"'\`/\\<>{}(),;:=|&?#*!%^]`;
const NAMES = new RegExp(
  [
    String.raw`\/${IN_NAME}+(?!${IN_NAME}|\/)`,
    String.raw`["'\`]\w+(?:[-._]\w+)+(?=["'\`])`,
    String.raw`\.[cm]?[jt]sx?(?!\.?[\w/-])`,
  ].join("|"),
  "g",
);
const VARIABLE = /\$\{[^{}`]*\}([\w./-]*)(?=`)/g;
const IN_PATH = new RegExp(String.raw`${IN_NAME}|[/()]`);
const LONGEST_PATH = 400;
const AFTER_QUOTED_MARK = /["'`]![^\s"'`!]*$/;
const BEFORE_MARK = /^[^\s"'`]*!/;
const BIGGEST_FILE = 1_000_000;
const MENTIONS_PER_INSERT = 10_000;

export const readsFileMentions = (sql: string): boolean =>
  readsTable(sql, TABLE);

export function ensureFileMentions(
  db: CodemapDatabase,
  sql: string,
  getConfig: () => ResolvedCodemapConfig,
  files?: readonly string[],
): void {
  if (!readsFileMentions(sql)) return;
  const filled = db.query("SELECT 1 FROM temp.sqlite_schema WHERE name = ?");
  if (filled.get(TABLE) != null) return;
  changeTempTables(db, () => fillFileMentions(db, getConfig(), files));
}

function fillFileMentions(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
  files: readonly string[] | undefined,
): void {
  dropTempTable(db, VIEW);
  // External: SQLite looks for a name in `temp` first, so the query reads this copy of the slow view.
  db.run(`CREATE TEMP TABLE ${VIEW} AS SELECT path FROM main.${VIEW}`);
  const mentions = findFileMentions(db, config, files);
  db.run(FILE_MENTIONS_DDL);
  for (let from = 0; from < mentions.length; from += MENTIONS_PER_INSERT) {
    const rows = mentions.slice(from, from + MENTIONS_PER_INSERT);
    db.run(
      `INSERT INTO temp.${TABLE}
       SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, 0 FROM json_each(?)`,
      [JSON.stringify(rows)],
    );
  }
}

type Mention = [path: string, namedIn: string, line: number, isNote: 0 | 1];
type NameLookup = ReturnType<typeof createNameLookup>;

interface Place {
  index: number;
  paths: readonly string[];
}

function findFileMentions(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
  given: readonly string[] | undefined,
): Mention[] {
  const names = createNameLookup(db);
  if (names.isEmpty) return [];
  const ownFolder = `${toProjectPath(config.root, config.stateDir)}/`;
  const read = createFileReader(config.root, BIGGEST_FILE);
  const excludeDirNames = new Set(
    DEFAULT_EXCLUDE_DIR_NAMES.filter((name) =>
      config.excludeDirNames.has(name),
    ),
  );
  const files = listSearchFiles(
    { ...config, excludeDirNames },
    { files: given },
  );
  const mentions = files.flatMap((namedIn) => {
    if (RECORD_OF_A_TOOL.test(namedIn) || namedIn.startsWith(ownFolder)) {
      return [];
    }
    const file = read(namedIn);
    if (!("bytes" in file)) return [];
    const text = file.bytes.toString("utf8");
    return toMentions(text, namedIn, [
      ...findNames(text, namedIn, names),
      ...(isScript(namedIn)
        ? [
            ...findNamesWithVariable(text, namedIn, names),
            ...findUsesByPattern(text, namedIn, names),
          ]
        : findUsesInConfig(text, namedIn, names)),
    ]);
  });
  return [...mentions, ...findUnresolvedImportsOfFolders(db, names)];
}

function findUnresolvedImportsOfFolders(
  db: CodemapDatabase,
  names: NameLookup,
): Mention[] {
  return db
    .query<{ source: string; named_in: string; line: number }>(
      `SELECT source, file_path AS named_in, line_number AS line FROM imports
       WHERE resolved_path IS NULL AND source LIKE '%/%/%' AND source NOT LIKE '.%'
       UNION
       SELECT re_export_source, file_path, line_start FROM exports
       WHERE re_export_resolved_path IS NULL AND re_export_source LIKE '%/%/%' AND re_export_source NOT LIKE '.%'
       UNION
       SELECT source_text, file_path, line_start FROM dynamic_imports
       WHERE source_kind = 'literal' AND resolved_path IS NULL AND source_text LIKE '%/%/%' AND source_text NOT LIKE '.%'`,
    )
    .all()
    .flatMap(({ source, named_in, line }) =>
      names
        .filesNamed(`${source}/index`, named_in)
        .map((path): Mention => [path, named_in, line, 0]),
    );
}

function toMentions(text: string, namedIn: string, places: Place[]): Mention[] {
  if (places.length === 0) return [];
  const isComment = DOCUMENT.test(namedIn)
    ? () => true
    : createCommentCheck(namedIn, text);
  const lineAt = createLineCounter(text);
  const listed = new Set<string>();
  const isNew = (key: string) => !listed.has(key) && listed.add(key);
  const seen = { notes: new Set<Place["paths"]>(), uses: new Set() };
  return places
    .sort((a, b) => a.index - b.index)
    .flatMap(({ index, paths }) => {
      const isNote = isComment(index);
      const found = isNote ? seen.notes : seen.uses;
      if (found.has(paths)) return [];
      found.add(paths);
      const line = lineAt(index);
      return paths
        .filter(
          (path) => path !== namedIn && isNew(`${line} ${isNote} ${path}`),
        )
        .map((path): Mention => [path, namedIn, line, isNote ? 1 : 0]);
    });
}

function* findNames(
  text: string,
  namedIn: string,
  names: NameLookup,
): Generator<Place> {
  for (const { 0: match, index } of text.matchAll(NAMES)) {
    if (!match.startsWith(".") && !names.isSought(match.slice(1))) continue;
    const path = pathBefore(text, index + match.length);
    const paths = names.filesNamed(withoutPunctuation(path), namedIn);
    if (paths.length === 0 || isExcluded(text, index + match.length)) continue;
    yield { index, paths };
  }
}

function* findNamesWithVariable(
  text: string,
  namedIn: string,
  names: NameLookup,
): Generator<Place> {
  for (const { 1: end = "", index } of text.matchAll(VARIABLE)) {
    const start = pathBefore(text, index);
    const isRelative = start.startsWith(".");
    if (!/^[^/]+\//.test(start)) continue;
    if (!CODE_ENDING.test(end) && !(isRelative && /\w\//.test(start))) continue;
    const paths = names.filesBetween(start, end, namedIn);
    if (paths.length === 0 || isExcluded(text, index)) continue;
    yield { index, paths };
  }
}

function* findUsesByPattern(
  text: string,
  namedIn: string,
  names: NameLookup,
): Generator<Place> {
  if (!mayUsePatterns(text)) return;
  const home = names.packageOf(namedIn);
  for (const use of findPatterns(namedIn, text, home)) {
    yield { index: use.index, paths: names.filesFitting(use) };
  }
}

function* findUsesInConfig(
  text: string,
  namedIn: string,
  names: NameLookup,
): Generator<Place> {
  if (!HAS_COMMANDS.test(namedIn)) return;
  for (const { index, word } of findCommandWords(text)) {
    yield { index, paths: names.filesRunBy(word, namedIn) };
  }
  for (const { index, word } of findHandlers(text)) {
    yield { index, paths: names.filesNamed(`./${word}`, namedIn) };
  }
}

function pathBefore(text: string, end: number): string {
  const earliest = Math.max(0, end - LONGEST_PATH);
  let start = end;
  while (start > earliest && IN_PATH.test(text[start - 1]!)) start--;
  return text.slice(start, end).replace(/^[([]+(?![^/]*[)\]])/, "");
}

const isExcluded = (text: string, end: number): boolean =>
  AFTER_QUOTED_MARK.test(text.slice(Math.max(0, end - LONGEST_PATH), end)) &&
  !BEFORE_MARK.test(text.slice(end, end + LONGEST_PATH));

const withoutPunctuation = (name: string): string =>
  name.replace(name.includes("[") ? /\.+$/ : /[.\]]+$/, "");

function createLineCounter(text: string): (index: number) => number {
  let line = 1;
  let start = 0;
  return (index) => {
    for (;;) {
      const next = text.indexOf("\n", start);
      if (next === -1 || next >= index) return line;
      start = next + 1;
      line++;
    }
  };
}

function createNameLookup(db: CodemapDatabase) {
  const readPaths = (sql: string): string[] =>
    db
      .query<{ path: string }>(sql)
      .all()
      .map(({ path }) => path);
  const unlinked = new Set(readPaths(`SELECT path FROM ${VIEW}`));
  const sought = new Set([...unlinked].map(nameOf));
  const byStem = new Map<string, string[]>();
  const byName = new Map<string, { path: string; stem: string }[]>();
  const files = readPaths("SELECT path FROM files");
  for (const path of files) {
    if (!CODE_ENDING.test(path) || !sought.has(nameOf(path))) continue;
    push(byStem, stemOf(path), path);
    push(byName, nameOf(path), { path, stem: `/${stemOf(path)}` });
  }
  const filesAround = createAroundLookup(unlinked);
  const packageFolders = new Set(
    files
      .filter((path) => posix.basename(path) === "package.json")
      .map((path) => posix.dirname(path)),
  );
  const packageOf = (path: string): string => {
    let folder = posix.dirname(path);
    while (folder !== "." && !packageFolders.has(folder)) {
      folder = posix.dirname(folder);
    }
    return folder;
  };
  const importedFrom = db.query(
    `SELECT 1 FROM imports WHERE file_path = ? AND source = ? AND resolved_path IS NOT NULL
     UNION ALL
     SELECT 1 FROM exports WHERE file_path = ? AND re_export_source = ? AND re_export_resolved_path IS NOT NULL`,
  );

  const at = (path: string): string[] => {
    const found = byStem.get(stemOf(path)) ?? [];
    return found.includes(path) ? [path] : found;
  };

  const filesEndingWith = (path: string): string[] => {
    const end = `/${stemOf(path)}`;
    return (byName.get(nameOf(path)) ?? [])
      .filter(({ stem }) => stem.endsWith(end))
      .map((file) => file.path);
  };
  const inPackageOf = (namedIn: string, paths: string[]): string[] => {
    const home = packageOf(namedIn);
    return paths.filter((path) => packageOf(path) === home);
  };

  function resolve(name: string, namedIn: string): string[] {
    if (/^\/[^/]*$/.test(name) && !CODE_ENDING.test(name)) return [];
    const inFolder = at(posix.join(posix.dirname(namedIn), name));
    if (inFolder.length > 0) return inFolder;
    const inProject = posix.normalize(`/${name}`).slice(1);
    const fromRoot = at(inProject);
    if (fromRoot.length > 0) return fromRoot;
    if (BUILD_FOLDER.test(inProject)) {
      for (const source of ["src/", ""]) {
        const path = inProject.replace(BUILD_FOLDER, source);
        const built = at(posix.join(packageOf(namedIn), path));
        if (built.length > 0) return built;
      }
    }
    const ends = name.includes("/")
      ? [inProject, inProject.replace(/^[^/]*\//, "")].filter((end) =>
          end.includes("/"),
        )
      : [name];
    for (const end of ends) {
      const everywhere = filesEndingWith(end);
      const found = inPackageOf(namedIn, everywhere);
      if (found.length === 1) return found;
      const isPath = end.includes("/") || CODE_ENDING.test(end);
      if (found.length > 0 || !isPath || isScript(namedIn)) continue;
      if (everywhere.length === 1) return everywhere;
    }
    return [];
  }

  const filesByGlob = createGlobLookup([...unlinked]);

  function filesFitting({ places, isNamed }: Omit<PatternUse, "index">) {
    for (const globs of places) {
      const found = filesByGlob(globs);
      if (found.length > 0) return isNamed ? found.filter(isNamed) : found;
    }
    return [];
  }

  function filesNamed(name: string, namedIn: string): string[] {
    const found = resolve(name, namedIn).filter(
      (path) => unlinked.has(path) && path !== namedIn,
    );
    if (found.length === 0) return [];
    const isImport = importedFrom.get(namedIn, name, namedIn, name) != null;
    return isImport ? [] : found;
  }

  return {
    isEmpty: unlinked.size === 0,
    packageOf,
    filesFitting,
    filesNamed,
    filesRunBy(word: string, namedIn: string): string[] {
      if (/[*{]/.test(word)) {
        if (!/^[\w./-]*\w\//.test(word)) return [];
        const folders = [packageOf(namedIn), ".", posix.dirname(namedIn)];
        const places = folders.map((folder) => [posix.join(folder, word)]);
        return filesFitting({ places });
      }
      const file = filesNamed(`./${word}`, namedIn);
      return file.length > 0
        ? file
        : filesNamed(`./${posix.join(word, "index")}`, namedIn);
    },
    isSought: (name: string): boolean =>
      sought.has(stemOf(withoutPunctuation(name))),
    filesBetween(start: string, end: string, namedIn: string): string[] {
      for (const folder of [posix.dirname(namedIn), packageOf(namedIn), "."]) {
        const found = filesAround(posix.join(folder, start), stemOf(end));
        if (found.length > 0) return found;
      }
      return [];
    },
  };
}

function createGlobLookup(paths: readonly string[]) {
  const known = new Map<string, string[]>();
  return (globs: readonly string[]): string[] => {
    const key = globs.join("\n");
    const start = globs[0]!.replace(/[\\*?{[(][^]*$/, "");
    const found =
      known.get(key) ??
      (paths.some((path) => path.startsWith(start))
        ? globPaths(globs, paths)
        : []);
    known.set(key, found);
    return found;
  };
}

export function createAroundLookup(paths: ReadonlySet<string>) {
  const byDepth = new Map<number, Map<string, string[]>>();
  const known = new Map<string, string[]>();

  const groupByFolder = (depth: number): Map<string, string[]> => {
    const groups = new Map<string, string[]>();
    for (const path of paths) {
      let folder = posix.dirname(path);
      for (let up = 0; up < depth; up++) folder = posix.dirname(folder);
      push(groups, folder, path);
    }
    byDepth.set(depth, groups);
    return groups;
  };

  return (start: string, end: string): string[] => {
    const key = `${start}\0${end}`;
    const before = known.get(key);
    if (before !== undefined) return before;
    const depth = end.split("/").length - 1;
    const groups = byDepth.get(depth) ?? groupByFolder(depth);
    const folder = posix.dirname(`${start}_`);
    const found = (groups.get(folder) ?? []).filter((path) => {
      if (!path.startsWith(start)) return false;
      const rest = stemOf(path).slice(start.length);
      const variable = rest.slice(0, rest.length - end.length);
      return rest.endsWith(end) && variable !== "" && !variable.includes("/");
    });
    known.set(key, found);
    return found;
  };
}

const isScript = (path: string): boolean =>
  CODE_ENDING.test(path) || hasScriptParts(path);
export const stemOf = (path: string): string => path.replace(CODE_ENDING, "");
const nameOf = (path: string): string => posix.basename(stemOf(path));

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}
