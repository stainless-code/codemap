import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findGitIndexFile,
  GIT_PATH_BUFFER_BYTES,
  missingFilesMessage,
  runGit,
} from "./application/git-tree";
import { createWrittenByCodemapCheck } from "./application/state-dir";
import { createDiskSpelling, foldPath } from "./disk-spelling";
import { gitSpawnEnv } from "./git-env";
import { projectRepoPrefix } from "./repo-paths";
import { getStateDir } from "./runtime";

export function getFilesChangedSince(
  ref: string,
  root: string,
  env?: NodeJS.ProcessEnv,
  options?: { renamesAsChanges?: boolean; stateDir?: string | undefined },
): { ok: true; files: Set<string> } | { ok: false; error: string } {
  if (!ref || ref.trim() === "") {
    return { ok: false, error: "--changed-since requires a non-empty ref" };
  }

  const runEnv = env ?? gitSpawnEnv(root);
  const verify = spawnSync(
    "git",
    ["rev-parse", "--show-prefix", "--verify", `${ref}^{commit}`],
    {
      cwd: root,
      env: runEnv,
    },
  );
  if (verify.status !== 0) {
    const stderr = verify.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: cannot resolve "${ref}" to a commit${stderr ? ` (${stderr})` : ""}`,
    };
  }

  const diff = spawnSync(
    "git",
    [
      "diff",
      "--name-only",
      "-z",
      "--relative",
      ...(options?.renamesAsChanges === true ? ["--no-renames"] : []),
      `${ref}...HEAD`,
    ],
    {
      cwd: root,
      env: runEnv,
      maxBuffer: GIT_PATH_BUFFER_BYTES,
    },
  );
  if (diff.status !== 0) {
    const stderr = diff.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: ${missingFilesMessage(ref, stderr) ?? `git diff failed${stderr ? ` (${stderr})` : ""}`}`,
    };
  }

  const status = spawnSync(
    "git",
    ["status", "--porcelain", "-z", "--no-renames", "-uall", "--", "."],
    {
      cwd: root,
      maxBuffer: GIT_PATH_BUFFER_BYTES,
      env: { ...runEnv, GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  if (status.status !== 0) {
    const stderr = status.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: git status failed${stderr ? ` (${stderr})` : ""}`,
    };
  }

  const [prefix = ""] = verify.stdout.toString().split("\n");
  const diffFiles = diff.stdout.toString().split("\0").filter(Boolean);
  const statusFiles = status.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice("XY ".length + prefix.length));

  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  const isWrittenByCodemap = createWrittenByCodemapCheck(
    root,
    options?.stateDir ?? getStateDir(),
  );
  return {
    ok: true,
    files: new Set(
      [...diffFiles, ...statusFiles]
        .filter((path) => !isWrittenByCodemap(path))
        .map(spell),
    ),
  };
}

export interface ChangedFile {
  before?: string;
  after?: string;
}

export function movedPaths(files: readonly ChangedFile[]): Map<string, string> {
  return new Map(
    files.flatMap(({ before, after }) =>
      before === undefined || after === undefined || before === after
        ? []
        : [[before, after]],
    ),
  );
}

function readGitPaths(
  root: string,
  args: string[],
  options?: { env: NodeJS.ProcessEnv; input?: Buffer },
): string[] {
  const { status, stdout, stderr } = runGit(root, args, options);
  if (status !== 0) {
    throw new Error(`codemap: git ${args[0]} failed (${stderr.trim()})`);
  }
  return stdout.split("\0").filter(Boolean);
}

function withFilesInIndex<T>(
  root: string,
  commit: string,
  untracked: readonly string[],
  read: (env: NodeJS.ProcessEnv) => T,
): T {
  const index = findGitIndexFile(root);
  if (untracked.length === 0 || index === undefined) return read({});
  const folder = mkdtempSync(join(tmpdir(), "codemap-git-"));
  try {
    const env = { GIT_INDEX_FILE: join(folder, "index") };
    const written = statSync(index, { throwIfNoEntry: false })?.mtimeMs;
    if (written !== undefined) {
      copyFileSync(index, env.GIT_INDEX_FILE);
      // https://git-scm.com/docs/racy-git: a newer index hides edits.
      const seconds = Math.floor(written / 1000);
      utimesSync(env.GIT_INDEX_FILE, seconds, seconds);
    }
    // External: Git reads such a file from the disk, so any object ID will do.
    const entries = untracked.map((path) => `100644 ${commit}\t${path}\0`);
    readGitPaths(root, ["update-index", "-z", "--index-info"], {
      env,
      input: Buffer.from(entries.join("")),
    });
    return read(env);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export function readFilesChangedToWorkingTree(
  commit: string,
  root: string,
): { files: ChangedFile[]; outside_project: number } {
  const isWrittenByCodemap = createWrittenByCodemapCheck(root, getStateDir());
  const diskSpelling = createDiskSpelling(root);
  const { tracked, untracked } = listFiles(
    root,
    { withTracked: diskSpelling !== undefined },
    isWrittenByCodemap,
  );
  const prefix = projectRepoPrefix(root);
  const records = withFilesInIndex(
    root,
    commit,
    untracked.map((path) => (prefix === "" ? path : `${prefix}/${path}`)),
    (env) =>
      readGitPaths(
        root,
        [
          "diff",
          "--name-status",
          "-z",
          "--find-renames=50%",
          "-l1000",
          "--no-ext-diff",
          "--ignore-submodules=dirty",
          commit,
        ],
        { env },
      ),
  );

  const inProject = (path: string): string | undefined => {
    if (prefix === "") return path;
    return path.startsWith(`${prefix}/`)
      ? path.slice(prefix.length + 1)
      : undefined;
  };
  const spell = diskSpelling ?? ((path: string) => path);
  const repositories = untracked.filter((path) => path.endsWith("/"));
  const files: ChangedFile[] = repositories.map((path) => ({
    after: spell(path),
  }));
  let outside = 0;
  for (let i = 0; i < records.length;) {
    const status = records[i++]!;
    const isRename = status.startsWith("R");
    const first = inProject(records[i++]!);
    const second = isRename ? inProject(records[i++]!) : first;
    const file: ChangedFile = {};
    if (first !== undefined && status !== "A") file.before = first;
    if (second !== undefined && status !== "D") file.after = spell(second);
    const path = file.after ?? file.before;
    if (path === undefined) outside++;
    else if (!isWrittenByCodemap(path)) files.push(file);
  }
  const trackedOnDisk = tracked.map(spell);
  const canBeRespelled =
    diskSpelling !== undefined &&
    (trackedOnDisk.some((path, i) => path !== tracked[i]) ||
      files.some(
        ({ before, after }) => before !== undefined && before !== after,
      ));
  if (!canBeRespelled) return { files, outside_project: outside };

  const inBase = readGitPaths(root, [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    commit,
  ]).filter((path) => !isWrittenByCodemap(path));
  return {
    files: joinRespelled(files, inBase, [
      ...trackedOnDisk,
      ...untracked.map(spell),
    ]),
    outside_project: outside,
  };
}

function listFiles(
  root: string,
  { withTracked }: { withTracked: boolean },
  isLeftOut: (path: string) => boolean,
): { tracked: string[]; untracked: string[] } {
  const tracked: string[] = [];
  const untracked: string[] = [];
  for (const entry of readGitPaths(root, [
    "ls-files",
    "-t",
    "--others",
    ...(withTracked ? ["--cached"] : []),
    "--exclude-standard",
    "-z",
  ])) {
    const path = entry.slice("? ".length);
    if (isLeftOut(path)) continue;
    (entry.startsWith("? ") ? untracked : tracked).push(path);
  }
  return { tracked, untracked };
}

/**
 * External: on a disk that ignores case or Unicode form, Git doesn't notice a
 * rename that changes nothing else.
 */
export function joinRespelled(
  files: readonly ChangedFile[],
  inBase: readonly string[],
  onDisk: readonly string[],
): ChangedFile[] {
  const moved = movedPaths(files);
  const gone = groupByFold(inBase, [...onDisk, ...moved.keys()]);
  const added = groupByFold(onDisk, [...inBase, ...moved.values()]);
  const respelled = new Map<string | undefined, string>();
  for (const [folded, before] of gone) {
    const after = added.get(folded) ?? [];
    if (before.length === 1 && after.length === 1) {
      respelled.set(before[0], after[0]!);
    }
  }
  const namesNow = new Set<string | undefined>(respelled.values());
  return [
    ...files.filter(
      ({ before, after }) => !respelled.has(before) && !namesNow.has(after),
    ),
    ...[...respelled].map(([before, after]) => ({ before, after })),
  ];
}

function groupByFold(
  paths: readonly string[],
  except: readonly string[],
): Map<string, string[]> {
  const known = new Set(except);
  const rest = [...new Set(paths)].filter((path) => !known.has(path));
  return Map.groupBy(rest, foldPath);
}

export const PATH_COLUMNS = [
  "path",
  "file_path",
  "from_path",
  "to_path",
  "resolved_path",
] as const;

export function filterRowsByChangedFiles(
  rows: unknown[],
  changed: Set<string>,
): unknown[] {
  return rows.filter((row) => {
    if (typeof row !== "object" || row === null) return true;
    const obj = row as Record<string, unknown>;
    let sawPathColumn = false;
    for (const col of PATH_COLUMNS) {
      const v = obj[col];
      if (typeof v === "string") {
        sawPathColumn = true;
        if (changed.has(v)) return true;
      }
    }
    return !sawPathColumn;
  });
}
