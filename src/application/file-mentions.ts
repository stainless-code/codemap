import { posix } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { FILE_MENTIONS_DDL } from "../db";
import type { CodemapDatabase } from "../db";
import { toProjectPath } from "../repo-paths";
import { hasScriptParts } from "../script-parts";
import { sqlSources } from "./sql-sources";
import { createFileReader, listSearchFiles } from "./text-search-files";

const TABLE = "file_mentions";
const VIEW = "unlinked_files";

const CODE_ENDING = /(?:\.d)?\.[cm]?[jt]sx?$/;
const DOCUMENT =
  /(?:\.(?:mdc?|mdx|rst|txt)|(?:^|\/)(?:CODEOWNERS|\.\w+ignore))$/i;
const RECORD_OF_A_TOOL =
  /\.(?:map|snap|tsbuildinfo)$|(?:baseline|suppressions)[^/]*\.json$/;
const COMMENT = /^\s*(?:\/\/|\/?\*|#|<!--)/;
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

export function readsFileMentions(sql: string): boolean {
  return (
    sql.includes(TABLE) && sqlSources(sql).some(({ table }) => table === TABLE)
  );
}

export function fillFileMentions(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
  files?: readonly string[],
): void {
  dropFileMentions(db);
  db.run(FILE_MENTIONS_DDL);
  // External: SQLite looks for a name in `temp` first, so the query reads this copy of the slow view.
  db.run(`CREATE TEMP TABLE ${VIEW} AS SELECT path FROM main.${VIEW}`);
  const mentions = findFileMentions(db, config, files);
  for (let from = 0; from < mentions.length; from += MENTIONS_PER_INSERT) {
    const rows = mentions.slice(from, from + MENTIONS_PER_INSERT);
    db.run(
      `INSERT INTO temp.${TABLE}
       SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?)`,
      [JSON.stringify(rows)],
    );
  }
}

export function dropFileMentions(db: CodemapDatabase): void {
  db.run(`DROP TABLE IF EXISTS temp.${TABLE}`);
  db.run(`DROP TABLE IF EXISTS temp.${VIEW}`);
}

type Mention = [path: string, namedIn: string, line: number, isNote: 0 | 1];
type NameLookup = ReturnType<typeof createNameLookup>;

function findFileMentions(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
  files: readonly string[] | undefined,
): Mention[] {
  const names = createNameLookup(db);
  if (names.isEmpty) return [];
  const ownFolder = `${toProjectPath(config.root, config.stateDir)}/`;
  const read = createFileReader(config.root);
  return listSearchFiles(config, { files }).flatMap((namedIn) => {
    if (RECORD_OF_A_TOOL.test(namedIn) || namedIn.startsWith(ownFolder)) {
      return [];
    }
    const file = read(namedIn);
    if (!("bytes" in file) || file.bytes.length > BIGGEST_FILE) return [];
    const text = file.bytes.toString("utf8");
    return [
      ...findNames(text, namedIn, names),
      ...(isScript(namedIn) ? findNamesWithVariable(text, namedIn, names) : []),
    ];
  });
}

function* findNames(
  text: string,
  namedIn: string,
  names: NameLookup,
): Generator<Mention> {
  const mentionsAt = createMentionsAt(text, namedIn);
  for (const { 0: match, index } of text.matchAll(NAMES)) {
    if (!match.startsWith(".") && !names.isSought(match.slice(1))) continue;
    const path = pathBefore(text, index + match.length);
    const found = names.filesNamed(withoutPunctuation(path), namedIn);
    yield* mentionsAt(index, found);
  }
}

function* findNamesWithVariable(
  text: string,
  namedIn: string,
  names: NameLookup,
): Generator<Mention> {
  const mentionsAt = createMentionsAt(text, namedIn);
  for (const { 1: end = "", index } of text.matchAll(VARIABLE)) {
    const start = pathBefore(text, index);
    const isRelative = start.startsWith(".");
    if (!/^[^/]+\//.test(start)) continue;
    if (!CODE_ENDING.test(end) && !(isRelative && /\w\//.test(start))) continue;
    yield* mentionsAt(index, names.filesBetween(start, end, namedIn));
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

function createMentionsAt(text: string, namedIn: string) {
  const isDocument = DOCUMENT.test(namedIn);
  const lineAt = createLineReader(text);
  return (index: number, paths: readonly string[]): Mention[] => {
    if (paths.length === 0) return [];
    const line = lineAt(index);
    const isNote = isDocument || COMMENT.test(line.text);
    return paths.map((path) => [path, namedIn, line.number, isNote ? 1 : 0]);
  };
}

function createLineReader(text: string) {
  let number = 1;
  let start = 0;
  return (index: number): { number: number; text: string } => {
    for (;;) {
      const next = text.indexOf("\n", start);
      if (next === -1 || next >= index) break;
      start = next + 1;
      number++;
    }
    return { number, text: text.slice(start, index) };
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
  const byName = new Map<string, string[]>();
  const files = readPaths("SELECT path FROM files");
  for (const path of files) {
    if (!CODE_ENDING.test(path) || !sought.has(nameOf(path))) continue;
    push(byStem, stemOf(path), path);
    push(byName, nameOf(path), path);
  }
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

  const filesEndingWith = (end: string): string[] =>
    (byName.get(nameOf(end)) ?? []).filter((path) =>
      `/${stemOf(path)}`.endsWith(`/${stemOf(end)}`),
    );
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

  return {
    isEmpty: unlinked.size === 0,
    isSought: (name: string): boolean =>
      sought.has(stemOf(withoutPunctuation(name))),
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
        const prefix = posix.join(folder, start);
        const found = [...unlinked].filter((path) => {
          if (!path.startsWith(prefix)) return false;
          const rest = stemOf(path).slice(prefix.length);
          const variable = rest.slice(0, rest.length - stemOf(end).length);
          return (
            rest.endsWith(stemOf(end)) &&
            variable !== "" &&
            !variable.includes("/")
          );
        });
        if (found.length > 0) {
          return found.filter((path) => path !== namedIn);
        }
      }
      return [];
    },
  };
}

const isScript = (path: string): boolean =>
  CODE_ENDING.test(path) || hasScriptParts(path);
const stemOf = (path: string): string => path.replace(CODE_ENDING, "");
const nameOf = (path: string): string => posix.basename(stemOf(path));

function push(map: Map<string, string[]>, key: string, value: string): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}
