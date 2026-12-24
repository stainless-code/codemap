import { spawnSync } from "node:child_process";

import { GIT_PATH_BUFFER_BYTES } from "./application/git-tree";
import { createDiskSpelling } from "./disk-spelling";

/**
 * Files changed between `ref` and the working tree — union of:
 * - `git diff --name-only -z <ref>...HEAD` (committed deltas since the merge base)
 * - `git status --porcelain -z --no-renames` (staged + unstaged changes not in the diff)
 *
 * Paths are returned **project-relative, POSIX-style** (matching how `files.path`
 * is stored in the index). The `ref` can be any committish (`origin/main`,
 * `HEAD~5`, `<sha>`, a tag, …).
 *
 * Returns an `{ error }` object — never throws — so the caller can surface a
 * clean CLI message instead of a stack trace.
 */
export function getFilesChangedSince(
  ref: string,
  root: string,
  env?: NodeJS.ProcessEnv,
  options?: { renamesAsChanges?: boolean },
): { ok: true; files: Set<string> } | { ok: false; error: string } {
  if (!ref || ref.trim() === "") {
    return { ok: false, error: "--changed-since requires a non-empty ref" };
  }

  const verify = spawnSync(
    "git",
    ["rev-parse", "--show-prefix", "--verify", `${ref}^{commit}`],
    {
      cwd: root,
      env,
    },
  );
  if (verify.status !== 0) {
    const stderr = verify.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: cannot resolve "${ref}" to a commit${stderr ? ` (${stderr})` : ""}`,
    };
  }

  // `renamesAsChanges` (the `affected` caller): a rename reads as a delete
  // plus an add, so the old path's importers stay reachable.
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
      env,
      maxBuffer: GIT_PATH_BUFFER_BYTES,
    },
  );
  if (diff.status !== 0) {
    const stderr = diff.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: git diff failed${stderr ? ` (${stderr})` : ""}`,
    };
  }

  const status = spawnSync(
    "git",
    ["status", "--porcelain", "-z", "--no-renames", "-uall", "--", "."],
    {
      cwd: root,
      maxBuffer: GIT_PATH_BUFFER_BYTES,
      // Otherwise it may write refreshed file times to `.git/index`.
      env: { ...(env ?? process.env), GIT_OPTIONAL_LOCKS: "0" },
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
  // Porcelain -z records are NUL-terminated; paths are unquoted (no C-style quoting).
  const statusFiles = status.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice("XY ".length + prefix.length));

  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  return {
    ok: true,
    files: new Set([...diffFiles, ...statusFiles].map(spell)),
  };
}

/**
 * Column names on indexed rows that hold a project-relative POSIX file path.
 * Order doesn't matter — a row is kept if any one of these columns matches a
 * member of the changed-file set.
 */
export const PATH_COLUMNS = [
  "path",
  "file_path",
  "from_path",
  "to_path",
  "resolved_path",
] as const;

/**
 * Filter `rows` to those touching at least one file in `changed`. Rows that
 * carry none of the recognised path columns are passed through unchanged
 * (the filter cannot decide, so it does not hide them — `--summary` on top
 * gives a row count when that ambiguity matters).
 */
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
