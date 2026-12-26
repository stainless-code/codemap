import { lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { getCodemapConfig, isPathExcluded } from "../runtime";
import type { CallPlace } from "./change-uses";
import { collectFiles, listGitFiles } from "./index-engine";

export const UNREAD_KINDS = ["astro", "mdx", "svelte", "vue"] as const;

export function findUnreadFiles(): string[] {
  const config = getCodemapConfig();
  const { root, excludeDirNames } = config;
  const inGit = listGitFiles(root);
  const files =
    inGit === undefined
      ? collectFiles({
          config: { ...config, include: [`**/*.{${UNREAD_KINDS.join(",")}}`] },
        })
      : [...inGit]
          .filter(
            (path) =>
              UNREAD_KINDS.some((kind) => path.endsWith(`.${kind}`)) &&
              !isPathExcluded(path, excludeDirNames) &&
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

export type SearchUnread = (
  names: readonly string[],
  file_path: string,
) => CallPlace[];

export function createUnreadSearch(
  root: string,
  findBrokenFiles: () => string[],
): SearchUnread {
  let files: { file_path: string; text: string }[] | undefined;
  return (names, path) => {
    files ??= [...findUnreadFiles(), ...findBrokenFiles()].map((file_path) => ({
      file_path,
      text: readFileSync(join(root, file_path), "utf8"),
    }));
    const wanted = names.map((name) =>
      name === "default"
        ? { text: importNameOf(path), readFrom: readImportNames }
        : { text: name, readFrom: readWords },
    );
    return files.flatMap(({ file_path, text }) => {
      const inText = wanted.filter((name) => text.includes(name.text));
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

const importNameOf = (path: string): string =>
  posix.basename(
    path.replace(/\.[cm]?[jt]sx?$/, "").replace(/(?<=.)\/index$/, ""),
  );

const readImportNames = (line: string): string[] =>
  [...line.matchAll(/(["'])(.+?)\1/g)].map((match) => importNameOf(match[2]!));

const readWords = (line: string): string[] =>
  line.match(/[\p{L}\p{N}_$]+/gu) ?? [];
