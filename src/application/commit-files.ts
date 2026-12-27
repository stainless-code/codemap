import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, sep } from "node:path";

import { missingFilesMessage, readLocalHistory, runGit } from "./git-tree";

// External: git-lfs run by checkout would download pointer targets an
// index never reads; `lfs.skipSmudge` passes a real git-lfs's pointers
// through (the `GIT_LFS_SKIP_SMUDGE` env var instead makes its process
// filter re-clean them), the `cat` override covers a missing git-lfs, and
// `filter.lfs.process` stays put because an empty value makes it fail.
const CHECKOUT_OPTIONS = [
  "-c",
  "lfs.skipSmudge=true",
  "-c",
  "filter.lfs.smudge=cat",
  "-c",
  "filter.lfs.clean=cat",
  "-c",
  "core.longpaths=true",
  "-c",
  "checkout.workers=0",
];

export interface CommitFile {
  path: string;
  kind: "file" | "link" | "repository";
  treeRecord: string;
}

export interface Commit {
  gitTop: string;
  sha: string;
  files: CommitFile[];
}

type ForbiddenFiles = CommitFile[];

const KINDS: Record<string, CommitFile["kind"]> = {
  "120000": "link",
  "160000": "repository",
};

export function readCommit(gitTop: string, sha: string): Commit {
  // External: latin1 maps every byte to one character and back, so a name
  // with non-ASCII, a line break or a leading `-` reaches checkout-index
  // verbatim; `-z` keeps git from quoting.
  const { status, stdout, stderr } = runGit(
    gitTop,
    ["ls-tree", "-r", "-z", "--full-tree", sha],
    { encoding: "latin1" },
  );
  if (status !== 0) throw gitError(sha, "ls-tree", stderr);
  const files = stdout
    .split("\0")
    .filter(Boolean)
    .map((record) => ({
      path: Buffer.from(nameIn(record), "latin1").toString("utf8"),
      kind: KINDS[record.slice(0, 6)] ?? "file",
      treeRecord: record,
    }));
  return { gitTop, sha, files };
}

const nameIn = (record: string): string =>
  record.slice(record.indexOf("\t") + 1);

function gitError(sha: string, stage: string, stderr: string): Error {
  const reason = stderr.trim();
  return new Error(
    missingFilesMessage(sha.slice(0, 10), stderr) ??
      `git ${stage} failed for sha ${sha}${reason ? ` (${reason})` : ""}.`,
  );
}

export function writeCommitFiles(
  { gitTop, sha, files: all }: Commit,
  files: readonly CommitFile[],
  destRoot: string,
): ForbiddenFiles {
  if (files.length === 0) return [];
  const indexPath = `${destRoot}.index`;
  const git = (args: string[], lines: string[] = []) =>
    runGit(gitTop, args, {
      env: { GIT_INDEX_FILE: indexPath },
      input: Buffer.from(lines.map((line) => `${line}\0`).join(""), "latin1"),
    });
  const prefix = `--prefix=${destRoot.split(sep).join("/")}/`;
  const checkOut = (wanted: readonly CommitFile[]) =>
    git(
      [...CHECKOUT_OPTIONS, "checkout-index", "-f", "-z", "--stdin", prefix],
      wanted.map(({ treeRecord }) => nameIn(treeRecord)),
    );

  try {
    const attributes = all.filter(
      ({ path }) => posix.basename(path) === ".gitattributes",
    );
    const listed = git(
      ["update-index", "-z", "--index-info"],
      [...attributes, ...files].map(({ treeRecord }) => treeRecord),
    );
    if (listed.status !== 0) throw gitError(sha, "update-index", listed.stderr);
    if (readLocalHistory(gitTop) !== "contents") {
      // External: in a partial clone `git checkout-index` downloads the missing
      // files one by one, a diff downloads them all at once.
      const emptyTree = git(["hash-object", "-t", "tree", "--stdin"]).stdout;
      const download = git([
        "diff-index",
        "--cached",
        "--shortstat",
        emptyTree.trim(),
      ]);
      if (download.status !== 0) {
        throw gitError(sha, "diff-index", download.stderr);
      }
    }

    const checkout = checkOut(files);
    if (checkout.status === 0) return [];
    const missing = files.filter(
      ({ path }) =>
        lstatSync(join(destRoot, path), { throwIfNoEntry: false }) ===
        undefined,
    );
    const forbidden = new Set(writeEmptyFiles(missing, destRoot));
    const { status, stderr } =
      forbidden.size === 0
        ? checkout
        : checkOut(missing.filter((file) => !forbidden.has(file)));
    if (status !== 0) throw gitError(sha, "checkout-index", stderr);
    return [...forbidden];
  } finally {
    rmSync(indexPath, { force: true });
    rmSync(`${indexPath}.lock`, { force: true });
  }
}

const FORBIDDEN: ReadonlySet<unknown> = new Set(["EPERM", "EACCES", "EROFS"]);

export function createFolderMaker(root: string): (folder: string) => boolean {
  const known = new Map([[".", true]]);
  const make = (folder: string): boolean => {
    let isFolder = known.get(folder);
    if (isFolder === undefined) {
      isFolder = make(posix.dirname(folder)) && makeFolder(join(root, folder));
      known.set(folder, isFolder);
    }
    return isFolder;
  };
  return make;
}

function makeFolder(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined) return stat.isDirectory();
  mkdirSync(path);
  return true;
}

export function writeEmptyFiles<T extends Pick<CommitFile, "path">>(
  files: readonly T[],
  root: string,
): T[] {
  const makeFolderOf = createFolderMaker(root);
  return files.filter(({ path }) => {
    try {
      // External: on a disk that ignores case, a link and a folder of a commit can have one name.
      if (makeFolderOf(posix.dirname(path))) {
        writeFileSync(join(root, path), "", { flag: "wx" });
      }
      return false;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "EEXIST") return false;
      if (FORBIDDEN.has(code)) return true;
      throw error;
    }
  });
}
