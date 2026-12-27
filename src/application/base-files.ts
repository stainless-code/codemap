import { readlinkSync } from "node:fs";
import { extname, join, posix, relative, resolve, sep } from "node:path";

import { IMPORTING_EXTENSIONS } from "../adapters/builtin";
import { resolveFileSettings } from "../config";
import type { CodemapUserConfig } from "../config";
import { NEAREST_TSCONFIG } from "../constants";
import { isInFolder } from "../own-packages";
import { canonicalFsPath } from "../path-containment";
import type { PathRemap } from "../path-containment";
import { createTsconfigReader } from "../tsconfig";
import { writeCommitFiles, writeEmptyFiles } from "./commit-files";
import type { Commit, CommitFile } from "./commit-files";
import { runGit } from "./git-tree";
import { pickFilesToRead } from "./index-engine";
import { RESOLVER_FILE_NAMES } from "./index-fingerprint";
import { LOCKFILE_NAMES } from "./lockfile-peers";
import { isManifest } from "./package-manifests";

const READ_BY_NAME: ReadonlySet<string> = new Set([
  ...RESOLVER_FILE_NAMES,
  ...LOCKFILE_NAMES,
]);

const HIDDEN_PART = /^(?:[^./][^/]*\/)*\.[^/]+/;

export interface BaseFilesOptions {
  commit: Commit;
  projectFolder: string;
  destRoot: string;
  userConfig?: CodemapUserConfig | undefined;
  withAllFiles?: boolean | undefined;
}

export function filesByProjectPath(
  { files }: Commit,
  projectFolder: string,
): Map<string, CommitFile> {
  if (projectFolder === "") return new Map(files.map((f) => [f.path, f]));
  const start = `${projectFolder}/`;
  return new Map(
    files
      .filter(({ path }) => path.startsWith(start))
      .map((file) => [file.path.slice(start.length), file]),
  );
}

