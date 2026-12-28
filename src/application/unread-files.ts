import { lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { isDefaultInclude } from "../config";
import type { CodemapDatabase } from "../db";
import { formatCount } from "../format-count";
import { packageNameOfSpecifier } from "../own-packages";
import { getCodemapConfig, isPathExcluded } from "../runtime";
import { hasScriptParts, SCRIPT_PART_KINDS } from "../script-parts";
import type { CallPlace } from "./change-uses";
import {
  includeMatcher,
  listFilesNotCheckedOut,
  listGitFiles,
  listTrackedFiles,
} from "./git-tree";
import { collectFiles } from "./index-engine";

const STYLE_KINDS = ["css", "less", "sass", "scss"];
const STYLE_FILE = new RegExp(`\\.(?:${STYLE_KINDS.join("|")})$`);

export function findFilesLeftOutByInclude(db: CodemapDatabase): string[] {
  const config = getCodemapConfig();
  if (isDefaultInclude(config.include)) return [];
  const indexed = db.query("SELECT 1 FROM files WHERE path = ?");
  return listFilesOfKinds(SCRIPT_PART_KINDS, listGitFiles(config)).filter(
    (path) => !indexed.get(path),
  );
}

function listFilesOfKinds(
  kinds: readonly string[],
  inGit: Iterable<string> | null,
): string[] {
  const config = getCodemapConfig();
  const files =
    inGit === null
      ? collectFiles({
          config: { ...config, include: [`**/*.{${kinds.join(",")}}`] },
        })
      : ofKinds(kinds, inGit).filter((path) =>
          lstatSync(join(config.root, path), {
            throwIfNoEntry: false,
          })?.isFile(),
        );
  return withoutPlainMdx(files.sort());
}

function ofKinds(kinds: readonly string[], files: Iterable<string>) {
  const { excludeTrackedDirNames } = getCodemapConfig();
  const isWanted = new RegExp(`\\.(?:${kinds.join("|")})$`);
  const wanted: string[] = [];
  for (const path of files) {
    if (isWanted.test(path) && !isPathExcluded(path, excludeTrackedDirNames)) {
      wanted.push(path);
    }
  }
  return wanted;
}

const withoutPlainMdx = (files: readonly string[]): string[] =>
  files.filter(
    (path) =>
      !path.endsWith(".mdx") || hasImport(join(getCodemapConfig().root, path)),
  );

export const findCodeNotCheckedOut = (): string[] =>
  listFilesNotCheckedOut(getCodemapConfig().root).filter(
    (path) => /\.[cm]?[jt]sx?$/.test(path) || hasScriptParts(path),
  );

export function notCheckedOutNotice(
  files: readonly string[],
  countsOutsideIndex: boolean,
): string | undefined {
  const { include, excludeDirNames } = getCodemapConfig();
  const isIncluded = includeMatcher(include);
  const missing = countsOutsideIndex
    ? files
    : files.filter(
        (path) =>
          isIncluded?.(path) !== false &&
          !isPathExcluded(path, excludeDirNames),
      );
  if (missing.length === 0) return undefined;
  const subject =
    missing.length === 1
      ? "1 code file isn't"
      : `${formatCount(missing.length)} code files aren't`;
  return `This list is unsafe: ${subject} checked out (\`git sparse-checkout\`), so code that only they use is listed as unused. Check out the whole repository with \`git sparse-checkout disable\`, then ask again.`;
}

export function leftOutFilesNotice(
  files: readonly string[],
  effect: string,
): string | undefined {
  const counts = SCRIPT_PART_KINDS.flatMap((kind) => {
    const n = files.filter((path) => path.endsWith(`.${kind}`)).length;
    return n === 0
      ? []
      : [`${formatCount(n)} .${kind} ${n === 1 ? "file" : "files"}`];
  });
  if (counts.length === 0) return undefined;
  const [verb, them] =
    files.length === 1 ? ["isn't", "it"] : ["aren't", "them"];
  return `This list is unsafe: ${new Intl.ListFormat("en-GB").format(counts)} ${verb} read, ${effect}. \`include\` in the Codemap config leaves ${them} out.`;
}

export const missingCallsNotice = (db: CodemapDatabase): string | undefined =>
  leftOutFilesNotice(
    findFilesLeftOutByInclude(db),
    "so calls in them are missing",
  );

function hasImport(file: string): boolean {
  try {
    return /^import\s/m.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

export interface SoughtText {
  text: string;
  readFrom: (line: string) => string[];
  isImport: boolean;
  isInStyles?: boolean;
}

export type SearchUnread = (wanted: readonly SoughtText[]) => CallPlace[];

export function createUnreadSearch(
  root: string,
  db: CodemapDatabase,
  changedPaths: ReadonlySet<string>,
): SearchUnread {
  let unread: { files: Set<string>; withKnownImports: Set<string> } | undefined;
  const texts = new Map<string, string>();
  const readText = (path: string): string => {
    const text = texts.get(path) ?? readFileSync(join(root, path), "utf8");
    texts.set(path, text);
    return text;
  };
  return (wanted) => {
    unread ??= {
      files: new Set([
        ...listFilesOfKinds(
          [...SCRIPT_PART_KINDS, ...STYLE_KINDS],
          listTrackedOrChanged(root, changedPaths) ??
            listGitFiles(getCodemapConfig()),
        ),
        ...readPaths(db, "SELECT DISTINCT file_path AS path FROM parse_errors"),
      ]),
      withKnownImports: new Set(
        readPaths(
          db,
          `SELECT path FROM import_only_files
           WHERE path NOT IN (SELECT file_path FROM parse_errors)`,
        ),
      ),
    };
    const { files, withKnownImports } = unread;
    return [...files].flatMap((file_path) => {
      const isStyle = STYLE_FILE.test(file_path);
      const sought = wanted.filter(({ isImport, isInStyles }) =>
        isStyle ? isInStyles : !isImport || !withKnownImports.has(file_path),
      );
      if (sought.length === 0) return [];
      const text = readText(file_path);
      const inText = sought.filter((name) => text.includes(name.text));
      if (inText.length === 0) return [];
      const index = text
        .split("\n")
        .findIndex((line) =>
          inText.some((name) => name.readFrom(line).includes(name.text)),
        );
      return index === -1 ? [] : [{ file_path, line_start: index + 1 }];
    });
  };
}

function listTrackedOrChanged(
  root: string,
  changedPaths: ReadonlySet<string>,
): Set<string> | undefined {
  const { excludeDirNames } = getCodemapConfig();
  const changed = [...changedPaths].filter(
    (path) => !isPathExcluded(path, excludeDirNames),
  );
  const tracked = listTrackedFiles(root);
  return tracked && new Set([...tracked, ...changed]);
}

const readPaths = (db: CodemapDatabase, sql: string): string[] =>
  db
    .query<{ path: string }>(sql)
    .all()
    .map(({ path }) => path);

const importNameOf = (path: string): string =>
  posix.basename(
    path.replace(/\.[cm]?[jt]sx?$/, "").replace(/(?<=.)\/index$/, ""),
  );

const readStrings = (line: string): string[] =>
  [...line.matchAll(/(["'])(.+?)\1/g)].map((match) => match[2]!);

const readWords = (line: string): string[] =>
  line.match(/[\p{L}\p{N}_$]+/gu) ?? [];

export const importOfFile = (path: string): SoughtText => ({
  text: importNameOf(path),
  readFrom: (line) => readStrings(line).map(importNameOf),
  isImport: true,
});

export const importOfPackage = (name: string): SoughtText => ({
  text: name,
  readFrom: (line) =>
    readStrings(line).map((source) =>
      packageNameOfSpecifier(source.replace(/^~/, "")),
    ),
  isImport: true,
  isInStyles: true,
});

export const wordInCode = (text: string): SoughtText => ({
  text,
  readFrom: readWords,
  isImport: false,
});
