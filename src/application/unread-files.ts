import { lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { packageNameOfSpecifier } from "../own-packages";
import { getCodemapConfig, isPathExcluded } from "../runtime";
import type { CallPlace } from "./change-uses";
import { listTrackedFiles } from "./git-tree";
import { collectFiles, listGitFiles } from "./index-engine";

export const UNREAD_KINDS = ["astro", "mdx", "svelte", "vue"] as const;

const STYLE_KINDS = ["css", "less", "sass", "scss"];
const STYLE_FILE = new RegExp(`\\.(?:${STYLE_KINDS.join("|")})$`);

export function findUnreadFiles(
  kinds: readonly string[] = UNREAD_KINDS,
  inGit: Iterable<string> | null = listGitFiles(getCodemapConfig()),
): string[] {
  const config = getCodemapConfig();
  const { root, excludeTrackedDirNames } = config;
  const files =
    inGit === null
      ? collectFiles({
          config: { ...config, include: [`**/*.{${kinds.join(",")}}`] },
        })
      : [...inGit]
          .filter(
            (path) =>
              kinds.some((kind) => path.endsWith(`.${kind}`)) &&
              !isPathExcluded(path, excludeTrackedDirNames) &&
              lstatSync(join(root, path), {
                throwIfNoEntry: false,
              })?.isFile(),
          )
          .sort();
  return files.filter(
    (path) => !path.endsWith(".mdx") || hasImport(join(root, path)),
  );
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