export function createBaseFiles({
  commit,
  projectFolder,
  destRoot,
  userConfig = {},
  withAllFiles = false,
}: BaseFilesOptions) {
  const byPath = new Map(commit.files.map((file) => [file.path, file]));
  const own = filesByProjectPath(commit, projectFolder);
  const read = new Set<CommitFile>();
  const onlyLookedFor = new Set<CommitFile>();
  const forbidden = new Set<CommitFile>();

  function writeToRead(files: Iterable<CommitFile>): void {
    const wanted = [...new Set(files)];
    for (const file of wanted) read.add(file);
    for (const file of writeCommitFiles(commit, wanted, destRoot)) {
      forbidden.add(file);
    }
  }

  function writeToLookFor(files: readonly CommitFile[]): void {
    const { plain = [], other = [] } = Object.groupBy(files, ({ kind }) =>
      kind === "file" ? "plain" : "other",
    );
    for (const file of files) onlyLookedFor.add(file);
    for (const file of [
      ...writeEmptyFiles(plain, destRoot),
      ...writeCommitFiles(commit, other, destRoot),
    ]) {
      forbidden.add(file);
    }
  }

  function writeKnownFiles(): void {
    const paths = [...own.keys()];
    const settings = resolveFileSettings(userConfig, (name) => {
      const folder = posix.normalize(name);
      return paths.some((path) => path !== folder && isInFolder(folder, path));
    });
    const plain = paths.filter((path) => own.get(path)!.kind === "file");
    const picked = withAllFiles ? paths : pickFilesToRead(settings, plain);
    writeToRead([
      ...picked.map((path) => own.get(path)!),
      ...commit.files.filter(({ path }) =>
        READ_BY_NAME.has(posix.basename(path)),
      ),
    ]);
    writeToLookFor(
      [...own]
        .filter(([path, file]) => !read.has(file) && !HIDDEN_PART.test(path))
        .map(([, file]) => file),
    );
  }

  function linkTargets(files: Iterable<CommitFile>): string[] {
    return [...files]
      .filter((file) => file.kind === "link" && !forbidden.has(file))
      .map(({ path }) => {
        const target = readlinkSync(join(destRoot, path));
        return posix.join(posix.dirname(path), target.split(sep).join("/"));
      });
  }

  function findTsconfigs(remapPrefixes: readonly PathRemap[]): CommitFile[] {
    const { tsconfigPath } = userConfig;
    if (tsconfigPath === null) return [];
    const root = canonicalFsPath(destRoot);
    const setting =
      tsconfigPath === undefined
        ? NEAREST_TSCONFIG
        : resolve(root, projectFolder, tsconfigPath);
    const start =
      setting === NEAREST_TSCONFIG
        ? [...read]
            .filter(({ path }) => posix.basename(path) === "tsconfig.json")
            .map(({ path }) => join(root, path))
        : [setting];
    const inputs = createTsconfigReader(setting, remapPrefixes).inputsOf(start);
    return [...inputs].flatMap(
      (path) => byPath.get(relative(root, path).split(sep).join("/")) ?? [],
    );
  }

  function writeNamedFiles(remapPrefixes: readonly PathRemap[]): void {
    let tsconfigs: CommitFile[];
    for (;;) {
      tsconfigs = findTsconfigs(remapPrefixes);
      const targets = linkTargets(read).flatMap(
        (path) => byPath.get(path) ?? [],
      );
      const unread = [...tsconfigs, ...targets].filter(
        (file) => !read.has(file),
      );
      if (unread.length === 0) break;
      writeToRead(unread);
    }

    const hidden = [...own].flatMap(([path, file]) => {
      const part = HIDDEN_PART.exec(path)?.[0];
      return part === undefined || read.has(file) ? [] : [{ part, file }];
    });
    if (hidden.length === 0) return;
    const extended = new Set(tsconfigs);
    const canNameFiles = [...own].filter(
      ([path, file]) =>
        read.has(file) &&
        (isCode(path) || isManifest(path) || extended.has(file)),
    );
    const partsInUse = new Set(
      [
        ...canNameFiles.map(([path]) => path),
        ...linkTargets([...read, ...onlyLookedFor]).map((path) =>
          posix.relative(projectFolder, path),
        ),
      ].map((path) => HIDDEN_PART.exec(path)?.[0]),
    );
    const names = findNames(
      new Set(hidden.map(({ part }) => posix.basename(part))),
      join(destRoot, projectFolder),
    );
    writeToLookFor(
      hidden
        .filter(
          ({ part }) =>
            partsInUse.has(part) ||
            names.has(posix.basename(part).toLowerCase()),
        )
        .map(({ file }) => file),
    );
  }

  return {
    writeKnownFiles,
    writeNamedFiles,
    forbiddenPaths: (): string[] =>
      [...forbidden].map(({ path }) => posix.relative(projectFolder, path)),
  };
}

const isCode = (path: string): boolean =>
  IMPORTING_EXTENSIONS.includes(extname(path).toLowerCase());

// External: in a subfolder of a repository `git grep` finds nothing with `:(icase)`.
const inAnyCase = (text: string): string =>
  text.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);

function findNames(names: ReadonlySet<string>, folder: string): Set<string> {
  const { status, stdout, stderr } = runGit(folder, [
    ...["lineNumber", "column"].flatMap((key) => ["-c", `grep.${key}=false`]),
    "grep",
    "--no-index",
    "--no-color",
    "--only-matching",
    "-h",
    "--word-regexp",
    "--ignore-case",
    "--text",
    "--fixed-strings",
    ...[...names].flatMap((name) => ["-e", name]),
    "--",
    ...[...IMPORTING_EXTENSIONS, ".json"].map(
      (extension) => `*${inAnyCase(extension)}`,
    ),
    ":(exclude,glob)**/node_modules/**",
  ]);
  if (status !== 0 && status !== 1) {
    throw new Error(`git grep failed: ${stderr.trim()}`);
  }
  return new Set(stdout.toLowerCase().split("\n"));
}
