import { posix } from "node:path";

import { DEFAULT_EXCLUDE_DIR_NAMES } from "../config";
import type { ResolvedCodemapConfig } from "../config";
import { changeTempTables, dropTempTable, FILE_MENTIONS_DDL } from "../db";
import type { CodemapDatabase } from "../db";
import { globPaths } from "../glob-sync";
import { toProjectPath } from "../repo-paths";
import { hasScriptParts } from "../script-parts";
import { createCommentCheck } from "./comments";
import type { LookupsInOrder } from "./file-lookups";
import { findInCode, findInText, mayLoadFiles } from "./file-patterns";
import { readsTable } from "./sql-sources";
import { createFileReader, listSearchFiles } from "./text-search-files";

const TABLE = "file_mentions";
const VIEW = "unlinked_files";

const CODE_ENDING = /(?:\.d)?\.[cm]?[jt]sx?$/;
const DOCUMENT =
  /(?:\.(?:mdc?|mdx|rst|txt)|(?:^|\/)(?:CODEOWNERS|\.\w+ignore))$/i;
const WITHOUT_COMMANDS = /\.(?:css|less|lock|s[ac]ss|svg)$|[-.]lock\.\w+$/;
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
       SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?)`,
      [JSON.stringify(rows)],
    );
  }
}

type Mention = [path: string, namedIn: string, line: number, isNote: 0 | 1];
type NameLookup = ReturnType<typeof createNameLookup>;

interface Place {
  index: number;
  paths: readonly string[];
  isFirstPlaceEnough: boolean;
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
  return files.flatMap((namedIn) => {
    if (RECORD_OF_A_TOOL.test(namedIn) || namedIn.startsWith(ownFolder)) {
      return [];
    }
    const file = read(namedIn);
    if (!("bytes" in file)) return [];
    const text = file.bytes.toString("utf8");
    return toMentions(text, namedIn, [
      ...findNames(text, namedIn, names),
      ...(isScript(namedIn) ? findNamesWithVariable(text, namedIn, names) : []),
      ...findPatterns(text, namedIn, names),
    ]);
  });
}

function toMentions(text: string, namedIn: string, places: Place[]): Mention[] {
  if (places.length === 0) return [];
  const isComment = DOCUMENT.test(namedIn)
    ? () => true
    : createCommentCheck(namedIn, text);
  const lineAt = createLineCounter(text);
  const notes = createPlaceFilter();
  const uses = createPlaceFilter();
  return places
    .sort((a, b) => a.index - b.index)
    .flatMap((place) => {
      const isNote = isComment(place.index);
      const line = lineAt(place.index);
      return (isNote ? notes : uses)(place, line)
        .filter((path) => path !== namedIn)
        .map((path): Mention => [path, namedIn, line, isNote ? 1 : 0]);
    });
}

function createPlaceFilter() {
  const lines = new Map<string, number>();
  const groups = new Set<readonly string[]>();
  return (
    { paths, isFirstPlaceEnough }: Place,
    line: number,
  ): readonly string[] => {
    if (groups.has(paths)) return [];
    if (isFirstPlaceEnough) groups.add(paths);
    const found = paths.filter((path) =>
      isFirstPlaceEnough ? !lines.has(path) : lines.get(path) !== line,
    );
    for (const path of found) lines.set(path, line);
    return found;
  };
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
    if (paths.length > 0) yield { index, paths, isFirstPlaceEnough: false };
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
    if (paths.length > 0) yield { index, paths, isFirstPlaceEnough: true };
  }
}

function* findPatterns(
  text: string,
  namedIn: string,
  names: NameLookup,
): Generator<Place> {
  const isCode = isScript(namedIn);
  if (isCode ? !mayLoadFiles(text) : WITHOUT_COMMANDS.test(namedIn)) return;
  const home = {
    folder: posix.dirname(namedIn),
    packageFolder: names.packageOf(namedIn),
    packageOf: names.packageOf,
  };
  for (const { index, lookups } of [
    ...findInText(text, home, isCode || DOCUMENT.test(namedIn)),
    ...(isCode ? findInCode(namedIn, text, home) : []),
  ]) {
    const paths = names.filesOf(lookups);
    if (paths.length > 0) yield { index, paths, isFirstPlaceEnough: true };
  }
}

function pathBefore(text: string, end: number): string {
  const earliest = Math.max(0, end - LONGEST_PATH);
  let start = end;
  while (start > earliest && IN_PATH.test(text[start - 1]!)) start--;
  return text.slice(start, end).replace(/^[([]+(?![^/]*[)\]])/, "");
}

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
  const firstLetters = new Set([...sought].map((name) => name[0]));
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

  const filesByGlob = createGlobLookup(unlinked);
  const fileAt = (path: string): string[] => {
    const file = at(path);
    return file.length > 0 ? file : at(posix.join(path, "index"));
  };

  return {
    isEmpty: unlinked.size === 0,
    packageOf,
    filesOf(lookups: LookupsInOrder): readonly string[] {
      for (const lookup of lookups) {
        if ("path" in lookup) {
          const files = fileAt(lookup.path);
          if (files.length === 0) continue;
          return files.filter((path) => unlinked.has(path));
        }
        const { matches } = lookup;
        const files =
          "pattern" in lookup
            ? [...unlinked].filter((path) => lookup.pattern.test(path))
            : filesByGlob(lookup.globs);
        if (files.length === 0) continue;
        return matches === undefined ? files : files.filter(matches);
      }
      return [];
    },
    isSought: (name: string): boolean =>
      firstLetters.has(name[0]) && sought.has(stemOf(withoutPunctuation(name))),
    filesNamed(name: string, namedIn: string): string[] {
      const found = resolve(name, namedIn).filter(
        (path) => unlinked.has(path) && path !== namedIn,
      );
      if (found.length === 0) return [];
      const isImport = importedFrom.get(namedIn, name, namedIn, name) != null;
      return isImport ? [] : found;
    },
    filesBetween(start: string, end: string, namedIn: string): string[] {
      for (const folder of [posix.dirname(namedIn), packageOf(namedIn), "."]) {
        const found = filesAround(posix.join(folder, start), stemOf(end));
        if (found.length > 0) return found;
      }
      return [];
    },
  };
}

function createGlobLookup(paths: ReadonlySet<string>) {
  const all = [...paths];
  const known = new Map<string, string[]>();
  return (globs: readonly string[]): string[] => {
    const key = globs.join("\n");
    let found = known.get(key);
    if (found === undefined) {
      const start = /^(?:[^()[\]{}!*?+@|\\]|\\.)*/
        .exec(globs[0]!)![0]
        .replace(/\\(.)/g, "$1");
      const isPossible = all.some((path) => path.startsWith(start));
      found = isPossible ? globPaths(globs, all) : [];
      known.set(key, found);
    }
    return found;
  };
}

function createAroundLookup(paths: ReadonlySet<string>) {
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
const stemOf = (path: string): string => path.replace(CODE_ENDING, "");
const nameOf = (path: string): string => posix.basename(stemOf(path));

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}
