import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { extname, join, posix } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { TEST_PATH_GLOBS } from "../db";
import { globMatches } from "../glob-match";
import { globSync } from "../glob-sync";
import { pathRealpathEscapesProjectRoot } from "../path-containment";
import { toProjectPath } from "../repo-paths";
import { includeMatcher } from "./git-tree";
import { listGitFiles } from "./index-engine";
import { STATE_DIR_DEFAULT, STATE_GENERATED_FILES } from "./state-dir";
import type { SearchRequest } from "./text-search";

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
  return isCode(path) ? "code" : "other";
}

export function isCode(path: string): boolean {
  return CODE_EXTENSIONS.has(extname(path).toLowerCase());
}

export function listSearchFiles(
  config: ResolvedCodemapConfig,
  {
    inPath,
    files: given,
    allowNoFiles,
  }: Pick<SearchRequest, "inPath" | "files" | "allowNoFiles">,
): string[] {
  const { root } = config;
  const isGenerated = createGeneratedCheck(config);
  const listed =
    given ??
    listGitFiles({ root, excludeDirNames: new Set() }) ??
    listFolder(config, isGenerated, "");
  const files = [...listed].filter((path) => !isGenerated(path)).sort();
  if (inPath === undefined) return files;
  const wanted = keepFilesIn(root, files, toProjectPath(root, inPath));
  if (wanted.length === 0 && !allowNoFiles) {
    throw new Error(`No files in "${inPath}".`);
  }
  return wanted;
}

function createGeneratedCheck({
  root,
  stateDir,
}: ResolvedCodemapConfig): (path: string) => boolean {
  const folder = toProjectPath(root, stateDir);
  const generated = STATE_GENERATED_FILES.flatMap((name) => [
    `/${posix.join(folder, name)}`,
    `/${STATE_DIR_DEFAULT}/${name}`,
  ]);
  return (path) => generated.some((name) => `/${path}`.startsWith(name));
}

function listFolder(
  config: ResolvedCodemapConfig,
  isGenerated: (path: string) => boolean,
  folder: string,
): string[] {
  const { root, excludeDirNames } = config;
  let entries: Dirent[];
  try {
    entries = readdirSync(join(root, folder), { withFileTypes: true });
  } catch {
    return [folder];
  }
  return entries.flatMap((entry) => {
    const path = folder + entry.name;
    if (!entry.isDirectory()) return [path];
    if (excludeDirNames.has(entry.name)) return [];
    if (isGenerated(`${path}/`)) return [];
    return listFolder(config, isGenerated, `${path}/`);
  });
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
// External: without O_NONBLOCK, opening a named pipe waits for a writer. Windows has none of these flags.
const READ_ONLY =
  constants.O_RDONLY |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

type Problem =
  | "binary"
  | "links"
  | "missing"
  | "pipes"
  | "repositories"
  | "too_big"
  | "unreadable";

export type FileRead = { bytes: Buffer } | { problem: Problem };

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
      return { problem: whyNotOpened(root, absolute) };
    }
    try {
      const stat = fstatSync(file);
      if (!stat.isFile()) return { problem: whyNotOpened(root, absolute) };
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

function whyNotOpened(root: string, path: string): Problem {
  try {
    const own = lstatSync(path, { throwIfNoEntry: false });
    const stat = statSync(path, { throwIfNoEntry: false });
    if (own === undefined || stat === undefined) return "missing";
    const isLink = own.isSymbolicLink();
    if (isLink && pathRealpathEscapesProjectRoot(root, path)) return "links";
    if (!stat.isFile() && !stat.isDirectory()) return "pipes";
    if (isLink) return "missing";
    accessSync(path, constants.R_OK);
    return stat.isDirectory() ? "repositories" : "unreadable";
  } catch {
    return "unreadable";
  }
}
