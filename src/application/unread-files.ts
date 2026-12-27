import { lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { formatCount } from "../format-count";
import { packageNameOfSpecifier } from "../own-packages";
import { getCodemapConfig, isPathExcluded } from "../runtime";
import type { CallPlace } from "./change-uses";
import { listTrackedFiles, takeCheckedFiles } from "./git-tree";
import { collectFiles, listGitFiles } from "./index-engine";

export const UNREAD_KINDS = ["astro", "mdx", "svelte", "vue"] as const;

const STYLE_KINDS = ["css", "less", "sass", "scss"];
const STYLE_FILE = new RegExp(`\\.(?:${STYLE_KINDS.join("|")})$`);

export function findUnreadFiles(
  kinds: readonly string[] = UNREAD_KINDS,
  inGit: Iterable<string> | null = listGitFiles(getCodemapConfig()),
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

export function unreadFilesNotice(
  files: readonly string[],
  effect: string,
): string | undefined {
  const counts = UNREAD_KINDS.flatMap((kind) => {
    const n = files.filter((path) => path.endsWith(`.${kind}`)).length;
    return n === 0
      ? []
      : [`${formatCount(n)} .${kind} ${n === 1 ? "file" : "files"}`];
  });
  if (counts.length === 0) return undefined;
  const verb = files.length === 1 ? "isn't" : "aren't";
  const listed = counts.join(", ").replace(/, ([^,]*)$/, " and $1");
  return `This list is unsafe: ${listed} ${verb} read, ${effect}.`;
}

export function missingCallsNotice(root: string): string | undefined {
  const checked = takeCheckedFiles(root);
  const files =
    checked === undefined
      ? findUnreadFiles(UNREAD_KINDS, listTrackedFiles(root) ?? null)
      : withoutPlainMdx(ofKinds(UNREAD_KINDS, checked));
  return unreadFilesNotice(files, "so calls in them are missing");
}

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
  isInStyles?: boolean;
}

export type SearchUnread = (wanted: readonly SoughtText[]) => CallPlace[];

export function createUnreadSearch(
  root: string,
  db: CodemapDatabase,
  changedPaths: ReadonlySet<string>,
): SearchUnread {
  let files: string[] | undefined;
  const texts = new Map<string, string>();
  const readText = (path: string): string => {
    const text = texts.get(path) ?? readFileSync(join(root, path), "utf8");
    texts.set(path, text);
    return text;
  };
  return (wanted) => {
    files ??= [
      ...findUnreadFiles(
        [...UNREAD_KINDS, ...STYLE_KINDS],
        listTrackedOrChanged(root, changedPaths),
      ),
      ...findBrokenFiles(db),
    ];
    return files.flatMap((file_path) => {
      const isStyle = STYLE_FILE.test(file_path);
      const sought = wanted.filter(({ isInStyles }) => !isStyle || isInStyles);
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

const findBrokenFiles = (db: CodemapDatabase): string[] =>
  db
    .query<{ file_path: string }>("SELECT DISTINCT file_path FROM parse_errors")
    .all()
    .map(({ file_path }) => file_path);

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
});

export const importOfPackage = (name: string): SoughtText => ({
  text: name,
  readFrom: (line) =>
    readStrings(line).map((source) =>
      packageNameOfSpecifier(source.replace(/^~/, "")),
    ),
  isInStyles: true,
});

export const wordInCode = (text: string): SoughtText => ({
  text,
  readFrom: readWords,
});
