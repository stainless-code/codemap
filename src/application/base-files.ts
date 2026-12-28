import { readlinkSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";

import { resolveFileSettings } from "../config";
import type { CodemapUserConfig } from "../config";
import { NEAREST_TSCONFIG } from "../constants";
import { isInFolder } from "../own-packages";
import { canonicalFsPath } from "../path-containment";
import type { PathRemap } from "../path-containment";
import { createTsconfigReader } from "../tsconfig";
import { writeCommitFiles, writeEmptyFiles } from "./commit-files";
import type { Commit, CommitFile } from "./commit-files";
import { pickFilesToRead } from "./index-engine";
import { RESOLVER_FILE_NAMES } from "./index-fingerprint";
import { LOCKFILE_NAMES } from "./lockfile-peers";

const READ_BY_NAME: ReadonlySet<string> = new Set([
  ...RESOLVER_FILE_NAMES,
  ...LOCKFILE_NAMES,
]);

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

export function pickFromList(
  userConfig: CodemapUserConfig,
  paths: string[],
): string[] {
  const settings = resolveFileSettings(userConfig, (name) => {
    const folder = posix.normalize(name);
    return paths.some((path) => path !== folder && isInFolder(folder, path));
  });
  return pickFilesToRead(settings, paths);
}

export function createBaseFiles({
  commit,
  projectFolder,
  destRoot,
  userConfig = {},
  withAllFiles = false,
}: BaseFilesOptions) {
  const byPath = new Map(commit.files.map((file) => [file.path, file]));
  const read = new Set<CommitFile>();
  const forbidden: CommitFile[] = [];

  function writeToRead(files: Iterable<CommitFile>): void {
    const wanted = [...new Set(files)];
    for (const file of wanted) read.add(file);
    forbidden.push(...writeCommitFiles(commit, wanted, destRoot));
  }

  function writeKnownFiles(): void {
    const own = filesByProjectPath(commit, projectFolder);
    const plain = [...own].filter(([, { kind }]) => kind === "file");
    const picked = new Set(
      withAllFiles
        ? own.keys()
        : pickFromList(
            userConfig,
            plain.map(([path]) => path),
          ),
    );
    writeToRead([
      ...[...own]
        .filter(([path, { kind }]) => kind !== "file" || picked.has(path))
        .map(([, file]) => file),
      ...commit.files.filter(({ path }) =>
        READ_BY_NAME.has(posix.basename(path)),
      ),
    ]);
    const others = plain.map(([, file]) => file).filter((f) => !read.has(f));
    forbidden.push(...writeEmptyFiles(others, destRoot));
  }

  function linkTargets(): string[] {
    return [...read]
      .filter((file) => file.kind === "link" && !forbidden.includes(file))
      .map(({ path }) => {
        const target = readlinkSync(join(destRoot, path));
        return posix.join(posix.dirname(path), target.split(sep).join("/"));
      });
  }

  function tsconfigInputs(remapPrefixes: readonly PathRemap[]): string[] {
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
    return [...inputs].map((path) => relative(root, path).split(sep).join("/"));
  }

  function writeFilesNamedByOthers(remapPrefixes: readonly PathRemap[]): void {
    for (;;) {
      const named = [...tsconfigInputs(remapPrefixes), ...linkTargets()];
      const unread = named
        .flatMap((path) => byPath.get(path) ?? [])
        .filter((file) => !read.has(file));
      if (unread.length === 0) return;
      writeToRead(unread);
    }
  }

  return {
    writeKnownFiles,
    writeFilesNamedByOthers,
    forbiddenPaths: (): string[] =>
      forbidden
        .map(({ path }) => posix.relative(projectFolder, path))
        .toSorted(),
  };
}
