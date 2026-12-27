import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { extname, join, relative, sep } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { TEST_PATH_GLOBS } from "../db";
import { globMatches } from "../glob-match";
import { globSync } from "../glob-sync";
import { toProjectPath } from "../repo-paths";
import { includeMatcher } from "./git-tree";
import { listGitFiles } from "./index-engine";

export type SearchSection = "code" | "tests" | "other";

const CODE_EXTENSIONS = new Set(
  (
    "ts tsx mts cts js jsx mjs cjs vue svelte astro " +
    "c cc cpp cs dart ex exs go h hpp java kt kts lua php pl ps1 py rb rs scala sh sql swift"
  )
    .split(" ")
    .map((extension) => `.${extension}`),
);

export function sectionOf(
  path: string,
  indexedTests: ReadonlySet<string>,
): SearchSection {
  const isTest =
    indexedTests.has(path) ||
    TEST_PATH_GLOBS.some((glob) => globMatches(glob, `/${path}`));
  if (isTest) return "tests";
  return CODE_EXTENSIONS.has(extname(path).toLowerCase()) ? "code" : "other";
}

export function listSearchFiles(
  config: ResolvedCodemapConfig,
  inPath: string | undefined,
): string[] {
  const { root, stateDir, excludeDirNames } = config;
  const folders = [...excludeDirNames].map((name) => `**/${name}/**`);
  const ownFolder = relative(root, stateDir).split(sep).join("/");
  const files = [
    ...(listGitFiles(root) ??
      globSync("**/*", root, { ignore: [...folders, `${ownFolder}/**`] })),
  ].sort();
  if (inPath === undefined) return files;
  const wanted = keepFilesIn(root, files, toProjectPath(root, inPath));
  if (wanted.length === 0) throw new Error(`No files in "${inPath}".`);
  return wanted;
}

function keepFilesIn(root: string, files: string[], inPath: string): string[] {
  const wanted = inPath.replace(/\/$/, "");
  if (wanted === "" || wanted === ".") return files;
  const below = files.filter(
    (path) => path === wanted || path.startsWith(`${wanted}/`),
  );
  if (below.length > 0 || !/[*?[{]/.test(wanted)) return below;
  const pattern = wanted.includes("/") ? wanted : `**/${wanted}`;
  const isMatch = includeMatcher([pattern]);
  if (isMatch !== undefined) return files.filter(isMatch);
  const ignore = ["**/node_modules/**", "**/.git/**"];
  const matches = new Set(globSync(pattern, root, { ignore }));
  return files.filter((path) => matches.has(path));
}

export const MAX_FILE_MB = 20;
const BINARY_HEAD_BYTES = 8_000;
// External: without O_NONBLOCK, opening a named pipe waits for a writer. Windows has neither.
const READ_ONLY = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

export type FileRead =
  | { bytes: Buffer }
  | { problem: "binary" | "too_big" | "unreadable" | "repository" | "missing" };

export function createFileReader(root: string): (path: string) => FileRead {
  let buffer = Buffer.allocUnsafe(1024 * 1024);

  const fill = (file: number, from: number, to: number): number => {
    let end = from;
    while (end < to) {
      const count = readSync(file, buffer, end, to - end, null);
      if (count === 0) break;
      end += count;
    }
    return end;
  };

  return (path) => {
    const absolute = join(root, path);
    let file: number;
    try {
      file = openSync(absolute, READ_ONLY);
    } catch {
      return { problem: whyNotOpened(absolute) };
    }
    try {
      const stat = fstatSync(file);
      if (!stat.isFile()) return { problem: whyNotOpened(absolute) };
      const headLength = fill(file, 0, Math.min(stat.size, BINARY_HEAD_BYTES));
      if (buffer.subarray(0, headLength).includes(0)) {
        return { problem: "binary" };
      }
      if (stat.size > MAX_FILE_MB * 1024 * 1024) return { problem: "too_big" };
      if (stat.size > buffer.length) {
        buffer = Buffer.concat([buffer.subarray(0, headLength)], stat.size);
      }
      return { bytes: buffer.subarray(0, fill(file, headLength, stat.size)) };
    } catch {
      return { problem: "unreadable" };
    } finally {
      closeSync(file);
    }
  };
}

function whyNotOpened(path: string): "unreadable" | "repository" | "missing" {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return "repository";
  return stat?.isFile() ? "unreadable" : "missing";
}
